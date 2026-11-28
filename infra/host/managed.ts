import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { chown, mkdir, mkdtemp, readFile, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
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
import { isLive, isSameActivation, type Lease, type StartupStage } from '../runtime/lease.ts';
import { activationPattern, managedOriginPort, managedRelease } from '../runtime/releases.ts';
import { createReleaseOrigin } from './release-origin.ts';
import { openContainerNetwork } from './container-network.ts';
import { cleanupOutbound, prepareOutbound } from './outbound.ts';
import { persistentMount } from './storage.ts';
import { verifyProductionArchive } from './production-archive.ts';

const name = 'phm-managed';
const label = 'io.phm.runtime=managed';
const tagPattern = /^phm-managed\/[a-z0-9-]+:[a-f0-9]{40}$/;
const MiB = 1024 ** 2;

async function readLease(): Promise<Lease | undefined> {
  const { item } = await readRuntimeRow('host');
  return item ? JSON.parse(item.lease.S) : undefined;
}

async function findContainer(docker: DockerCommand) {
  return (await docker(['container', 'ls', '-aq', '--no-trunc', '--filter', 'name=^/' + name + '$',
    '--filter', 'label=' + label])).trim();
}

async function findImage(docker: DockerCommand, tag: string) {
  return (await docker(['image', 'ls', '-q', '--no-trunc', '--filter', 'reference=' + tag])).trim();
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
  for (const { name, parameter } of contract.environment.secrets) {
    signal.throwIfAborted();
    const result = await awsJson(['ssm', 'get-parameter', '--name', parameter, '--with-decryption']);
    const value = result?.Parameter;
    if (value?.Name !== parameter || value.Type !== 'SecureString' || !validSecret(value.Value)) {
      throw new Error('A declared production SecureString was unavailable.');
    }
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

async function recordStage(lease: Lease, progress: StartupStage) {
  const { table, item } = await readRuntimeRow('host');
  const current = item ? JSON.parse(item.lease.S) : undefined;
  if (!isSameActivation(current, lease, Date.now())) return;
  const version = randomUUID();
  await awsJson(['dynamodb', 'put-item', '--table-name', table,
    '--item', JSON.stringify({ pk: { S: 'host' }, version: { S: version },
      lease: { S: JSON.stringify({ ...current, version, progress }) } }),
    '--condition-expression', '#v = :v', '--expression-attribute-names', '{"#v":"version"}',
    '--expression-attribute-values', JSON.stringify({ ':v': { S: item.version.S } })], 12_000);
}

async function runActivation(lease: Lease, docker: DockerCommand, marker: string, state: string, runtime: string, signal: AbortSignal) {
  const target = managedRelease(lease.release);
  if (!target?.release.contractSha256 || !lease.activation || !activationPattern.test(lease.activation)) {
    throw new Error('Invalid managed activation.');
  }
  const release = target.release;
  const work = await mkdtemp(join(runtime, 'lease-'));
  let stage = 'contract';
  let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
  let outbound: Awaited<ReturnType<typeof prepareOutbound>> | undefined;
  let origin: ReturnType<typeof createReleaseOrigin> | undefined;
  let live = false;
  let stopSeconds = 10;
  const sameLease = async () => !signal.aborted && isSameActivation(await readLease(), lease, Date.now());
  const progress = (value: StartupStage) => recordStage(lease, value).catch(() => {
    console.warn('Could not record managed startup progress: ' + value);
  });
  try {
    await progress('contract');
    const contract = await readS3Contract(target.release.contractSha256);
    stopSeconds = contract.lifecycle.stopSeconds;
    const artifact = productionRelease(contract);
    if (contract.id !== release.project || artifact.archiveSha256 !== release.archiveSha256
        || contract.lifecycle.idleTimeoutMinutes !== release.idleTimeoutMinutes
        || contract.lifecycle.maxRuntimeMinutes !== release.maxRuntimeMinutes
        || JSON.stringify(contract.routing.cookies) !== JSON.stringify(release.cookies)) {
      throw new Error('Published contract differs from the activation lease.');
    }
    stage = 'artifact';
    await progress('artifact');
    const archive = await cacheArtifact(contract);
    const { tag, imageIds } = await verifyProductionArchive(archive, contract);
    const diskRoot = (await docker(['info', '--format', '{{.DockerRootDir}}'])).trim();
    const [disk, memoryInfo] = await Promise.all([statfs(diskRoot), readFile('/proc/meminfo', 'utf8')]);
    const available = Number(/^MemAvailable:\s+(\d+) kB/m.exec(memoryInfo)?.[1]);
    if (!(available >= (contract.services[0].memoryMiB + 96) * 1024) || disk.bavail * disk.bsize < 2048 * MiB) {
      throw new Error('Insufficient disk or memory for the managed release.');
    }
    if (!await sameLease()) return;
    if (await findImage(docker, tag)) throw new Error('Release tag already exists outside PHM-managed state.');
    await writeFile(marker, tag, { flag: 'wx', mode: 0o600, flush: true });
    await docker(['image', 'load', '--input', archive], signal);
    const image = await findImage(docker, tag);
    if (!imageIds.includes(image)) throw new Error('Loaded image differs from the contract.');
    stage = 'configuration';
    await progress('configuration');
    const secrets = await secretEnvironment(contract, work, signal);
    const network = artifact.production.network;
    if (network?.mode === 'outbound') outbound = await prepareOutbound(docker, image, work, network, signal);
    const storage = artifact.production.storage && await persistentMount(state, contract.id);
    if (!await sameLease()) return;
    stage = 'startup';
    await progress('startup');
    const id = await startContractContainer(docker, contract, {
      name, label, network: outbound?.network ?? ['--network', 'none'],
      mounts: [secrets.mount, storage, outbound?.mount].filter((mount): mount is string => Boolean(mount)),
      logs: !secrets.mount, signal, image,
      environment: [...Object.entries(artifact.production.settings).map(([name, value]) => name + '=' + value), ...secrets.keys],
    });
    const service = contract.services[0];
    bridge = await startBridge(docker, id, work, service.containerPort ?? service.port!, signal);
    await progress('readiness');
    const readiness = () => probeContract(contract, bridge!.socket, signal);
    await waitForContract(readiness, () => !signal.aborted && bridge!.alive() && (outbound?.alive() ?? true));
    if (!await sameLease()) return;
    stage = 'origin';
    origin = createReleaseOrigin(release, process.env.PHM_PUBLIC_HOST ?? '', bridge.socket, lease.activation,
      async () => live && (outbound?.alive() ?? true) && await readiness() === 'ready');
    origin.listen(managedOriginPort, process.env.PHM_PRIVATE_IP);
    await once(origin, 'listening');
    live = true;
    console.info('Managed application ready: ' + release.project + ' ' + release.contractSha256);
    stage = 'monitor';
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
      await progress('failed');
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
    } finally { await rm(work, { recursive: true, force: true }); }
  }
}

async function main() {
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
  let activation: string | undefined;
  while (!controller.signal.aborted) {
    const lease = await readLease();
    if (isLive(lease, Date.now()) && lease.release?.contractSha256 && lease.activation !== activation) {
      activation = lease.activation;
      await runActivation(lease, docker, marker, state, runtime, controller.signal);
    }
    await pause(2500, undefined, { signal: controller.signal }).catch(() => {});
  }
}

if (import.meta.main) await main().catch(() => {
  console.error('PHM managed host failed. Check Docker, managed cache, and lease-table access.');
  process.exitCode = 1;
});
