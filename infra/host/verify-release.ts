import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { releaseIdentity, type Release } from '../runtime/releases.ts';

export type ExpectedImage = Release & { image: string; repository: string; revision: string; localImage?: string;
  secretNames?: string[] };
const exec = promisify(execFile);
const digestPattern = /^sha256:[a-f0-9]{64}$/;

function requireMatch(ok: unknown, field = 'digest or metadata'): asserts ok {
  if (!ok) throw new Error('Archive does not match the approved release image (' + field + ').');
}

function blob(digest: string): string {
  requireMatch(digestPattern.test(digest));
  return 'blobs/sha256/' + digest.slice(7);
}

export async function readArchiveMetadata(archive: string, member: string, digest?: string) {
  try {
    const { stdout } = await exec('tar', ['-xOzf', archive, '--', member], {
      timeout: 15_000, maxBuffer: 256 * 1024,
    });
    if (digest) requireMatch('sha256:' + createHash('sha256').update(stdout).digest('hex') === digest);
    return JSON.parse(stdout);
  } catch {
    throw new Error('Archive metadata is missing or invalid.');
  }
}

export async function verifyReleaseArchive(archive: string, expected: ExpectedImage) {
  releaseIdentity(expected.project, expected.archiveSha256);
  const repository = URL.parse(expected.repository);
  requireMatch(digestPattern.test(expected.image) && /^[a-f0-9]{40}$/.test(expected.revision)
    && repository?.protocol === 'https:' && !repository.username && !repository.password
    && !repository.search && !repository.hash && repository.pathname !== '/');
  const initial = await lstat(archive, { bigint: true });
  requireMatch(initial.isFile());
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  requireMatch(hash.digest('hex') === expected.archiveSha256);

  const tag = expected.localImage ? `phm-managed/${expected.project}:${expected.revision}`
    : `phm/${expected.project}/web:${expected.revision}`;
  const index = await readArchiveMetadata(archive, 'index.json');
  requireMatch(index.schemaVersion === 2 && Array.isArray(index.manifests) && index.manifests.length === 1, 'image index');
  const [entry] = index.manifests;
  requireMatch(entry?.digest === expected.image && (!entry.platform || (entry.platform.os === 'linux'
    && entry.platform.architecture === 'amd64')), 'manifest digest or platform');
  const manifest = await readArchiveMetadata(archive, blob(expected.image), expected.image);
  requireMatch(manifest.schemaVersion === 2 && digestPattern.test(manifest.config?.digest), 'image manifest');
  if (expected.localImage) requireMatch(
    manifest.config.digest === expected.localImage || expected.image === expected.localImage, 'local image identity');
  const layout = await readArchiveMetadata(archive, 'manifest.json');
  requireMatch(Array.isArray(layout) && layout.length === 1 && layout[0]?.Config === blob(manifest.config.digest)
    && Array.isArray(layout[0]?.RepoTags) && layout[0].RepoTags.length === 1 && layout[0].RepoTags[0] === tag
    && Array.isArray(layout[0].Layers) && Array.isArray(manifest.layers)
    && layout[0].Layers.length === manifest.layers.length
    && manifest.layers.every((layer: { digest: string }, i: number) => layout[0].Layers[i] === blob(layer.digest)), 'Docker archive layout');
  const config = await readArchiveMetadata(archive, blob(manifest.config.digest), manifest.config.digest);
  requireMatch(config.architecture === 'amd64' && config.os === 'linux'
    && /^[1-9][0-9]*(?::[1-9][0-9]*)?$/.test(config.config?.User)
    && config.config?.Labels?.['org.opencontainers.image.source'] === expected.repository
    && config.config.Labels['org.opencontainers.image.revision'] === expected.revision
    && Object.keys(config.config.Volumes ?? {}).length === 0
    && (config.config.Env ?? []).every((entry: string) => {
      if (typeof entry !== 'string') return false;
      const [name] = entry.split('=', 1);
      return !expected.secretNames?.includes(name)
        && !/(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|AWS_|_URI$)/i.test(name);
    }), 'image platform, user, source labels, volumes, or environment');
  const final = await lstat(archive, { bigint: true });
  requireMatch(initial.dev === final.dev && initial.ino === final.ino && initial.size === final.size
    && initial.mtimeNs === final.mtimeNs && initial.ctimeNs === final.ctimeNs);
  return { tag, imageIds: [expected.image, manifest.config.digest] as string[] };
}

if (import.meta.main) {
  const [archive, project, archiveSha256, image, repository, revision, ...extra] = process.argv.slice(2);
  if (!archive || !project || !archiveSha256 || !image || !repository || !revision || extra.length) {
    throw new Error('Usage: verify-release.ts <archive> <project> <sha256> <image-id> <repository> <revision>');
  }
  await verifyReleaseArchive(archive, { project, archiveSha256, image, repository, revision });
  console.log('Archive digest, image identity, and source revision verified.');
}
