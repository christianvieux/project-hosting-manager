import { mkdtemp, open, rm, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { runPrivateCommand } from './command.ts';

export type SecretResolver = (parameter: string, signal: AbortSignal) => Promise<string>;
type PrivateCommand = typeof runPrivateCommand;

export async function readSecretInput() {
  if (process.stdin.isTTY) throw new Error('Supply the secret through the hidden stdin workflow in the operations guide.');
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > 4096) throw new Error('The secret exceeds 4096 bytes.');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

export function validSecret(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
    && Buffer.byteLength(value) <= 4096;
}

async function withSecretInput<T>(value: string, use: (descriptor: number) => Promise<T>): Promise<T> {
  const memory = '/dev/shm';
  const tmpfsMagic = 0x01021994;
  if ((await statfs(memory)).type !== tmpfsMagic) throw new Error('Parameter registration requires a tmpfs at /dev/shm.');
  const directory = await mkdtemp(join(memory, 'phm-parameter-'));
  try {
    const path = join(directory, 'stdin');
    const handle = await open(path, 'wx+', 0o600);
    try {
      // AWS CLI reopens /dev/stdin. Node's subprocess pipe is a socket and
      // cannot be reopened. Unlink the tmpfs file before writing any bytes.
      await unlink(path);
      await handle.writeFile(value);
      return await use(handle.fd);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function createParameterStore(
  source: NodeJS.ProcessEnv = process.env, command: PrivateCommand = runPrivateCommand,
) {
  const { AWS_PROFILE: profile, AWS_REGION: region } = source;
  if (process.platform !== 'linux' || !profile || !/^[a-zA-Z0-9][a-zA-Z0-9_.@+-]*$/.test(profile)
      || !region || !/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region)) {
    throw new Error('Parameter Store requires Linux, AWS_PROFILE, and AWS_REGION.');
  }
  const env: NodeJS.ProcessEnv = {
    ...source,
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
    AWS_CLI_HISTORY_FILE: '/dev/null',
    AWS_CLI_FILE_ENCODING: 'UTF-8',
  };
  // Use the selected operator profile, even when the parent has ambient session keys.
  delete env.AWS_ACCESS_KEY_ID;
  delete env.AWS_SECRET_ACCESS_KEY;
  delete env.AWS_SESSION_TOKEN;
  delete env.AWS_SECURITY_TOKEN;
  delete env.AWS_WEB_IDENTITY_TOKEN_FILE;
  delete env.AWS_ROLE_ARN;
  delete env.AWS_ROLE_SESSION_NAME;
  delete env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  delete env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  delete env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
  delete env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
  const options = ['--profile', profile, '--region', region, '--no-cli-pager', '--no-cli-auto-prompt'];

  async function checkHistory(signal: AbortSignal) {
    const history = await command('aws', [...options, 'configure', 'get', 'cli_history'], {
      env, signal, capture: true,
    }).catch(() => '');
    signal.throwIfAborted();
    if (history.trim() !== 'disabled') {
      throw new Error('Set cli_history=disabled explicitly on the selected AWS CLI profile.');
    }
  }

  const resolve: SecretResolver = async (parameter, signal) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    await checkHistory(deadline);
    try {
      const output = await command('aws', [
        ...options, 'ssm', 'get-parameter', '--name', parameter, '--with-decryption', '--output', 'json',
      ], { env, signal: deadline, capture: true });
      const result = JSON.parse(output).Parameter;
      if (result?.Name !== parameter || result.Type !== 'SecureString' || !validSecret(result.Value)) {
        throw new Error();
      }
      return result.Value;
    } catch {
      signal.throwIfAborted();
      throw new Error('Parameter Store could not return the declared SecureString.');
    }
  };

  return {
    resolve,
    async put(parameter: string, value: string, overwrite: boolean) {
      if (!validSecret(value)) throw new Error('Enter a nonempty secret of up to 4096 UTF-8 bytes without NUL.');
      const signal = AbortSignal.timeout(20_000);
      await checkHistory(signal);
      try {
        await withSecretInput(value, (input) => command('aws', [
          ...options, 'ssm', 'put-parameter', '--name', parameter, '--type', 'SecureString',
          '--tier', 'Standard', '--value', 'file:///dev/stdin', ...(overwrite ? ['--overwrite'] : []),
        ], { env, signal, input }));
      } catch {
        throw new Error('Parameter Store write failed or could not be confirmed.');
      }
    },
  };
}
