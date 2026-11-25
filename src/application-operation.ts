import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { idPattern } from './catalog.ts';
import { OperationError } from './command.ts';
import { dataDirectory } from './paths.ts';

export async function withApplicationOperation<T>(id: string, run: () => Promise<T>) {
  if (!idPattern.test(id)) throw new OperationError(400, 'Enter a valid lowercase application ID.');
  // A Linux abstract socket coordinates the CLI and Console and is released
  // by the kernel even if the process is interrupted.
  const directory = dataDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const workspace = await realpath(directory);
  const key = createHash('sha256').update(workspace + '\0' + id).digest('hex');
  const lock = createServer(socket => socket.destroy());
  lock.listen('\0phm-application-' + key);
  try {
    await once(lock, 'listening');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new OperationError(409, 'An application operation is already in progress.');
    }
    throw error;
  }
  try { return await run(); }
  finally { await new Promise<void>(resolve => lock.close(() => resolve())); }
}
