import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { dataDirectory } from '../paths.ts';
import { contractStartupBudgetMs, probeContract } from '../contract-docker.ts';
import { approvedEntry, type Contract } from '../catalog.ts';
import type { ProjectConfig } from '../config.ts';
import { connectLocalDocker, type DockerCommand } from '../docker.ts';
import { createLocalRuntime } from '../local-runtime.ts';
import { localDockerReady, localOperation } from '../local-startup.ts';
import { nativeProcessState } from '../portable.ts';
import { current, legacyApps, localInventory, localLogRestriction, localUrl, runLocal } from './apps.ts';
import { ConsoleError, message, workspacePath } from './files.ts';
import { chapterListDriver, quoteFolioDriver, recipeDriver } from './environment.ts';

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
    case 'exited': return status('failed', 'The Docker container exited' + (Number.isInteger(exit) ? ' with code ' + exit : '') + '.');
    case 'absent': return status('stopped', 'No PHM container is running.');
    default: return status('unknown', 'Docker reported an unrecognized container state.');
  }
}

export function dockerReadiness(startedAt: number | undefined, budget: number,
  sample: RuntimeStatus, readyBefore: boolean, now = Date.now(), failed = false): RuntimeStatus {
  if (startedAt === undefined || !Number.isFinite(startedAt) || startedAt <= 0 || startedAt > now) return sample;
  const deadline = startedAt + budget;
  if (sample.state !== 'unhealthy' || readyBefore) return { ...sample, startedAt };
  if (now < deadline && !failed) {
    return { state: 'starting', detail: 'Waiting for the first successful health check. Latest result: ' + sample.detail,
      startedAt, deadline };
  }
  return { state: 'failed', detail: (now >= deadline ? 'The startup readiness deadline expired.' : 'The startup attempt ended before readiness.') + ' Latest result: ' + sample.detail,
    startedAt, deadline };
}

async function probe(contract: Contract) {
  const result = await probeContract(contract);
  return result === 'ready' ? status('ready', 'Health check returned HTTP ' + contract.services[0].health!.status + '.', localUrl(contract))
    : status('unhealthy', result + '.');
}

async function compatibilityStartupLock(contract: Contract) {
  if (contract.runtime.driver?.entry !== 'packaging/local.mjs' && !quoteFolioDriver(contract)) return;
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
  if (dockerContracts.some(item => item.runtime.driver && item.runtime.driver.entry !== 'packaging/local.mjs' && !quoteFolioDriver(item))) {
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
    if (await compatibilityStartupLock(contract)) {
      const phase = await localOperation(contract.id);
      if (phase === 'failed') return status('failed', 'The startup operation ended before its driver finished.');
      if (phase !== 'stopped' && phase !== 'started') return status('starting', 'The reviewed driver is preparing the application.');
    }
    return;
  }
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Docker runtime identity is ambiguous.');
  const inspect = ['container', 'inspect', '--format', '{{.State.Status}} {{.State.ExitCode}} {{.State.StartedAt}} {{.Image}} {{json .NetworkSettings.Ports}}', id];
  const result = await docker(inspect);
  const details = /^([a-z]+) (\d+) (\S+) (sha256:[a-f0-9]{64}) ([^\r\n]+)$/.exec(result.trim());
  if (!details) return status('unknown', 'Docker did not report the container configuration.');
  const startedAt = Date.parse(details[3]);
  const phase = await localOperation(contract.id);
  if (details[1] !== 'running') {
    if (details[1] === 'exited' && phase === 'stopped') return containerStatus('absent');
    if (details[1] === 'paused' && !(await localDockerReady(contract.id, id, startedAt))) {
      return { ...status('failed', 'The Docker container paused before it became ready.'), startedAt };
    }
    const state = containerStatus(details[1], Number(details[2]));
    return phase === 'failed' && state.state === 'starting' ? status('failed', 'The Docker startup attempt failed.') : state;
  }
  const service = contract.services[0];
  const expected = service.image!.startsWith('sha256:') ? service.image
    : (await docker(['image', 'inspect', '--format', '{{.Id}}', service.image!])).trim();
  if (details[4] !== expected) return { ...status('failed', 'The running image differs from the registered image.'), startedAt };
  const ports = JSON.parse(details[5]);
  const bindings = ports?.[(service.containerPort ?? service.port) + '/tcp'];
  if (!Array.isArray(bindings) || bindings.length !== 1
      || bindings[0]?.HostIp !== '127.0.0.1' || bindings[0]?.HostPort !== String(service.port)) {
    return { ...status('failed', 'The registered loopback port is not bound by this container.'), startedAt };
  }
  const readiness = await probe(contract);
  // An old probe must not attach to a replacement listener on the same port.
  const live = await docker(inspect).catch(() => '');
  if (live.trim() !== result.trim()) return;
  // The existing compatibility driver also uses 30 probes, at 1s per probe plus
  // a 500ms interval. Both launch paths therefore have the same upper bound.
  const readyBefore = await localDockerReady(contract.id, id, startedAt, readiness.state === 'ready');
  return dockerReadiness(startedAt, contractStartupBudgetMs, readiness, readyBefore,
    Date.now(), await localOperation(contract.id) === 'failed');
}

export async function recordStatus(record: Awaited<ReturnType<typeof current>>, docker = connectLocalDocker): Promise<RuntimeStatus> {
  try {
    const { contract } = record;
    const operation = await localOperation(contract.id);
    if (operation === 'stopping') return status('stopping', 'PHM is stopping the application.');
    const idle = (detail: string) => operation === 'starting' ? status('starting', 'PHM is starting the application.')
      : operation === 'started' || operation === 'failed' ? status('failed', 'The local runtime exited or its last operation failed.')
        : status('stopped', detail);
    if (contract.runtime.mode === 'native') {
      await workspacePath('state/' + contract.id + '/start');
      const phase = await nativeProcessState(contract);
      if (phase === 'running') return probe(contract);
      if (phase === 'starting') return status(phase, 'The native supervisor is waiting for readiness.');
      if (phase === 'stopping') return status(phase, 'The native supervisor is shutting down.');
      if (phase === 'unknown') return status(phase, 'A stale startup lock needs operator attention.');
      return idle('The native supervisor is stopped.');
    }

    const engine = await docker();
    const owned = await ownedDockerStatus(contract, engine);
    if (owned) return owned;
    if (!contract.runtime.driver || contract.runtime.driver.entry === 'packaging/local.mjs' || quoteFolioDriver(contract)) {
      return idle('No PHM container is running.');
    }
    const observed = await runLocal(record, 'status');
    if (observed === 'ready' || observed === 'ready at ' + localUrl(contract)) return probe(contract);
    if (['stopped', 'stopped or unavailable', 'not running (no container)'].includes(observed)) {
      return idle('The reviewed driver reports no running application.');
    }
    return status('unknown', 'The reviewed driver did not report a definitive state. Check its local diagnostics.');
  } catch (error) { return status('unknown', message(error)); }
}

const quoteEvents = new Set([
  'Quotes MongoDB connection established.',
  'Quotes MongoDB unavailable.',
  'Quotes API listening.',
  'Quotes session store unavailable.',
  'Famous Quotes startup failed.',
]);

export function quoteFolioLogEvents(text: string) {
  return text.split(/\r?\n/).flatMap(line => {
    const entry = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z) (.+)$/.exec(line);
    return entry && quoteEvents.has(entry[2]) ? [entry[1] + ' ' + entry[2]] : [];
  }).join('\n');
}

export async function quoteFolioLogs(record: Awaited<ReturnType<typeof current>>) {
  await approvedEntry(record);
  const docker = await connectLocalDocker();
  const container = (await docker(['ps', '-a', '--no-trunc', '--filter', 'name=^/phm-local-famous-quotes$',
    '--filter', 'label=org.phm.local=famous-quotes', '--format', '{{.ID}}'])).trim();
  if (!container) return 'No running container logs.';
  if (!/^[a-f0-9]{64}$/.test(container)) throw new ConsoleError(409, 'QuoteFolio container identity is unavailable.');
  const expected = await docker(['image', 'inspect', '--format', '{{.Id}}', record.contract.services[0].image!]);
  const image = await docker(['container', 'inspect', '--format', '{{.Image}}', container]);
  if (image.trim() !== expected.trim()) throw new ConsoleError(409, 'QuoteFolio is running a different image. Restart the reviewed contract to read its events.');
  return quoteFolioLogEvents(await docker(['logs', '--tail', '80', '--timestamps', container]));
}

async function quoteFolioDependency(contract: Contract, runtime: RuntimeStatus) {
  const unavailable = { name: 'MongoDB', state: 'Unavailable', detail: 'No verified dependency response was received.' };
  if (!quoteFolioDriver(contract) || !['ready', 'unhealthy'].includes(runtime.state)
      || runtime.detail.startsWith('The registered loopback port')) return unavailable;
  try {
    const response = await fetch('http://127.0.0.1:' + contract.services[0].port + '/__dependencies',
      { redirect: 'error', signal: AbortSignal.timeout(2000) });
    const size = Number(response.headers.get('content-length'));
    if (!size || size > 512 || ![200, 503].includes(response.status)) return unavailable;
    const { state, database, target } = await response.json();
    if (!['quotefolio', 'famous-quotes', 'phm_quotes_test'].includes(database) || !['atlas', 'local'].includes(target)) return unavailable;
    const detail = (target === 'atlas' ? 'Atlas' : 'Local MongoDB') + ' · ' + database;
    if (state === 'connected' && response.ok) return { name: 'MongoDB', state: 'Connected', detail: detail + ' · ping succeeded' };
    if (state === 'unavailable' && response.status === 503) return { name: 'MongoDB', state: 'Unreachable', detail: detail + ' · ping failed' };
  } catch { /* Health refresh can race a stop. */ }
  return unavailable;
}

async function compatibilityStatus(app: ProjectConfig, docker: DockerCommand) {
  const result = await createLocalRuntime(docker).status(app, true);
  if (result.state !== 'running') return containerStatus(result.state, result.exitCode);
  const url = app.localApplication ? undefined : 'http://127.0.0.1:' + app.services[0].port + '/';
  const health = app.services[0].health;
  const sample = result.readiness.ready ? status('ready', result.readiness.detail, url)
    : status('unhealthy', result.readiness.detail);
  const budget = Math.min(health.failureThreshold, 10) * (health.timeoutSeconds * 1000 + 1000);
  const ready = result.startedAt === undefined ? false
    : await localDockerReady(app.id, 'legacy', result.startedAt, result.readiness.ready);
  return dockerReadiness(result.startedAt, budget, sample, ready);
}

export async function diagnosticReport(id: string) {
  const saved = await current(id).catch((error: unknown) => {
    if (!(error instanceof ConsoleError && error.status === 404)) throw error;
  });
  if (saved) {
    const runtime = await recordStatus(saved);
    const { contract } = saved;
    const dependencies: { name: string; state: string; detail: string }[] = [];
    if (quoteFolioDriver(contract)) dependencies.push(await quoteFolioDependency(contract, runtime));
    if (contract.services[0].health?.path === '/__ready' && (recipeDriver(contract) || chapterListDriver(contract))) {
      const recipe = recipeDriver(contract);
      dependencies.push({ name: recipe ? 'MongoDB' : 'SQLite', state: runtime.state === 'ready' ? 'Connected' : 'Unavailable',
        detail: runtime.state === 'ready' ? (recipe ? 'Database ping passed in the readiness check.' : 'Database query passed in the readiness check.')
          : 'The application has not returned a successful database readiness check.' });
    }
    return {
      runtime, dependencies, checkedAt: Date.now(), health: saved.contract.services[0].health,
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
  const checkedAt = Date.now();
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
  return { checks, checkedAt };
}
