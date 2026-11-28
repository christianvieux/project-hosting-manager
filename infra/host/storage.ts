import { chown, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { idPattern } from '../../src/catalog.ts';

async function directory(path: string, owner: number) {
  try {
    await mkdir(path, { mode: 0o700 });
    if (owner) await chown(path, owner, owner);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== owner || info.gid !== owner || (info.mode & 0o7777) !== 0o700) {
    throw new Error('Invalid managed persistent storage ownership or permissions.');
  }
}

export async function persistentMount(state: string, project: string) {
  if (!idPattern.test(project)) throw new Error('Invalid persistent storage application.');
  const root = join(state, 'persistent');
  await directory(root, 0);
  const location = join(root, project);
  await directory(location, 1000);
  return 'type=bind,source=' + location + ',target=/var/lib/phm-data,bind-recursive=disabled';
}
