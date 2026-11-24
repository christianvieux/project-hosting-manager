import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, statfs, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { runPrivateCommand } from './command.ts';
import { parseContract, shaPattern, type Contract } from './catalog.ts';
import { dataDirectory, storageDirectory } from './paths.ts';

const MiB = 1024 ** 2;
const budget = 512 * MiB;
const reserve = 1024 * MiB;
const archiveName = /^([a-f0-9]{64})\.tar\.gz$/;

async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}

export function artifactBucket() {
  const value = process.env.PHM_ARTIFACT_BUCKET ?? '';
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value)) throw new Error('Set PHM_ARTIFACT_BUCKET to the approved private S3 bucket.');
  return value;
}

export const contractKey = (checksum: string) => 'contracts/' + checksum + '.json';
export const archiveKey = (id: string, checksum: string) => 'host/apps/' + id + '/' + checksum + '.tar.gz';

export function awsEnvironment() {
  return { ...process.env, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true', AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' };
}

async function getObject(key: string, path: string, bytes: number) {
  // GET Range bounds writes even if an object was incorrectly published.
  await runPrivateCommand('aws', ['s3api', 'get-object', '--no-cli-pager', '--bucket', artifactBucket(), '--key', key,
    '--range', 'bytes=0-' + bytes, path], { env: awsEnvironment(), signal: AbortSignal.timeout(120_000) });
  await chmod(path, 0o600);
}

export async function readS3Contract(checksum: string) {
  if (!shaPattern.test(checksum)) throw new Error('Expected an approved contract SHA-256.');
  const root = join(dataDirectory(), 'artifacts', 'cache');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(root, 'contract-'));
  try {
    const path = join(work, 'contract');
    await getObject(contractKey(checksum), path, 64 * 1024);
    const info = await lstat(path);
    if (!info.isFile() || info.size > 64 * 1024) throw new Error('S3 contract is not a bounded regular file.');
    const bytes = await readFile(path);
    if (createHash('sha256').update(bytes).digest('hex') !== checksum) throw new Error('S3 contract digest mismatch.');
    return parseContract(bytes);
  } finally { await rm(work, { recursive: true, force: true }); }
}

export async function cacheArtifact(contract: Contract) {
  const release = contract.release;
  if (!release) throw new Error('The contract has no approved production archive.');
  const directory = join(dataDirectory(), 'artifacts', 'cache');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = join(directory, 'artifact.lock');
  await mkdir(lock, { mode: 0o700 }).catch(() => { throw new Error('Artifact cache is locked. Check for an active fetch before removing the lock.'); });
  const { archiveSha256, bytes } = release;
  const filename = archiveSha256 + '.tar.gz';
  const path = join(directory, filename);
  try {
    const protectedSetting = process.env.PHM_CACHE_PROTECTED;
    const pinned = new Set(protectedSetting === 'none' ? [] : (protectedSetting ?? '').split(',').filter(Boolean));
    if ([...pinned].some(value => !shaPattern.test(value))) throw new Error('Invalid active or rollback cache digest.');
    const entries = await Promise.all((await readdir(directory)).filter(name => archiveName.test(name)).map(async name => {
      const info = await lstat(join(directory, name));
      if (!info.isFile()) throw new Error('Unexpected artifact cache entry.');
      return { name, size: info.size, used: info.mtimeMs };
    }));
    const existing = entries.find(item => item.name === filename);
    if (existing) {
      if (existing.size !== bytes || await digest(path) !== archiveSha256) throw new Error('Cached archive digest or length mismatch.');
      await utimes(path, new Date(), new Date());
      return path;
    }
    let used = entries.reduce((sum, item) => sum + item.size, 0);
    for (const item of entries.sort((a, b) => a.used - b.used)) {
      const free = await statfs(directory);
      if (used + bytes <= budget && free.bavail * free.bsize - bytes >= reserve) break;
      if (!process.env.PHM_CACHE_PROTECTED) {
        throw new Error('Set PHM_CACHE_PROTECTED to active and rollback archive digests before eviction.');
      }
      if (!pinned.has(item.name.slice(0, 64))) {
        await rm(join(directory, item.name));
        used -= item.size;
      }
    }
    const free = await statfs(directory);
    if (used + bytes > budget || free.bavail * free.bsize - bytes < reserve) {
      throw new Error('Insufficient artifact cache space after protecting active and rollback files.');
    }
    const pending = join(directory, '.download-' + randomUUID());
    try {
      const key = archiveKey(contract.id, archiveSha256);
      const fileDirectory = process.env.PHM_ARTIFACT_DIR;
      if (fileDirectory) {
        const source = join(storageDirectory(fileDirectory, 'PHM_ARTIFACT_DIR'), key);
        const entry = await lstat(source);
        if (!entry.isFile() || entry.size !== bytes) throw new Error('Local archive length mismatch.');
        await copyFile(source, pending);
      } else await getObject(key, pending, bytes);
      const info = await lstat(pending);
      if (!info.isFile() || info.size !== bytes || await digest(pending) !== archiveSha256) throw new Error('Downloaded archive digest or length mismatch.');
      await chmod(pending, 0o600);
      await rename(pending, path);
      return path;
    } finally { await rm(pending, { force: true }); }
  } finally { await rm(lock, { recursive: true, force: true }); }
}
