import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chown, mkdir, mkdtemp, readFile, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cacheArtifact, readS3Contract } from '../../src/artifacts.ts';
import { productionRelease, type Contract } from '../../src/catalog.ts';
import { probeContract, startContractContainer, waitForContract } from '../../src/contract-docker.ts';
import { connectLocalDocker, type DockerCommand } from '../../src/docker.ts';
import { dataDirectory } from '../../src/paths.ts';
import { awsJson, readRuntimeRow } from '../../src/publication.ts';
import { validSecret } from '../../src/secrets.ts';
import { isLive, isSameActivation, managedStartupUpdate, type Lease, type StartupStage } from '../runtime/lease.ts';
import { activationIdentity, activationPattern, managedOriginPort, managedRelease } from '../runtime/releases.ts';
import { forward } from '../runtime/routing.ts';
import { findImage, prepareVerifiedImage } from './image-cache.ts';
import { createReleaseOrigin } from './release-origin.ts';
import { openContainerNetwork } from './container-network.ts';
import { cleanupOutbound, prepareOutbound } from './outbound.ts';
import { persistentMount } from './storage.ts';
import { verifyProductionArchive } from './production-archive.ts';

const name = 'phm-managed';
const label = 'io.phm.runtime=managed';
const tagPattern = /^phm-managed\/[a-z0-9-]+:[a-f0-9]{40}$/;
const MiB = 1024 ** 2;

async function readLeaseRow() {
  const { table, item } = await readRuntimeRow('host');
  const current: Lease | undefined = item ? JSON.parse(item.lease.S) : undefined;
  return { table, current };
}

type LeaseRow = Awaited<ReturnType<typeof readLeaseRow>>;

async function findContainer(docker: DockerCommand) {
  return (await docker(['container', 'ls', '-aq', '--no-trunc', '--filter', 'name=^/' + name + '$',
    '--filter', 'label=' + label])).trim();
}

async function cleanup(docker: DockerCommand, marker: string) {
  const id = await findContainer(docker);
  if (id) {
    await docker(['container', 'rm', '--force', id]).catch(async error => {
      if (await findContainer(docker)) throw error;
    });
  }
  await cleanupOutbound(docker);
  const tag = await readFile(marker, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!tag) return;
  if (!tagPattern.test(tag)) throw new Error('Invalid managed image cleanup marker.');
  if (await findImage(docker, tag)) await docker(['image', 'rm', tag]);
  await rm(marker, { force: true });
}

async function secretEnvironment(contract: Contract, work: string, signal: AbortSignal) {
  const keys: string[] = [];
  if (!contract.environment.secrets.length) return { keys };
  if ((await statfs(work)).type !== 0x01021994) throw new Error('Secrets require a private runtime tmpfs.');
  const directory = join(work, 'secrets');
  await mkdir(directory, { mode: 0o700 });
  await chown(directory, 1000, 1000);
  // Starting multiple AWS CLI processes at once competes for CPU on a
  // credit-limited boot. Keep each exact parameter read bounded.
  for (const { name, parameter } of contract.environment.secrets) {
    signal.throwIfAborted();
    const result = await awsJson(['ssm', 'get-parameter', '--name', parameter, '--with-decryption']);
    const value = result?.Parameter;
    if (value?.Name !== parameter || value.Type !== 'SecureString' || !validSecret(value.Value)) {
      throw new Error('A declared production SecureString was unavailable.');
    }
    signal.throwIfAborted();
    const path = join(directory, name);
    await writeFile(path, value.Value, { flag: 'wx', mode: 0o400 });
    await chown(path, 1000, 1000);
    keys.push(name + '_FILE=/run/phm-secrets/' + name);
  }
  return { keys, mount: 'type=bind,source=' + directory + ',target=/run/phm-secrets,readonly' };
}

async function startBridge(docker: DockerCommand, id: string, work: string, port: number, signal: AbortSignal) {
  const namespace = await openContainerNetwork(docker, id, signal);
  try {
    const socket = join(work, 'app.sock');
    const child = spawn('/usr/bin/nsenter', ['--net=/proc/self/fd/3', '--', process.execPath,
      fileURLToPath(new URL('./loopback-bridge.ts', import.meta.url)), socket, String(port)],
    { shell: false, stdio: ['ignore', 'ignore', 'ignore', namespace.fd] });
    let running = true;
    const closed = new Promise<void>(resolve => {
      child.once('close', () => { running = false; resolve(); });
    });
    child.on('error', () => { running = false; });
    return { socket, alive: () => running, stop: async () => { child.kill('SIGKILL'); await closed; } };
  } finally { await namespace.close(); }
}

async function writeStage(row: LeaseRow, lease: Lease, progress: StartupStage | 'ready'): Promise<LeaseRow> {
  const { table, current } = row;
  const next = managedStartupUpdate(current, lease, Date.now(), progress);
  if (!next) return row;
  await awsJson(['dynamodb', 'put-item', '--table-name', table,
    '--item', JSON.stringify({ pk: { S: 'host' }, version: { S: next.version }, lease: { S: JSON.stringify(next) } }),
    '--condition-expression', '#v = :v', '--expression-attribute-names', '{"#v":"version"}',
    '--expression-attribute-values', JSON.stringify({ ':v': { S: current!.version } })], progress === 'ready' ? 8000 : 3500);
  return { table, current: next };
}

async function recordReady(lease: Lease, seed: LeaseRow) {
  // A progress or sweep transition can win the first CAS. Retry with a
  // fresh row and keep the exact identity and deadline checks.
  const row = await writeStage(seed, lease, 'ready').catch(async () =>
    writeStage(await readLeaseRow(), lease, 'ready'));
  return isSameActivation(row.current, lease, Date.now()) && row.current?.lastActivity !== undefined;
}

async function runActivation(lease: Lease, initial: LeaseRow, docker: DockerCommand, marker: string, state: string, runtime: string, signal: AbortSignal) {
  const target = managedRelease(lease.release);
  if (!target?.release.contractSha256 || !lease.activation || !activationPattern.test(lease.activation)) {
    throw new Error('Invalid managed activation.');
  }
  const release = target.release;
  const work = await mkdtemp(join(runtime, 'lease-'));
  let stage = 'contract';
  let stageAt = performance.now();
  let queuedStage: StartupStage | undefined;
  let writing: Promise<void> | undefined;
  const elapsed = () => Date.now() - lease.startedAt!;
  const timing = (phase: string, ms: number, fields: object = {}) => console.info(JSON.stringify({
    event: 'managed_startup_timing', project: release.project, phase, startedAt: lease.startedAt,
    elapsedMs: elapsed(), durationMs: Math.round(ms), ...fields,
  }));
  timing('compute_runtime', elapsed(), { hostUptimeMs: Math.round(uptime() * 1000) });
  let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
  let outbound: Awaited<ReturnType<typeof prepareOutbound>> | undefined;
  let origin: ReturnType<typeof createReleaseOrigin> | undefined;
  let live = false;
  let stopSeconds = 10;
  let snapshot = initial;
  async function refreshLease() {
    const previous = snapshot;
    const row = await readLeaseRow();
    if (snapshot === previous) snapshot = row;
    return row;
  }
  const sameLease = async () => !signal.aborted && isSameActivation((await refreshLease()).current, lease, Date.now());
  function progress(value: StartupStage) {
    queuedStage = value;
    writing ??= (async () => {
      while (queuedStage) {
        const next = queuedStage;
        queuedStage = undefined;
        // Reuse an already checked lease version for best-effort telemetry.
        // A stale write loses the CAS and the next required lease check refreshes it.
        try {
          const base = next === 'failed' ? await refreshLease() : snapshot;
          const updated = await writeStage(base, lease, next);
          if (snapshot === base) snapshot = updated;
        } catch {
          console.warn('Could not record managed startup progress: ' + next);
        }
      }
    })().finally(() => { writing = undefined; });
  }
  function enter(next: StartupStage) {
    timing(stage, performance.now() - stageAt);
    stage = next;
    stageAt = performance.now();
    progress(next);
  }
  async function measured<T>(phase: string, operation: Promise<T>) {
    const start = performance.now();
    try { return await operation; }
    finally { timing(phase, performance.now() - start); }
  }
  try {
    progress('contract');
    const contract = await readS3Contract(target.release.contractSha256);
    stopSeconds = contract.lifecycle.stopSeconds;
    const artifact = productionRelease(contract);
    if (contract.id !== release.project || artifact.archiveSha256 !== release.archiveSha256
        || contract.lifecycle.idleTimeoutMinutes !== release.idleTimeoutMinutes
        || contract.lifecycle.maxRuntimeMinutes !== release.maxRuntimeMinutes
        || JSON.stringify(contract.routing.cookies) !== JSON.stringify(release.cookies)) {
      throw new Error('Published contract differs from the activation lease.');
    }
    const memoryInfo = await readFile('/proc/meminfo', 'utf8');
    const available = Number(/^MemAvailable:\s+(\d+) kB/m.exec(memoryInfo)?.[1]);
    if (!(available >= (contract.services[0].memoryMiB + 96) * 1024)) {
      throw new Error('Insufficient memory for the managed release.');
    }
    if (!await sameLease()) return;
    const lookupAt = performance.now();
    let lookupReported = false;
    const image = await prepareVerifiedImage({
      docker, directory: join(state, 'verified-images'), archive: artifact.archiveSha256,
      contract: target.release.contractSha256, signal,
      retrieve: async () => {
        const path = await cacheArtifact(contract);
        const verified = await verifyProductionArchive(path, contract);
        if (!await sameLease()) throw new Error('Activation ended during archive verification.');
        return { path, ...verified, marker };
      },
      observe(operation, hit) {
        if (!lookupReported) {
          lookupReported = true;
          timing('image_cache_lookup', performance.now() - lookupAt, { cacheHit: hit });
        }
        enter(operation === 'retrieve' ? 'artifact' : 'image');
      },
    });
    enter('configuration');
    const network = artifact.production.network;
    const [secrets, relay, storage] = await Promise.allSettled([
      measured('secrets', secretEnvironment(contract, work, signal)),
      measured('network', network?.mode === 'outbound' ? prepareOutbound(docker, image, work, network, signal) : Promise.resolve(undefined)),
      measured('storage', artifact.production.storage ? persistentMount(state, contract.id) : Promise.resolve(undefined)),
    ]);
    if (relay.status === 'fulfilled') outbound = relay.value;
    if (secrets.status === 'rejected') throw secrets.reason;
    if (relay.status === 'rejected') throw relay.reason;
    if (storage.status === 'rejected') throw storage.reason;
    if (!await sameLease()) return;
    enter('startup');
    const id = await startContractContainer(docker, contract, {
      name, label, network: outbound?.network ?? ['--network', 'none'],
      mounts: [secrets.value.mount, storage.value, outbound?.mount].filter((mount): mount is string => Boolean(mount)),
      logs: !secrets.value.mount, signal, image,
      environment: [...Object.entries(artifact.production.settings).map(([name, value]) => name + '=' + value), ...secrets.value.keys],
    });
    const service = contract.services[0];
    bridge = await startBridge(docker, id, work, service.containerPort ?? service.port!, signal);
    enter('readiness');
    const readiness = () => probeContract(contract, bridge!.socket, signal);
    await measured('backend_health',
      waitForContract(readiness, () => !signal.aborted && bridge!.alive() && (outbound?.alive() ?? true)));
    if (signal.aborted) return;
    const readyRow = await measured('readiness_fence', refreshLease());
    if (signal.aborted || !isSameActivation(readyRow.current, lease, Date.now())) return;
    const host = process.env.PHM_PUBLIC_HOST ?? '';
    const address = process.env.PHM_PRIVATE_IP!;
    origin = createReleaseOrigin(release, host, bridge.socket, lease.activation,
      async () => live && (outbound?.alive() ?? true) && await readiness() === 'ready');
    origin.listen(managedOriginPort, address);
    await once(origin, 'listening');
    live = true;
    const response = await measured('origin_health', forward({
      requestContext: { domainName: host, http: { method: 'GET' } }, rawPath: '/__ready',
    }, address, managedOriginPort, undefined, {
      identity: activationIdentity(target.origin.identity, lease.activation), cookies: [],
    }));
    if (response.statusCode === 200 && !signal.aborted) {
      const recorded = await measured('readiness_write', recordReady(lease, readyRow).catch(error => {
        console.warn('Managed readiness write failed: ' + (error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unconfirmed'));
        return false;
      }));
      if (!recorded) console.warn('Managed readiness publication unconfirmed. The sweep can reconcile it.');
      timing('readiness', performance.now() - stageAt, { published: recorded });
    } else {
      timing('readiness', performance.now() - stageAt, { published: false });
    }
    console.info('Managed application ready: ' + release.project + ' ' + release.contractSha256);
    stage = 'monitor';
    stageAt = performance.now();
    let failed = 0;
    while (await sameLease()) {
      if (outbound && !outbound.alive()) throw new Error('Managed network policy unavailable.');
      if (await readiness() === 'ready') failed = 0;
      else if (++failed >= 3) throw new Error('Repeated application health check failure.');
      await pause(2500, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) {
      const detail = (stage === 'contract' || stage === 'artifact') && error instanceof Error ? ' (' + error.message + ')' : '';
      console.error('Managed application failed at ' + stage + ': ' + release.project + detail);
      timing(stage, performance.now() - stageAt, { failed: true });
      progress('failed');
    }
  } finally {
    live = false;
    if (origin?.listening) await new Promise<void>(resolve => {
      origin!.close(() => resolve());
      origin!.closeAllConnections();
    });
    await bridge?.stop();
    await outbound?.stop();
    try {
      const id = await findContainer(docker);
      if (id) await docker(['container', 'stop', '--time', String(stopSeconds), id]).catch(() => {});
      await cleanup(docker, marker);
    } finally {
      await rm(work, { recursive: true, force: true });
      await writing;
    }
  }
}

async function main() {
  const initializedAt = performance.now();
  const runtime = process.env.RUNTIME_DIRECTORY;
  if (!runtime || !/^\/[A-Za-z0-9_/-]+$/.test(runtime)) throw new Error('Set a private managed runtime directory.');
  const listen = process.env.PHM_PRIVATE_IP ?? '';
  if (!isIPv4(listen) || listen === '0.0.0.0') throw new Error('Set the private managed origin IPv4 address.');
  const state = join(dataDirectory(), 'state');
  await mkdir(state, { recursive: true, mode: 0o700 });
  const marker = join(state, 'managed-image');
  const docker = await connectLocalDocker();
  await cleanup(docker, marker);
  const entries = await readdir(runtime);
  for (const entry of entries.filter(name => /^lease-[A-Za-z0-9]{6}$/.test(name))) {
    await rm(join(runtime, entry), { recursive: true, force: true });
  }
  if (process.argv[2] === '--cleanup') return;
  // This cache has one systemd owner. A reboot or a killed download can leave its lock.
  const cache = join(dataDirectory(), 'artifacts', 'cache');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(cache)) {
    if (/^(?:artifact\.lock|\.download-[a-f0-9-]{36}|contract-[A-Za-z0-9]{6})$/.test(entry)) {
      await rm(join(cache, entry), { recursive: true, force: true });
    }
  }
  const controller = new AbortController();
  for (const event of ['SIGTERM', 'SIGINT'] as const) process.once(event, () => controller.abort());
  console.info(JSON.stringify({ event: 'managed_runtime_initialized', elapsedMs: Math.round(performance.now() - initializedAt),
    hostUptimeMs: Math.round(uptime() * 1000) }));
  let activation: string | undefined;
  while (!controller.signal.aborted) {
    const row = await readLeaseRow();
    const lease = row.current;
    if (isLive(lease, Date.now()) && lease.release?.contractSha256 && lease.activation !== activation) {
      activation = lease.activation;
      await runActivation(lease, row, docker, marker, state, runtime, controller.signal);
    }
    await pause(2500, undefined, { signal: controller.signal }).catch(() => {});
  }
}

if (import.meta.main) await main().catch(() => {
  console.error('PHM managed host failed. Check Docker, managed cache, and lease-table access.');
  process.exitCode = 1;
});
