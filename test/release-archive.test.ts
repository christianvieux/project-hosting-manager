import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyReleaseArchive } from '../infra/host/verify-release.ts';

test('release archive verification binds the bytes, manifest, tag, and source commit', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'phm-archive-test-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const repository = 'https://example.invalid/owner/recipe';
  const revision = 'a'.repeat(40);
  const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
  const arch = { os: 'linux', architecture: 'amd64' };
  const source = join(work, 'image');
  await mkdir(join(source, 'blobs', 'sha256'), { recursive: true });
  async function writeBlob(value: unknown) {
    const content = JSON.stringify(value);
    const name = 'blobs/sha256/' + digest(content);
    await writeFile(join(source, name), content);
    return { name, image: 'sha256:' + name.split('/').at(-1) };
  }
  const config = await writeBlob({
    ...arch,
    config: {
      User: '1000:1000',
      Labels: { 'org.opencontainers.image.source': repository, 'org.opencontainers.image.revision': revision },
    },
  });
  const { image } = await writeBlob({ schemaVersion: 2, config: { digest: config.image }, layers: [] });
  await writeFile(join(source, 'index.json'), JSON.stringify({
    schemaVersion: 2, manifests: [{ digest: image, platform: arch }],
  }));
  const archive = join(work, 'test.tar.gz');
  async function packageImage(tag: string) {
    await writeFile(join(source, 'manifest.json'), JSON.stringify([{ Config: config.name, RepoTags: [tag], Layers: [] }]));
    execFileSync('tar', ['-czf', archive, '-C', source, 'index.json', 'manifest.json', 'blobs']);
    return digest(await readFile(archive));
  }
  const expected = {
    project: 'recipe-app', repository, revision, image,
    archiveSha256: await packageImage(`phm/recipe-app/web:${revision}`),
  };
  await verifyReleaseArchive(archive, expected);
  await assert.rejects(verifyReleaseArchive(archive, { ...expected, archiveSha256: 'b'.repeat(64) }), /approved/);
  await assert.rejects(verifyReleaseArchive(archive, { ...expected, repository: 'https://unapproved.invalid/app' }), /approved/);
  await assert.rejects(verifyReleaseArchive(archive, {
    ...expected, archiveSha256: await packageImage(`phm/company-website/web:${revision}`),
  }), /approved/);
});
