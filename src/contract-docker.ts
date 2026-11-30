import { request } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import type { Contract } from './catalog.ts';
import type { DockerCommand } from './docker.ts';

const probeTimeoutMs = 1200;
const startupIntervalMs = 300;
export const contractStartupBudgetMs = 45_000;

export async function probeContract(contract: Contract, socketPath?: string, signal?: AbortSignal) {
  const { port, health } = contract.services[0];
  const deadline = AbortSignal.timeout(probeTimeoutMs);
  return new Promise<string>(resolve => {
    const probe = request({
      ...(socketPath ? { socketPath } : { host: '127.0.0.1', port }),
      path: health!.path, agent: false, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    }, response => {
      response.destroy();
      resolve(response.statusCode === health!.status ? 'ready' : 'unexpected HTTP ' + response.statusCode);
    });
    probe.on('error', () => resolve('health endpoint unreachable'));
    probe.end();
  });
}

export async function waitForContract(readiness: () => Promise<string>, alive: () => boolean | Promise<boolean> = () => true,
  budgetMs = contractStartupBudgetMs) {
  const deadline = performance.now() + budgetMs;
  while (performance.now() < deadline && await alive()) {
    if (await readiness() === 'ready' && await alive()) return;
    await pause(Math.min(startupIntervalMs, Math.max(0, deadline - performance.now())));
  }
  throw new Error('Application failed its startup health check.');
}

export async function startContractContainer(docker: DockerCommand, contract: Contract,
  { name, label, network, environment, mounts = [], logs = true, allowConsoleLogs = false, signal, image = contract.services[0].image! }: {
    name: string; label: string; network: string[]; environment: string[]; mounts?: string[]; logs?: boolean; allowConsoleLogs?: boolean;
    signal?: AbortSignal; image?: string;
  }) {
  const service = contract.services[0];
  const port = service.containerPort ?? service.port!;
  const metadata = JSON.parse(await docker(['image', 'inspect', '--format', '{{json .}}', image], signal));
  if (!/^sha256:[a-f0-9]{64}$/.test(metadata.Id) || Object.keys(metadata.Config?.Volumes ?? {}).length) {
    throw new Error('The image has an invalid identity or declares implicit volumes.');
  }
  const id = (await docker(['container', 'run', '--detach', '--rm', '--name', name, '--label', label, '--read-only',
    ...(allowConsoleLogs ? ['--label', 'io.phm.console-logs=enabled'] : []), '--pull', 'never', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--ipc', 'private', '--ulimit', 'core=0:0', '--no-healthcheck',
    '--pids-limit', '96', '--memory', service.memoryMiB + 'm', '--cpus', '0.5',
    ...(logs ? ['--log-driver', 'json-file', '--log-opt', 'max-size=1m', '--log-opt', 'max-file=1'] : ['--log-driver', 'none']),
    ...network, '--env', 'PORT=' + port, ...environment.flatMap(key => ['--env', key]),
    ...mounts.flatMap(mount => ['--mount', mount]),
    '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m', metadata.Id, ...(service.args ?? [])], signal)).trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Docker did not return a container identity.');
  return id;
}
