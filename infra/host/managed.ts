import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chown, mkdir, mkdtemp, readFile, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { awsEnvironment, cacheArtifact, readS3Contract } from '../../src/artifacts.ts';
import { idPattern, productionRelease, releaseResources, type Contract } from '../../src/catalog.ts';
import { CommandError, runCommand } from '../../src/command.ts';
import { probeContract, startContractContainer, waitForContract } from '../../src/contract-docker.ts';
import { connectLocalDocker, type DockerCommand } from '../../src/docker.ts';
import { dataDirectory } from '../../src/paths.ts';
import { awsJson, readRuntimeRow } from '../../src/publication.ts';
import { validSecret } from '../../src/secrets.ts';
import { isLive, isSameActivation, managedStartupUpdate, type Lease, type StartupStage } from '../runtime/lease.ts';
import { acknowledgeCleanup, appStore, projectLease, sessions, shared, type HostRow, type HostStore } from '../runtime/shared-host.ts';
import { activationIdentity, activationPattern, managedOriginPort, managedRelease } from '../runtime/releases.ts';
import { forward } from '../runtime/routing.ts';
import { findImage, prepareVerifiedImage } from './image-cache.ts';
import { createSharedOrigin } from './release-origin.ts';
import { openContainerNetwork } from './container-network.ts';
import { cleanupOutbound, prepareOutbound } from './outbound.ts';
import { persistentMount, unmountPersistent } from './storage.ts';
import { verifyProductionArchive } from './production-archive.ts';

const containerName = (project?: string) => 'phm-managed' + (project ? '-app-' + project : '');
const label = 'io.phm.runtime=managed';
const tagPattern = /^phm-managed\/[a-z0-9-]+:[a-f0-9]{40}$/;
let controlPlane = Promise.resolve();

// Serialize short AWS CLI operations on credit-limited hosts. Archive
// downloads stay outside the queue so they cannot block lease updates.
function awsControl<T>(run: () => Promise<T>) {
  const operation = controlPlane.then(run);
  controlPlane = operation.then(() => {}, () => {});
  return operation;
}

async function findContainer(docker: DockerCommand, project?: string) {
  return (await docker(['container', 'ls', '-aq', '--no-trunc', '--filter', 'name=^/' + containerName(project) + '$',
    '--filter', 'label=' + label])).trim();
}

async function cleanup(docker: DockerCommand, marker: string, state: string, project?: string) {
  const id = await findContainer(docker, project);
  if (id) {
    await docker(['container', 'rm', '--force', id]).catch(async error => {
      if (await findContainer(docker, project)) throw error;
    });
  }
  await cleanupOutbound(docker, project);
  if (project) await unmountPersistent(state, project);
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
    const result = await awsControl(() => {
      signal.throwIfAborted();
      return awsJson(['ssm', 'get-parameter', '--name', parameter, '--with-decryption'], 30_000);
    });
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

export const hostStore: HostStore = {
  async read() {
    const { item } = await awsControl(() => readRuntimeRow('host', args => awsJson(args, 25_000)));
    return item ? JSON.parse(item.lease.S) as HostRow : undefined;
  },
  async replace(previous, next) {
    try {
      await awsControl(() => runCommand('aws', ['dynamodb', 'put-item', '--table-name', process.env.PHM_LEASE_TABLE!,
        '--output', 'json',
        '--item', JSON.stringify({ pk: { S: 'host' }, version: { S: next.version }, lease: { S: JSON.stringify(next) } }),
        ...(previous ? ['--condition-expression', '#v = :v', '--expression-attribute-names', '{"#v":"version"}',
          '--expression-attribute-values', JSON.stringify({ ':v': { S: previous.version } })]
          : ['--condition-expression', 'attribute_not_exists(pk)'])], awsEnvironment(), AbortSignal.timeout(20_000)));
      return true;
    } catch (error) {
      if (error instanceof CommandError && /ConditionalCheckFailedException/.test(error.detail)) return false;
      throw error;
    }
  },
};

async function runActivation(lease: Lease, initial: HostRow, docker: DockerCommand, marker: string,
  state: string, runtime: string, signal: AbortSignal, origins: ReturnType<typeof createSharedOrigin>,
  latest: () => HostRow | undefined, prepareImage: <T>(run: () => Promise<T>) => Promise<T>,
  protectedImages: ReadonlySet<string>) {
  const target = managedRelease(lease.release);
  if (!target?.release.contractSha256 || !lease.activation || !activationPattern.test(lease.activation)) {
    throw new Error('Invalid managed activation.');
  }
  const release = target.release;
  const project = shared(initial) ? release.project : undefined;
  const store = appStore(hostStore, project);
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
  let removeOrigin: (() => void) | undefined;
  let live = false;
  let failed = false;
  let stopSeconds = 10;
  let snapshot = projectLease(initial, project);
  async function writeStage(value: StartupStage | 'ready', base = snapshot) {
    const next = managedStartupUpdate(base, lease, Date.now(), value);
    if (next && await store.replace(base, next)) {
      if (snapshot === base) snapshot = next;
      return next.lastActivity !== undefined;
    }
    return isSameActivation(base, lease, Date.now()) && base?.lastActivity !== undefined;
  }
  const sameLease = () => !signal.aborted && isSameActivation(projectLease(latest(), project), lease, Date.now());
  function progress(value: StartupStage) {
    queuedStage = value;
    writing ??= (async () => {
      while (queuedStage) {
        const next = queuedStage;
        queuedStage = undefined;
        // Reuse an already checked lease version for best-effort telemetry.
        // A stale write loses the CAS and the next required lease check refreshes it.
        try {
          snapshot = next === 'failed' ? await store.read() : projectLease(latest(), project);
          await writeStage(next);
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
    const expected = releaseResources(contract);
    if (contract.id !== release.project || artifact.archiveSha256 !== release.archiveSha256
        || contract.lifecycle.idleTimeoutMinutes !== release.idleTimeoutMinutes
        || contract.lifecycle.maxRuntimeMinutes !== release.maxRuntimeMinutes
        || release.resources && (release.resources.memoryMiB !== expected.memoryMiB
          || release.resources.outbound !== expected.outbound || release.resources.persistent !== expected.persistent)
        || JSON.stringify(contract.routing.cookies) !== JSON.stringify(release.cookies)) {
      throw new Error('Published contract differs from the activation lease.');
    }
    const memoryInfo = await readFile('/proc/meminfo', 'utf8');
    const total = Number(/^MemTotal:\s+(\d+) kB/m.exec(memoryInfo)?.[1]);
    const available = Number(/^MemAvailable:\s+(\d+) kB/m.exec(memoryInfo)?.[1]);
    if (!(available >= (expected.memoryMiB + (expected.outbound ? 96 : 24)) * 1024)
      || shared(initial) && !(total >= (initial.capacity.memoryMiB + 256) * 1024)) {
      throw new Error('Insufficient memory for the managed release.');
    }
    if (!sameLease()) return;
    const lookupAt = performance.now();
    let lookupReported = false;
    const image = await prepareImage(() => prepareVerifiedImage({
      docker, directory: join(state, 'verified-images'), archive: artifact.archiveSha256,
      contract: release.contractSha256!, signal, protectedImages,
      retrieve: async () => {
        const path = await cacheArtifact(contract);
        const verified = await verifyProductionArchive(path, contract);
        if (!sameLease()) throw new Error('Activation ended during archive verification.');
        return { path, ...verified, marker };
      },
      observe(operation, hit) {
        if (!lookupReported) {
          lookupReported = true;
          timing('image_cache_lookup', performance.now() - lookupAt, { cacheHit: hit });
        }
        enter(operation === 'retrieve' ? 'artifact' : 'image');
      },
    }));
    enter('configuration');
    const network = artifact.production.network;
    const [secrets, relay, storage] = await Promise.allSettled([
      measured('secrets', secretEnvironment(contract, work, signal)),
      measured('network', network?.mode === 'outbound' ? prepareOutbound(docker, image, work, network, signal, undefined, project) : Promise.resolve(undefined)),
      measured('storage', artifact.production.storage ? prepareImage(() => {
        signal.throwIfAborted();
        return persistentMount(state, contract.id, project !== undefined);
      }) : Promise.resolve(undefined)),
    ]);
    if (relay.status === 'fulfilled') outbound = relay.value;
    if (secrets.status === 'rejected') throw secrets.reason;
    if (relay.status === 'rejected') throw relay.reason;
    if (storage.status === 'rejected') throw storage.reason;
    if (!sameLease()) return;
    enter('startup');
    const id = await startContractContainer(docker, contract, {
      name: containerName(project), label, network: outbound?.network ?? ['--network', 'none'],
      mounts: [secrets.value.mount, storage.value, outbound?.mount].filter((mount): mount is string => Boolean(mount)),
      logs: !secrets.value.mount, image,
      environment: [...Object.entries(artifact.production.settings).map(([name, value]) => name + '=' + value), ...secrets.value.keys],
    });
    const service = contract.services[0];
    bridge = await startBridge(docker, id, work, service.containerPort ?? service.port!, signal);
    enter('readiness');
    const readiness = () => probeContract(contract, bridge!.socket, signal);
    await measured('backend_health',
      waitForContract(readiness, () => !signal.aborted && bridge!.alive() && (outbound?.alive() ?? true), 75_000));
    if (signal.aborted) return;
    const readyLease = await measured('readiness_fence', store.read());
    if (signal.aborted || !isSameActivation(readyLease, lease, Date.now())) return;
    const host = process.env.PHM_PUBLIC_HOST ?? '';
    const address = process.env.PHM_PRIVATE_IP!;
    removeOrigin = origins.register(release, host, bridge.socket, lease.activation,
      async () => live && sameLease() && (outbound?.alive() ?? true) && await readiness() === 'ready',
      secrets.value.mount ? undefined : async () => sameLease()
        ? (await docker(['container', 'logs', '--tail', '60', id])).slice(-8192) : undefined);
    live = true;
    const response = await measured('origin_health', forward({
      requestContext: { domainName: host, http: { method: 'GET' } }, rawPath: '/__ready',
    }, address, managedOriginPort, undefined, {
      identity: activationIdentity(target.origin.identity, lease.activation), cookies: [],
    }));
    const publishReady = async (base?: Lease) => {
      try { return await writeStage('ready', base ?? await store.read()); }
      catch (error) {
        console.warn('Managed readiness write failed: ' + (error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unconfirmed'));
        return false;
      }
    };
    // The conditional write still verifies the activation fence after the origin probe.
    let published = response.statusCode === 200 && !signal.aborted
      && await measured('readiness_write', publishReady(readyLease));
    timing('readiness', performance.now() - stageAt, { published });
    console.info('Managed application ready: ' + release.project + ' ' + release.contractSha256);
    stage = 'monitor';
    stageAt = performance.now();
    let failed = 0;
    while (sameLease()) {
      if (outbound && !outbound.alive()) throw new Error('Managed network policy unavailable.');
      if (await readiness() === 'ready') {
        failed = 0;
        if (!published) published = await publishReady();
      }
      else if (++failed >= 3) throw new Error('Repeated application health check failure.');
      await pause(2500, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) {
      failed = true;
      const detail = (stage === 'contract' || stage === 'artifact') && error instanceof Error ? ' (' + error.message + ')' : '';
      console.error('Managed application failed at ' + stage + ': ' + release.project + detail);
      timing(stage, performance.now() - stageAt, { failed: true });
      progress('failed');
    }
  } finally {
    live = false;
    removeOrigin?.();
    await bridge?.stop();
    await outbound?.stop();
    try {
      const id = await findContainer(docker, project);
      if (id) await docker(['container', 'stop', '--time', String(stopSeconds), id]).catch(() => {});
      await cleanup(docker, marker, state, project);
    } finally {
      await rm(work, { recursive: true, force: true });
      await writing;
    }
  }
  return failed;
}

async function main() {
  const initializedAt = performance.now();
  const runtime = process.env.RUNTIME_DIRECTORY;
  if (!runtime || !/^\/[A-Za-z0-9_/-]+$/.test(runtime)) throw new Error('Set a private managed runtime directory.');
  const listen = process.env.PHM_PRIVATE_IP ?? '';
  if (!isIPv4(listen) || listen === '0.0.0.0') throw new Error('Set the private managed origin IPv4 address.');
  const state = join(dataDirectory(), 'state');
  await mkdir(state, { recursive: true, mode: 0o700 });
  const marker = (project?: string) => join(state, 'managed-image' + (project ? '-' + project : ''));
  const docker = await connectLocalDocker();
  await cleanup(docker, marker(), state);
  const names = await docker(['container', 'ls', '-a', '--format', '{{.Names}}',
    '--filter', 'label=io.phm.runtime']);
  const projects = new Set(names.trim().split('\n').flatMap(name => {
    const match = /^phm-managed-(?:app|network)-(.+)$/.exec(name);
    return match && idPattern.test(match[1]) ? [match[1]] : [];
  }));
  for (const entry of await readdir(state)) {
    const project = entry.startsWith('managed-image-') && entry.slice('managed-image-'.length);
    if (project && idPattern.test(project)) projects.add(project);
  }
  for (const project of await readdir(join(state, 'volumes')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  })) if (idPattern.test(project)) projects.add(project);
  for (const project of projects) await cleanup(docker, marker(project), state, project);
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
  const origins = createSharedOrigin();
  origins.server.listen(managedOriginPort, listen);
  await once(origins.server, 'listening');
  const tasks = new Map<string, { activation: string; done: Promise<void>; abort: AbortController }>();
  const cleanupRequired = new Map<string, string>();
  const protectedImages = new Set<string>();
  let imageQueue = Promise.resolve();
  async function prepareImage<T>(run: () => Promise<T>) {
    const prepared = imageQueue.then(run);
    imageQueue = prepared.then(() => {}, () => {});
    return prepared;
  }
  let latest: HostRow | undefined;
  let legacyActivation: string | undefined;
  try {
    while (!controller.signal.aborted) {
      let row: HostRow | undefined;
      try { row = latest = await hostStore.read(); }
      catch {
        console.warn('Could not refresh the managed host record.');
        await pause(2500, undefined, { signal: controller.signal }).catch(() => {});
        continue;
      }
      const apps = sessions(row);
      for (const [id, activation] of cleanupRequired) {
        if (!Object.hasOwn(apps, id) || apps[id].activation !== activation) cleanupRequired.delete(id);
      }
      for (const [id, task] of tasks) {
        const app = Object.hasOwn(apps, id) ? apps[id] : undefined;
        if (!isLive(app, Date.now()) || app.activation !== task.activation) task.abort.abort();
      }
      for (const [id, lease] of Object.entries(apps)) {
        if (!row || tasks.has(id) || !idPattern.test(id) || lease.release?.project !== id || !lease.release.contractSha256
          || !lease.activation || lease.phase === 'idle') continue;
        const activation = lease.activation;
        const project = shared(row) ? id : undefined;
        if (!project && (!isLive(lease, Date.now()) || activation === legacyActivation)) continue;
        if (!project) legacyActivation = activation;
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, controller.signal]);
        const archive = lease.release.archiveSha256;
        const running = isLive(lease, Date.now()) && cleanupRequired.get(id) !== activation;
        if (running) protectedImages.add(archive);
        const done = (async () => {
          let failed = !running && lease.phase === 'active' && isLive(lease, Date.now());
          if (running) {
            cleanupRequired.set(id, activation);
            failed = (await runActivation(lease, row, docker, marker(project), state, runtime, signal,
              origins, () => latest, prepareImage, protectedImages)) ?? false;
          } else {
            await cleanup(docker, marker(project), state, project);
          }
          if (project && !controller.signal.aborted) await acknowledgeCleanup(hostStore, id, activation, Date.now, failed);
        })().catch(() => {
          console.warn('Managed application cleanup or state publication failed: ' + id);
        }).finally(() => {
          if (running) protectedImages.delete(archive);
          tasks.delete(id);
        });
        tasks.set(id, { activation, done, abort });
      }
      await pause(2500, undefined, { signal: controller.signal }).catch(() => {});
    }
  } finally {
    await Promise.all([...tasks.values()].map(task => task.done));
    origins.server.close();
    origins.server.closeAllConnections();
  }
}

if (import.meta.main) await main().catch(() => {
  console.error('PHM managed host failed. Check Docker, managed cache, and lease-table access.');
  process.exitCode = 1;
});
