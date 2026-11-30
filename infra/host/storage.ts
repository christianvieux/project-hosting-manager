import { chown, lstat, mkdir, open, readFile, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { idPattern } from '../../src/catalog.ts';
import { runCommand } from '../../src/command.ts';
import { persistentMiB } from '../runtime/shared-host.ts';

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

const mib = 1024 ** 2;
const volumePath = (state: string, project: string) => join(state, 'volumes', project);
const command = (path: string, args: string[]) => runCommand(path, args, undefined, AbortSignal.timeout(30_000));
// Docker resolves bind mounts in the host namespace. The managed systemd
// service has its own mount namespace because it uses ProtectHome.
const inHost = (path: string, args: string[]) =>
  command('/usr/bin/nsenter', ['--mount=/proc/1/ns/mnt', '--', path, ...args]);

async function mounted(path: string) {
  return (await readFile('/proc/1/mountinfo', 'utf8')).split('\n')
    .some(line => line.split(' ')[4] === path.replaceAll('\\', '\\134').replaceAll(' ', '\\040'));
}

export async function unmountPersistent(state: string, project: string) {
  const path = volumePath(state, project);
  if (await mounted(path)) await inHost('/usr/bin/umount', ['--', path]);
}

export async function persistentMount(state: string, project: string, bounded = false) {
  if (!idPattern.test(project)) throw new Error('Invalid persistent storage application.');
  const root = join(state, 'persistent');
  await directory(root, 0);
  const location = join(root, project);
  await directory(location, 1000);
  const bind = (path: string) => 'type=bind,source=' + path + ',target=/var/lib/phm-data,bind-recursive=disabled';
  if (!bounded) return bind(location);
  const volumes = join(state, 'volumes');
  await directory(volumes, 0);
  const mount = volumePath(state, project);
  await directory(mount, 0);
  const image = join(volumes, project + '.ext4');
  const pending = image + '.new';
  const info = await lstat(image).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info) {
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o7777) !== 0o600 || info.size !== persistentMiB * mib) {
      throw new Error('Invalid managed persistent storage image.');
    }
  } else {
    const { bavail, bsize } = await statfs(volumes);
    if (bavail * bsize < (2048 + persistentMiB) * mib) throw new Error('Insufficient disk for managed persistent storage.');
    await rm(pending, { force: true });
    await (await open(pending, 'wx', 0o600)).close();
    try {
      await command('/usr/bin/fallocate', ['-l', String(persistentMiB * mib), '--', pending]);
      await command('/usr/sbin/mkfs.ext4', ['-q', '-F', '-m', '0', pending]);
      await mountVolume(pending, mount);
      try {
        await inHost('/usr/bin/cp', ['-a', '--', location + '/.', mount]);
        await inHost('/usr/bin/chown', ['1000:1000', mount]);
        await inHost('/usr/bin/chmod', ['0700', mount]);
      } finally {
        await unmountPersistent(state, project);
      }
      await rename(pending, image);
    } finally {
      if (!await mounted(mount)) await rm(pending, { force: true });
    }
  }
  await mountVolume(image, mount);
  return bind(mount);
}

async function mountVolume(image: string, mount: string) {
  await inHost('/usr/bin/mount', ['-t', 'ext4', '-o', 'loop,nodev,nosuid,noexec', '--', image, mount]);
}
