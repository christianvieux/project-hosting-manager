import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { dataDirectory } from '../paths.ts';
import { contractStartupBudgetMs, probeContract } from '../contract-docker.ts';
import type { Contract } from '../catalog.ts';
import type { ProjectConfig } from '../config.ts';
import { connectLocalDocker, type DockerCommand } from '../docker.ts';
import { createLocalRuntime } from '../local-runtime.ts';
import { nativeProcessState } from '../portable.ts';
import { current, legacyApps, localInventory, localLogRestriction, localUrl, runLocal } from './apps.ts';
import { ConsoleError, message, workspacePath } from './files.ts';

export type RuntimeStatus = {
  state: 'stopped' | 'starting' | 'ready' | 'stopping' | 'unhealthy' | 'failed' | 'unknown';
  detail: string;
  url?: string;
  startedAt?: number;
  deadline?: number;
};

const status = (state: RuntimeStatus['state'], detail: string, url?: string): RuntimeStatus =>
  ({ state, detail, ...(url && { url }) });

export function containerStatus(state: string, exit?: number): RuntimeStatus {
  switch (state) {
    case 'created': case 'restarting': return status('starting', 'The Docker container is starting.');
    case 'removing': return status('stopping', 'Docker is removing the container.');
    case 'paused': return status('unhealthy', 'The Docker container is paused.');
    case 'dead': return status('failed', 'The Docker container failed.');
    case 'exited': return exit === 0 ? status('stopped', 'The Docker container has exited.')
      : status('failed', 'The Docker container exited' + (Number.isInteger(exit) ? ' with code ' + exit : '') + '.');
    case 'absent': return status('stopped', 'No PHM container is running.');
    default: return status('unknown', 'Docker reported an unrecognized container state.');
  }
}

// Track first readiness by container ID and start time, so a restart gets its
// own deadline and later health failures do not look like another startup.
const startups = new Map<string, { launch: string; initializing: boolean; ready: boolean }>();
export function dockerReadiness(key: string, id: string, startedAt: number | undefined, budget: number,
  sample: RuntimeStatus, now = Date.now(), lock?: boolean): RuntimeStatus {
  if (startedAt === undefined || !Number.isFinite(startedAt) || startedAt <= 0 || startedAt > now) return sample;
  const launch = id + '/' + startedAt;
  let progress = startups.get(key);
  if (!progress || progress.launch !== launch) {
    if (startups.size >= 128) startups.delete(startups.keys().next().value!);
    progress = { launch, initializing: false, ready: false };
    startups.set(key, progress);
  }
  const deadline = startedAt + budget;
  if (sample.state === 'ready') progress.ready = true;
  if (sample.state !== 'unhealthy' || progress.ready) return { ...sample, startedAt };
  if (now < deadline && lock !== false) {
    progress.initializing = true;
    return { state: 'starting', detail: 'Waiting for the first successful health check. Latest result: ' + sample.detail,
      startedAt, deadline };
  }
  if (progress.initializing) {
    return { state: 'failed', detail: (now >= deadline ? 'The startup readiness deadline expired.' : 'The startup attempt ended before readiness.') + ' Latest result: ' + sample.detail,
      startedAt, deadline };
  }
  return { ...sample, startedAt };
}

async function probe(contract: Contract) {
  const result = await probeContract(contract);
  return result === 'ready' ? status('ready', 'Health check returned HTTP ' + contract.services[0].health!.status + '.', localUrl(contract))
    : status('unhealthy', result + '.');
}

async function compatibilityStartupLock(contract: Contract) {
  if (contract.runtime.driver?.entry !== 'packaging/local.mjs') return;
  const root = process.env.PHM_DEMO_STATE;
  const member = root ? relative(dataDirectory(), root) : 'state/portfolio';
  if (!member || isAbsolute(member) || member === '..' || member.startsWith('..' + sep)) return;
  const path = await workspacePath(member.split(sep).join('/') + '/' + contract.id + '/starting');
  return lstat(path).then(info => info.isDirectory(), (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
}

export async function assertRemovableRuntime(contract: Contract, previous: Contract[]) {
  const id = contract.id;
  await workspacePath('state/' + id + '/start');
  if (await nativeProcessState(contract) !== 'stopped') {
    throw new ConsoleError(409, 'Stop the local application and wait for it to finish before removal.');
  }
  const dockerContracts = [contract, ...previous].filter(item => item.runtime.mode === 'docker');
  if (dockerContracts.some(item => item.runtime.driver && item.runtime.driver.entry !== 'packaging/local.mjs')) {
    throw new ConsoleError(409, 'Removal is unsupported for a custom Docker driver because PHM cannot verify all of its workloads.');
  }
  if (!dockerContracts.length) return;
  for (const item of dockerContracts) {
    if (item.runtime.driver && await compatibilityStartupLock(item) !== false) {
      throw new ConsoleError(409, 'The compatibility driver is starting or its startup lock could not be checked.');
    }
  }
  const docker = await connectLocalDocker();
  for (const label of ['io.phm.contract=', 'org.phm.local=', 'io.phm.project=']) {
    const states = (await docker(['ps', '-a', '--filter', 'label=' + label + id, '--format', '{{.State}}'])).trim();
    if (states && !states.split(/\r?\n/).every(state => state === 'exited')) {
      throw new ConsoleError(409, 'Stop all local application containers before removing the registration.');
    }
  }
}

export async function ownedDockerStatus(contract: Contract, docker: DockerCommand, compatibility = Boolean(contract.runtime.driver)) {
  const name = (compatibility ? 'phm-local-' : 'phm-contract-') + contract.id;
  const label = (compatibility ? 'org.phm.local=' : 'io.phm.contract=') + contract.id;
  const id = (await docker(['ps', '-a', '--no-trunc', '--filter', 'name=^/' + name + '$', '--filter', 'label=' + label,
    '--format', '{{.ID}}'])).trim();
  if (!id) {
    if (await compatibilityStartupLock(contract)) return status('starting', 'The reviewed driver is preparing the application.');
    return;
  }
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Docker runtime identity is ambiguous.');
  const result = await docker(['container', 'inspect', '--format', '{{.State.Status}} {{.State.ExitCode}} {{.State.StartedAt}} {{json .NetworkSettings.Ports}}', id]);
  const details = /^([a-z]+) (\d+) (\S+) ([^\r\n]+)$/.exec(result.trim());
  if (!details) return status('unknown', 'Docker did not report the container configuration.');
  if (details[1] !== 'running') return containerStatus(details[1], Number(details[2]));
  const service = contract.services[0];
  const ports = JSON.parse(details[4]);
  const bindings = ports?.[(service.containerPort ?? service.port) + '/tcp'];
  if (!Array.isArray(bindings) || bindings.length !== 1
      || bindings[0]?.HostIp !== '127.0.0.1' || bindings[0]?.HostPort !== String(service.port)) {
    return status('unhealthy', 'The registered loopback port is not bound by this container.');
  }
  const readiness = await probe(contract);
  // An old probe must not attach to a replacement listener on the same port.
  const live = (await docker(['ps', '--no-trunc', '--filter', 'id=' + id, '--format', '{{.ID}}'])).trim();
  if (live !== id) return status('unknown', 'The container changed during the health check. Refresh status.');
  // The existing compatibility driver also uses 30 probes, at 1s per probe plus
  // a 500ms interval. Both launch paths therefore have the same upper bound.
  return dockerReadiness(label, id, Date.parse(details[3]), contractStartupBudgetMs, readiness,
    Date.now(), await compatibilityStartupLock(contract));
}

export async function recordStatus(record: Awaited<ReturnType<typeof current>>, docker = connectLocalDocker): Promise<RuntimeStatus> {
  try {
    const { contract } = record;
    if (contract.runtime.mode === 'native') {
      await workspacePath('state/' + contract.id + '/start');
      const phase = await nativeProcessState(contract);
      if (phase === 'running') return probe(contract);
      if (phase === 'starting') return status(phase, 'The native supervisor is waiting for readiness.');
      if (phase === 'stopping') return status(phase, 'The native supervisor is shutting down.');
      if (phase === 'unknown') return status(phase, 'A stale startup lock needs operator attention.');
      return status(phase, 'The native supervisor is stopped.');
    }

    const engine = await docker();
    const owned = await ownedDockerStatus(contract, engine);
    if (owned) return owned;
    if (!contract.runtime.driver || contract.runtime.driver.entry === 'packaging/local.mjs') {
      return status('stopped', 'No PHM container is running.');
    }
    const observed = await runLocal(record, 'status');
    if (observed === 'ready' || observed === 'ready at ' + localUrl(contract)) return probe(contract);
    if (observed === 'stopped' || observed === 'not running (no container)') {
      return status('stopped', 'The reviewed driver reports no running application.');
    }
    return status('unknown', 'The reviewed driver did not report a definitive state. Check its local diagnostics.');
  } catch (error) { return status('unknown', message(error)); }
}

async function compatibilityStatus(app: ProjectConfig, docker: DockerCommand) {
  const result = await createLocalRuntime(docker).status(app, true);
  if (result.state !== 'running') return containerStatus(result.state, result.exitCode);
  const url = app.localApplication ? undefined : 'http://127.0.0.1:' + app.services[0].port + '/';
  const health = app.services[0].health;
  const sample = result.readiness.ready ? status('ready', result.readiness.detail, url)
    : status('unhealthy', result.readiness.detail);
  if (!sample.detail.startsWith('HTTP')) return sample;
  const budget = Math.min(health.failureThreshold, 10) * (health.timeoutSeconds * 1000 + 1000);
  return dockerReadiness('legacy/' + app.id, app.id, result.startedAt, budget, sample);
}

export async function diagnosticReport(id: string) {
  const saved = await current(id).catch((error: unknown) => {
    if (!(error instanceof ConsoleError && error.status === 404)) throw error;
  });
  if (saved) {
    const runtime = await recordStatus(saved);
    return {
      runtime, checkedAt: Date.now(), health: saved.contract.services[0].health,
      restriction: localLogRestriction(saved.contract),
      operatorCommand: saved.contract.runtime.driver?.entry === 'packaging/local.mjs' ? 'docker logs --tail 40 phm-local-' + id
        : localLogRestriction(saved.contract) ? 'npm run phm -- logs ' + id : undefined,
    };
  }
  const app = (await legacyApps()).find(item => item.id === id);
  if (!app) throw new ConsoleError(404, 'This application is missing from the local registry.');
  const runtime = await connectLocalDocker().then(docker => compatibilityStatus(app, docker))
    .catch(error => status('unknown', message(error)));
  const { path, expectedStatus: expected } = app.services[0].health;
  return {
    runtime, checkedAt: Date.now(), health: { path, status: expected }, compatibility: true,
    restriction: 'Compatibility registry logs require local operator access. Use the existing CLI status command for this runtime.',
    operatorCommand: 'npm run ' + (app.localApplication ? 'phm:app' : 'phm') + ' -- status ' + id,
  };
}

export async function runtimeInventory() {
  const { apps, legacy } = await localInventory();
  let engine: ReturnType<typeof connectLocalDocker> | undefined;
  const docker = () => engine ??= connectLocalDocker();
  const legacyIds = new Set('apps' in legacy ? legacy.apps.map(app => app.id) : []);
  const projects = legacyIds.size ? await legacyApps().catch(() => []) : [];
  const checks: ({ id: string; registry: 'contract' | 'compatibility' } & RuntimeStatus)[] = [];
  const entries = [
    ...apps.map(app => ({ app, registry: 'contract' as const })),
    ...projects.filter(project => legacyIds.has(project.id))
      .map(app => ({ app, registry: 'compatibility' as const })),
  ];
  for (let start = 0; start < entries.length; start += 4) {
    checks.push(...await Promise.all(entries.slice(start, start + 4).map(async ({ app, registry }) => {
      const key = { id: app.id, registry };
      try {
        if (registry === 'contract') return { ...key, ...await recordStatus(await current(app.id), docker) };
        return { ...key, ...await compatibilityStatus(app, await docker()) };
      } catch (error) { return { ...key, ...status('unknown', message(error)) }; }
    })));
  }
  return { checks, checkedAt: Date.now() };
}
