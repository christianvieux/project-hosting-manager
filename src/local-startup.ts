import { open, lstat, writeFile, rename, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { dataDirectory } from './paths.ts';

type Operation = 'starting' | 'started' | 'stopping' | 'stopped' | 'failed';

export async function atomicFile(path: string, bytes: string | Buffer) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), '.phm-' + randomUUID());
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function statePath(id: string, name: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new Error('Invalid application ID.');
  let path = dataDirectory();
  for (const part of ['state', id, name]) {
    path = join(path, part);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && (info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o022)) {
      throw new Error('Unsafe local runtime state path.');
    }
  }
  return path;
}

async function readState(path: string) {
  const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (info.isFile() && info.size <= 256) return await file.readFile('utf8');
  } finally { await file.close(); }
}

export async function saveLocalOperation(id: string, operation: Operation) {
  await atomicFile(await statePath(id, 'local-operation'), operation + ' ' + process.pid + '\n');
}

export async function localOperation(id: string): Promise<Operation | undefined> {
  const value = await readState(await statePath(id, 'local-operation'));
  const match = /^(starting|started|stopping|stopped|failed) ([1-9]\d{0,9})\n$/.exec(value ?? '');
  if (!match) return;
  const phase = match[1] as Operation;
  if (phase === 'starting' || phase === 'stopping') {
    try { process.kill(Number(match[2]), 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'failed'; }
  }
  return phase;
}

export async function localDockerReady(id: string, instance: string, startedAt: number, ready = false) {
  const stamp = instance + ' ' + startedAt + '\n';
  const path = await statePath(id, 'local-docker-ready');
  if (await readState(path) === stamp) return true;
  if (!ready) return false;
  await atomicFile(path, stamp);
  return true;
}
