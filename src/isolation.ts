import type { ServiceConfig, LocalApplicationConfig } from './config.ts';
import type { DockerCommand } from './docker.ts';
import { validSecret, type SecretResolver } from './secrets.ts';

export const containerNode = '/usr/local/bin/node';
export const imageIdPattern = /^sha256:[a-f0-9]{64}$/;

// The fixed bootstrap receives one JSON line over Docker stdin. Only its
// replacement process has the app environment. Stdout and stderr are discarded.
const bootstrap = [
  "const lines = require('node:readline').createInterface({ input: process.stdin, terminal: false });",
  "lines.once('close', () => process.exit(78));",
  "lines.once('line', (line) => {",
  "  try { process.execve(process.execPath, [process.execPath, '--', ...process.argv.slice(1)], JSON.parse(line)); }",
  "  catch { process.exit(78); }",
  "});",
].join('\n');

export function isolatedCommand(app: LocalApplicationConfig, service: ServiceConfig) {
  return {
    flags: [
      '--interactive', '--network', 'none', '--ipc', 'private',
      '--log-driver', 'none', '--ulimit', 'core=0:0', '--no-healthcheck',
      '--user', '1000:1000', '--workdir', app.workingDirectory === '.' ? '/app' : `/app/${app.workingDirectory}`,
      '--entrypoint', containerNode,
    ],
    args: ['--input-type=commonjs', '-e', bootstrap, '--', ...service.startup.slice(1)],
  };
}

export async function applicationInput(
  app: LocalApplicationConfig, port: number, host: NodeJS.ProcessEnv,
  resolveSecret: SecretResolver, signal: AbortSignal,
): Promise<string> {
  const environment: Record<string, string> = {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/node', NODE_ENV: 'production', PORT: String(port),
  };
  for (const name of app.requiredEnvironment) {
    const value = Object.hasOwn(host, name) ? host[name] : undefined;
    if (!validSecret(value)) throw new Error(`Missing or invalid required setting ${name}.`);
    environment[name] = value;
  }
  for (const { name, parameter } of app.secrets) {
    signal.throwIfAborted();
    try {
      const value = await resolveSecret(parameter, signal);
      if (!validSecret(value)) throw new Error();
      environment[name] = value;
    } catch {
      signal.throwIfAborted();
      throw new Error(`Could not resolve the declared secret for ${name}.`);
    }
  }
  signal.throwIfAborted();
  const input = JSON.stringify(environment) + '\n';
  if (Buffer.byteLength(input) > 64 * 1024) throw new Error('Application environment exceeds 64 KiB.');
  return input;
}

const readinessScript = [
  "const [port, path, timeout, expected] = process.argv.slice(1);",
  "const request = require('node:http').get({ host: '127.0.0.1', port, path,",
  "  signal: AbortSignal.timeout(Number(timeout)) }, (response) => {",
  "  response.destroy();",
  "  process.exitCode = response.statusCode === Number(expected) ? 0 : 1;",
  "});",
  "request.on('error', () => { process.exitCode = 1; });",
].join('\n');

export async function probeIsolated(docker: DockerCommand, id: string, service: ServiceConfig, signal?: AbortSignal) {
  const { health } = service;
  try {
    await docker([
      'exec', id, containerNode, '--input-type=commonjs', '-e', readinessScript, '--', String(service.port),
      health.path, String(Math.min(health.timeoutSeconds * 1000, 4500)), String(health.expectedStatus),
    ], signal);
    return { ready: true, detail: `HTTP ${health.expectedStatus}` };
  } catch {
    signal?.throwIfAborted();
    return { ready: false, detail: 'container HTTP readiness check failed' };
  }
}
