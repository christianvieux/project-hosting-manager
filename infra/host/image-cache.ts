import { lstat, mkdir, readFile, readdir, rename, rm, statfs, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DockerCommand } from '../../src/docker.ts';

const MiB = 1024 ** 2;
const reserve = 2048 * MiB;
const maxEntries = 3;
const maxBytes = 2048 * MiB;
const digest = /^[a-f0-9]{64}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const tagFor = (archive: string) => 'phm-verified:' + archive;

type Receipt = { contract: string; image: string; size: number };
type Entry = Receipt & { archive: string; used: number; path: string };

export async function findImage(docker: DockerCommand, tag: string) {
  return (await docker(['image', 'ls', '-q', '--no-trunc', '--filter', 'reference=' + tag])).trim();
}

async function inspect(docker: DockerCommand, ref: string) {
  const [image, sizeText] = (await docker(['image', 'inspect', '--format', '{{.Id}} {{.Size}}', ref])).trim().split(' ');
  const size = Number(sizeText);
  if (!imageId.test(image) || !Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid Docker image metadata.');
  return { image, size };
}

async function entries(directory: string): Promise<Entry[]> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await lstat(directory);
  if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o777) !== 0o700) {
    throw new Error('Invalid verified image cache directory.');
  }
  const result = [];
  for (const name of await readdir(directory)) {
    if (name === '.pending') {
      await rm(join(directory, name), { force: true });
      continue;
    }
    if (!digest.test(name)) continue;
    const path = join(directory, name);
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== root.uid || (info.mode & 0o777) !== 0o600 || info.size > 512) {
      throw new Error('Invalid verified image cache receipt.');
    }
    const receipt: Receipt = JSON.parse(await readFile(path, 'utf8'));
    if (!receipt || typeof receipt.contract !== 'string' || typeof receipt.image !== 'string'
        || !digest.test(receipt.contract) || !imageId.test(receipt.image)
        || !Number.isSafeInteger(receipt.size) || receipt.size <= 0 || receipt.size > maxBytes) {
      throw new Error('Invalid verified image cache receipt.');
    }
    result.push({ ...receipt, archive: name, used: info.mtimeMs, path });
  }
  return result.sort((a, b) => a.used - b.used);
}

// One systemd service owns the directory and the cache tag namespace. Never
// remove an image by ID, force an untag, or prune the shared Docker store.
export async function prepareVerifiedImage({ docker, directory, archive, contract, signal, retrieve, observe,
  protectedImages = new Set<string>() }: {
  docker: DockerCommand; directory: string; archive: string; contract: string; signal: AbortSignal;
  retrieve: () => Promise<{ path: string; tag: string; imageIds: string[]; marker: string }>;
  observe: (stage: 'retrieve' | 'load', hit: boolean) => void;
  protectedImages?: ReadonlySet<string>;
}) {
  signal.throwIfAborted();
  if (!digest.test(archive) || !digest.test(contract)) throw new Error('Invalid verified image cache key.');
  const tag = tagFor(archive);
  const dockerRoot = (await docker(['info', '--format', '{{.DockerRootDir}}'], signal)).trim();
  const free = async () => {
    const { bavail, bsize } = await statfs(dockerRoot);
    return bavail * bsize;
  };
  const retained = await entries(directory);
  async function evict(entry: Entry) {
    const ref = tagFor(entry.archive);
    const current = await findImage(docker, ref);
    if (current) {
      if (current !== entry.image) throw new Error('Verified image cache tag has changed.');
      await docker(['image', 'rm', ref]);
    }
    await rm(entry.path);
    retained.splice(retained.indexOf(entry), 1);
  }

  const previous = retained.find(entry => entry.archive === archive);
  if (previous) {
    const current = await findImage(docker, tag);
    if (current && current !== previous.image) throw new Error('Verified image cache tag has changed.');
    if (current && previous.contract === contract) {
      const metadata = await inspect(docker, tag);
      if (metadata.image !== previous.image || metadata.size !== previous.size) {
        throw new Error('Verified image cache metadata has changed.');
      }
      for (const entry of [...retained]) {
        if (await free() >= reserve) break;
        if (entry !== previous && !protectedImages.has(entry.archive)) await evict(entry);
      }
      if (await free() < reserve) throw new Error('Insufficient disk for the managed release.');
      await utimes(previous.path, new Date(), new Date());
      observe('load', true);
      return current;
    }
    await evict(previous);
  } else if (await findImage(docker, tag)) {
    throw new Error('Verified image cache tag exists without a receipt.');
  }

  for (const entry of [...retained]) {
    if (await free() >= reserve + 768 * MiB && retained.length < maxEntries) break;
    if (!protectedImages.has(entry.archive)) await evict(entry);
  }
  if (retained.length >= maxEntries || await free() < reserve + 768 * MiB) {
    throw new Error('Insufficient disk for the managed archive.');
  }
  observe('retrieve', false);
  const verified = await retrieve();
  signal.throwIfAborted();
  if (await findImage(docker, verified.tag)) throw new Error('Release tag already exists outside PHM-managed state.');
  await writeFile(verified.marker, verified.tag, { flag: 'wx', mode: 0o600, flush: true });
  observe('load', false);
  await docker(['image', 'load', '--input', verified.path], signal);
  const metadata = await inspect(docker, verified.tag);
  if (!verified.imageIds.includes(metadata.image)) throw new Error('Loaded image differs from the contract.');
  const retainable = metadata.size <= maxBytes;
  let used = retained.reduce((bytes, entry) => bytes + entry.size, 0);
  for (const entry of [...retained]) {
    if ((!retainable || used + metadata.size <= maxBytes) && await free() >= reserve) break;
    if (protectedImages.has(entry.archive)) continue;
    await evict(entry);
    used -= entry.size;
  }
  if (await free() < reserve) throw new Error('Insufficient disk after loading the managed image.');
  if (!retainable || used + metadata.size > maxBytes) return metadata.image;

  // Write the receipt first. Interruption before tagging leaves an inert
  // receipt, which the next activation removes when the tag is absent.
  const pending = join(directory, '.pending');
  await writeFile(pending, JSON.stringify({ contract, ...metadata }), { flag: 'wx', mode: 0o600, flush: true });
  await rename(pending, join(directory, archive));
  await docker(['image', 'tag', metadata.image, tag], signal);
  return metadata.image;
}
