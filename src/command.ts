import { execFile, spawn } from 'node:child_process';

export class OperationError extends Error {
  readonly status: number;
  readonly field?: string;

  constructor(status: number, message: string, field?: string) {
    super(message);
    this.status = status;
    this.field = field;
  }
}

export class CommandError extends Error {
  readonly detail: string;

  constructor(executable: string, code: string | number | null | undefined, stderr: string) {
    const detail = stderr.trim();
    super(`${executable} failed (${code ?? 'interrupted'})${detail ? `: ${detail}` : ''}`);
    this.detail = detail;
  }
}

export function runCommand(
  executable: string,
  args: string[],
  env = process.env,
  signal?: AbortSignal,
  includeStderr = false,
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = execFile(executable, args, { env, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      signal?.removeEventListener('abort', abort);
      if (error) {
        reject(new CommandError(executable, error.code ?? error.signal, stderr));
      } else {
        resolve(includeStderr ? stdout + stderr : stdout);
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

export function runPrivateCommand(
  executable: 'aws' | 'docker',
  args: string[],
  { env, signal, input, capture = false }: {
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    input?: string | number;
    capture?: boolean;
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(executable, args, {
      shell: false,
      env,
      signal,
      killSignal: 'SIGKILL',
      stdio: [typeof input === 'string' ? 'pipe' : input ?? 'ignore', capture ? 'pipe' : 'ignore', 'ignore'],
    });
    const failure = () => reject(signal.aborted ? signal.reason : new Error(`${executable} private operation failed.`));
    const chunks: Buffer[] = [];
    let length = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > 64 * 1024) {
        child.kill('SIGKILL');
        failure();
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', failure);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else failure();
    });
    child.stdin?.on('error', failure);
    if (typeof input === 'string') child.stdin?.end(input);
  });
}
