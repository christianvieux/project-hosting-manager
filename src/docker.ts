import { runCommand, runPrivateCommand } from './command.ts';

export type DockerCommand = (args: string[], signal?: AbortSignal) => Promise<string>;
export type DockerInput = (id: string, input: string, signal: AbortSignal) => Promise<void>;

export class DockerTimeoutError extends Error {
  constructor(operation: string, seconds: number) {
    super(`Docker ${operation} timed out after ${seconds}s.`);
  }
}

async function runDocker(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const operation = args[0] === 'container' || args[0] === 'image' ? args.slice(0, 2).join(' ') : args[0];
  // Container wait is interrupted by the supervisor's lifecycle signal.
  if (operation === 'container wait' && signal) return runCommand('docker', args, env, signal);
  const seconds = operation === 'build' ? 600 : operation === 'image load' ? 90 : operation === 'container stop' ? 40
    : ['container create', 'container start', 'container rm', 'container run', 'image tag'].includes(operation) ? 15 : 5;
  const deadline = AbortSignal.timeout(seconds * 1000);
  const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    cancellation.throwIfAborted();
    return await runCommand('docker', args, env, cancellation, operation === 'logs' || operation === 'container logs');
  } catch (error) {
    if (deadline.aborted && error === deadline.reason) throw new DockerTimeoutError(operation, seconds);
    throw error;
  }
}

export async function connectLocalDocker(applicationEnvironment: NodeJS.ProcessEnv = {}): Promise<DockerCommand & { startWithInput: DockerInput }> {
  const configuredHost = process.env.DOCKER_CONTEXT ? undefined : process.env.DOCKER_HOST;
  const host = configuredHost || await runDocker([
    'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}',
  ], process.env).then((result) => result.trim()).catch((error: unknown) => {
    throw new Error(`Docker is unavailable. Install the Docker CLI and select a local context. ${error}`);
  });
  if (!host.startsWith('unix:///') && !host.startsWith('npipe:////./pipe/')) {
    throw new Error('Local PHM requires a Docker context backed by a local socket.');
  }

  const env: NodeJS.ProcessEnv = { ...process.env, ...applicationEnvironment, DOCKER_HOST: host };
  delete env.DOCKER_CONTEXT;
  const docker: DockerCommand = (args, signal) => runDocker(args, env, signal);
  const version = await docker(['version', '--format', '{{.Server.Version}}']).catch((error: unknown) => {
    throw new Error(`Docker is unavailable. Check that the daemon is running and accessible. ${error}`);
  });
  if (!(Number.parseInt(version, 10) >= 28)) {
    throw new Error('Local PHM requires Docker Engine 28 or later for loopback-only port publishing.');
  }
  return Object.assign(docker, {
    async startWithInput(id: string, input: string, signal: AbortSignal) {
      await runPrivateCommand('docker', ['container', 'start', '--attach', '--interactive', id], {
        env, signal, input,
      });
    },
  });
}
