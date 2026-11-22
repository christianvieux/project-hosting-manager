import { execFile } from 'node:child_process';

export class CommandError extends Error {
  readonly detail: string;

  constructor(executable: string, code: string | number | null | undefined, stderr: string) {
    const detail = stderr.trim();
    super(`${executable} failed (${code ?? 'interrupted'})${detail ? `: ${detail}` : ''}`);
    this.detail = detail;
  }
}

export function runCommand(
  executable: 'docker' | 'git',
  args: string[],
  env = process.env,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = execFile(executable, args, { env, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      signal?.removeEventListener('abort', abort);
      if (error) {
        reject(new CommandError(executable, error.code ?? error.signal, stderr));
      } else {
        resolve(stdout);
      }
    });
    function abort() {
      child.kill('SIGKILL');
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}
