import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, lstat, mkdir, readFile, rm, stat, truncate } from 'node:fs/promises';
import { connect, createServer as createPortServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { approvedEntry, privateFile, readContract, requireApproval, type Contract } from './catalog.ts';
import { connectLocalDocker } from './docker.ts';
import { contractStartupBudgetMs, probeContract as probe, startContractContainer, waitForContract } from './contract-docker.ts';
import { createLifecyclePolicy } from './lifecycle.ts';
import { dataDirectory } from './paths.ts';
import { localDockerReady, saveLocalOperation } from './local-startup.ts';

type Record = Awaited<ReturnType<typeof readContract>>;
type Operation = 'build' | 'start' | 'status' | 'stop' | 'logs' | 'cleanup' | 'doctor';
const loopback = '127.0.0.1';
const endpoint = (contract: Contract) => 'http://' + loopback + ':' + contract.services[0].port;
const state = (contract: Contract) => join(dataDirectory(), 'state', contract.id);
const logFile = (contract: Contract) => join(dataDirectory(), 'logs', contract.id + '.log');

function redact(text: string, values: string[] = []): string {
  for (const value of values.filter(v => v.length > 0).sort((a, b) => b.length - a.length)) text = text.replaceAll(value, '[redacted]');
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/(\b(?:authorization|password|session.?secret|api.?key|access.?token|secret)\b["']?\s*[:=]\s*)(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/(\b(?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]+/gi, '$1[redacted]');
}

async function environment(contract: Contract, settings: NodeJS.ProcessEnv = process.env) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOST: loopback,
    PORT: String(contract.services[0].port) };
  for (const key of contract.environment.required) {
    const value = settings[key] ?? process.env[key];
    if (!value) throw new Error('Missing environment setting: ' + key);
    env[key] = value;
  }
  const secrets = await Promise.all(contract.environment.secrets.filter(secret => secret.local).map(async ({ name }) => {
    const path = join(dataDirectory(), 'secrets', contract.id, name);
    const value = await privateFile(path, 4096).catch(() => { throw new Error('Missing or unsafe local secret: ' + name); });
    if ((await lstat(path)).mode & 0o077) throw new Error('Local secret must be private: ' + name);
    env[name] = value.toString('utf8').replace(/\r?\n$/, '');
    if (!env[name] || env[name].includes('\0')) throw new Error('Invalid local secret: ' + name);
    return env[name];
  }));
  return { env, sensitive: [...secrets, ...contract.environment.required.map(key => env[key]!)] };
}

async function assertPortFree(port: number) {
  const server = createPortServer();
  server.listen(port, loopback);
  try { await once(server, 'listening'); } catch { throw new Error('Loopback port ' + port + ' unavailable.'); }
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function nativeMessage(contract: Contract, method: 'status' | 'stop' | 'state'): Promise<string | undefined> {
  const file = join(state(contract), 'control.sock');
  return new Promise(resolve => {
    const socket = connect(file);
    socket.setTimeout(1200, () => socket.destroy());
    socket.once('connect', () => socket.write(method));
    socket.once('data', chunk => { resolve(chunk.toString()); socket.destroy(); });
    socket.once('error', () => resolve(undefined));
    socket.once('close', () => resolve(undefined));
  });
}

async function nativeRequest(contract: Contract, method: 'status' | 'stop') {
  return await nativeMessage(contract, method) === 'ok';
}

export async function nativeProcessState(contract: Contract) {
  const reply = await nativeMessage(contract, 'state');
  if (reply === 'running' || reply === 'starting' || reply === 'stopping') return reply;
  if (reply === 'error' && await nativeRequest(contract, 'status')) return 'running';
  const lock = await lstat(join(state(contract), 'start')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (lock) return Date.now() - lock.mtimeMs < 60_000 ? 'starting' : 'unknown';
  return 'stopped';
}

function terminateGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(-pid, signal); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

export async function nativeWorker(record: Record, entry: string) {
  const { contract } = record;
  const { env, sensitive } = await environment(contract);
  const directory = state(contract);
  const file = join(directory, 'control.sock');
  const logs = logFile(contract);
  const policy = createLifecyclePolicy(contract.lifecycle, () => performance.now());
  let stop = false;
  let ready = false;
  const control = createPortServer(socket => {
    socket.setTimeout(1200, () => socket.destroy());
    socket.once('data', chunk => {
      const command = chunk.toString();
      socket.end(command === 'state' ? (stop ? 'stopping' : ready ? 'running' : 'starting')
        : command === 'status' || command === 'stop' ? 'ok' : 'error');
      if (command === 'stop') stop = true;
    });
  });
  await assertPortFree(contract.services[0].port!);
  control.listen(file);
  await once(control, 'listening');
  const child = spawn(process.execPath, ['--max-old-space-size=' + contract.services[0].memoryMiB, entry,
    ...contract.runtime.driver!.args], { env, cwd: dataDirectory(), detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = false;
  let logging: Promise<unknown> = Promise.resolve();
  const write = (message: string) => {
    logging = logging.then(async () => {
      const info = await stat(logs).catch(() => undefined);
      if (info && info.size >= 256 * 1024) await truncate(logs, 0);
      await appendFile(logs, redact(message, sensitive), { mode: 0o600 });
    }).catch(() => {});
  };
  for (const stream of [child.stdout, child.stderr]) {
    let line = '';
    stream.setEncoding('utf8').on('data', (value: string) => {
      line += value;
      const lines = line.split('\n');
      line = lines.pop() ?? '';
      for (const item of lines) write(item.length <= 8192 ? item + '\n' : '[oversized log line omitted]\n');
      if (line.length > 8192) line = '';
    }).on('end', () => { if (line) write(line + '\n'); });
  }
  child.once('error', () => { exited = true; write('Application child failed to start.\n'); });
  child.once('exit', code => { exited = true; write('Application child exit: ' + code + '\n'); });
  const onSignal = () => { stop = true; };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  let expired = false;
  try {
    await waitForContract(() => probe(contract), () => !exited && !stop);
    policy.markReady();
    ready = true;
    let failed = 0;
    while (!stop && !exited && policy.nextDeadline().remainingMs > 0) {
      if (await probe(contract) === 'ready') failed = 0;
      else if (++failed >= 3) throw new Error('Repeated native health check failures.');
      for (let step = 0; step < 10 && !stop && !exited; step++) await pause(150);
    }
    expired = !stop && !exited && policy.nextDeadline().remainingMs <= 0;
  } catch (error) { write((error as Error).message + '\n'); }
  finally {
    if (child.pid) {
      terminateGroup(child.pid, 'SIGTERM');
      for (let time = 0; !exited && time < contract.lifecycle.stopSeconds * 10; time++) await pause(100);
      if (!exited) terminateGroup(child.pid, 'SIGKILL');
    }
    await new Promise<void>(resolve => control.close(() => resolve()));
    await rm(file, { force: true });
    await logging;
    if (expired) await saveLocalOperation(contract.id, 'stopped');
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
}

async function native(record: Record, operation: Operation, settings?: NodeJS.ProcessEnv) {
  const { contract } = record;
  if (operation === 'build') throw new Error('Prepare the trusted native entry and dependencies in PHM_HOME.');
  if (operation === 'logs') return redact(await readFile(logFile(contract), 'utf8').catch(() => 'No native logs.'));
  if (operation === 'status') return await nativeRequest(contract, 'status') ? await probe(contract) : 'stopped';
  if (operation === 'stop' || operation === 'cleanup') {
    if (!(await nativeRequest(contract, 'stop'))) return 'stopped';
    for (let attempt = 0; attempt < 200; attempt++) {
      if (!(await nativeRequest(contract, 'status'))) return 'stopped';
      await pause(200);
    }
    throw new Error('Native supervisor did not stop.');
  }
  const { env } = await environment(contract, settings);
  await approvedEntry(record);
  await mkdir(state(contract), { recursive: true, mode: 0o700 });
  await mkdir(join(dataDirectory(), 'logs'), { recursive: true, mode: 0o700 });
  const lock = join(state(contract), 'start');
  await mkdir(lock, { mode: 0o700 }).catch(() => { throw new Error('A native start is in progress.'); });
  try {
    if (await nativeRequest(contract, 'status')) return await probe(contract);
    await assertPortFree(contract.services[0].port!);
    await rm(join(state(contract), 'control.sock'), { force: true });
    const child = spawn(process.execPath, [fileURLToPath(new URL('./worker.ts', import.meta.url)), contract.id, record.fingerprint],
      { shell: false, detached: true, stdio: 'ignore',
        env: { ...env, PHM_HOME: dataDirectory(), PHM_CATALOG_DIR: process.env.PHM_CATALOG_DIR } });
    await once(child, 'spawn');
    child.unref();
    await waitForContract(() => probe(contract), () => child.exitCode === null && child.signalCode === null);
    return 'ready at ' + endpoint(contract) + contract.routing.path;
  } finally { await rm(lock, { recursive: true, force: true }); }
}

export async function portable(record: Record, operation: Operation, {
  settings, consoleLogs = false,
}: { settings?: NodeJS.ProcessEnv; consoleLogs?: boolean } = {}): Promise<string> {
  const { contract } = record;
  const starting = operation === 'start';
  if (!starting && operation !== 'stop' && operation !== 'cleanup') {
    return runPortable(record, operation, { settings, consoleLogs });
  }
  await saveLocalOperation(contract.id, starting ? 'starting' : 'stopping');
  const deadline = Date.now() + contractStartupBudgetMs;
  try {
    const result = await runPortable(record, operation, { settings, consoleLogs });
    if (starting) {
      const dockerLaunch = contract.runtime.mode === 'docker' ? await launchedDocker(contract) : undefined;
      if (await probe(contract) !== 'ready') {
        await waitForContract(() => probe(contract), () => Date.now() < deadline);
      }
      if (dockerLaunch) {
        const current = await dockerLaunch.current();
        if (current !== dockerLaunch.stamp) throw new Error('The Docker runtime changed during the startup readiness check.');
        await localDockerReady(contract.id, dockerLaunch.id, dockerLaunch.startedAt, true);
      }
      await saveLocalOperation(contract.id, 'started');
      return 'ready at ' + endpoint(contract) + contract.routing.path;
    }
    await saveLocalOperation(contract.id, 'stopped');
    return result;
  } catch (error) {
    await saveLocalOperation(contract.id, 'failed');
    throw error;
  }
}

async function launchedDocker(contract: Contract) {
  const docker = await connectLocalDocker();
  const name = (contract.runtime.driver ? 'phm-local-' : 'phm-contract-') + contract.id;
  const label = (contract.runtime.driver ? 'org.phm.local=' : 'io.phm.contract=') + contract.id;
  const id = (await docker(['ps', '--no-trunc', '--filter', 'name=^/' + name + '$', '--filter', 'label=' + label,
    '--format', '{{.ID}}'])).trim();
  if (!/^[a-f0-9]{64}$/.test(id)) return;
  const current = async () => (await docker(['container', 'inspect', '--format', '{{.State.Status}} {{.State.StartedAt}}', id])).trim();
  const stamp = await current();
  const startedAt = stamp.startsWith('running ') ? Date.parse(stamp.slice(8)) : NaN;
  if (!Number.isFinite(startedAt)) throw new Error('The Docker runtime stopped before the startup readiness check.');
  return { id, current, stamp, startedAt };
}

async function runPortable(record: Record, operation: Operation, {
  settings, consoleLogs,
}: { settings?: NodeJS.ProcessEnv; consoleLogs: boolean }): Promise<string> {
  const { contract } = record;
  if (operation === 'doctor') {
    if (contract.runtime.driver) await approvedEntry(record);
    else await requireApproval(record);
    await environment(contract, settings);
    const status = await portable(record, 'status', { settings });
    if (/stopped|unavailable/.test(status)) await assertPortFree(contract.services[0].port!);
    return status;
  }
  if (contract.runtime.mode === 'native') return native(record, operation, settings);
  if (!contract.runtime.driver) return directDocker(record, operation, settings, consoleLogs);
  const docker = await connectLocalDocker();
  const entry = await approvedEntry(record);
  const { env, sensitive } = operation === 'start' ? await environment(contract, settings)
    : await environment(contract, settings).catch(() => ({ env: {}, sensitive: [] }));
  if (operation === 'logs') {
    const output = await docker(['logs', '--tail', '40', 'phm-local-' + contract.id])
      .catch(() => 'No running local container logs.');
    return redact(output, sensitive);
  }
  const args = operation === 'cleanup' ? ['stop', contract.id] : [operation, contract.id];
  const output: string[] = [];
  const child = spawn(process.execPath, [entry, ...contract.runtime.driver.args, ...args], {
    shell: false, env: { PATH: process.env.PATH, HOME: process.env.HOME, PHM_HOME: dataDirectory(),
      PHM_CATALOG_DIR: process.env.PHM_CATALOG_DIR, PHM_DEMO_STATE: process.env.PHM_DEMO_STATE, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => { if (output.length < 64) output.push(chunk.slice(0, 4096)); });
  }
  const [code] = await once(child, 'close');
  const message = redact(output.join('').trim(), sensitive).replace(new RegExp('^' + contract.id + ' '), '');
  if (code !== 0 && (operation !== 'status' || !/^(?:stopped|stopped or unavailable|not running \(no container\))$/.test(message))) {
    const reported = message.split('\n').find(line => line.startsWith('Error: '));
    throw new Error(reported?.slice(7) || message.split('\n')[0] || 'Docker operation failed.');
  }
  return message || (code === 0 ? 'completed' : 'stopped');
}

async function directDocker(record: Record, operation: Operation, settings: NodeJS.ProcessEnv | undefined,
  consoleLogs: boolean) {
  const { contract } = record;
  if (operation === 'start' || operation === 'build') await requireApproval(record);
  if (contract.services.length !== 1) throw new Error('A multi-service Docker contract requires a reviewed local driver.');
  const service = contract.services[0];
  const label = 'io.phm.contract=' + contract.id;
  const name = 'phm-contract-' + contract.id;
  const config = operation === 'start' ? await environment(contract, settings) : { env: {}, sensitive: [] };
  const docker = await connectLocalDocker(config.env);
  const find = () => docker(['ps', '-a', '--no-trunc', '--filter', 'label=' + label,
    '--filter', 'name=^/' + name + '$', '--format', '{{.ID}}']).then(value => value.trim());
  const running = await find();
  if (operation === 'stop' || operation === 'cleanup') {
    if (running) await docker(['container', 'stop', '--time', String(contract.lifecycle.stopSeconds), running]);
    return 'stopped';
  }
  if (operation === 'logs') {
    if (consoleLogs && running) {
      const access = await docker(['container', 'inspect', '--format', '{{index .Config.Labels "io.phm.console-logs"}}', running]);
      if (access.trim() !== 'enabled') throw new Error('This Docker session requires local operator access to its logs.');
    }
    const { sensitive } = await environment(contract, settings).catch(() => ({ sensitive: [] }));
    return running ? redact(await docker(['logs', '--tail', '40', running]), sensitive) : 'No running container logs.';
  }
  if (operation === 'status') return running ? probe(contract) : 'stopped';
  if (operation !== 'start') throw new Error('Build the pinned image using its reviewed application packaging.');
  if (running) return probe(contract);
  await assertPortFree(service.port!);
  const env = [...contract.environment.required, ...contract.environment.secrets.filter(item => item.local).map(item => item.name)];
  const id = await startContractContainer(docker, contract, { name, label, environment: env,
    allowConsoleLogs: !contract.environment.secrets.length && !contract.environment.required.length,
    network: ['-p', '127.0.0.1:' + service.port + ':' + (service.containerPort ?? service.port)] });
  try {
    await waitForContract(() => probe(contract), async () => await find() === id);
  } catch (error) {
    if (await find() === id) await docker(['container', 'stop', '--time', String(contract.lifecycle.stopSeconds), id]);
    throw error;
  }
  return 'ready at ' + endpoint(contract) + contract.routing.path;
}
