import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('the host bundle extracts with a traversable root when built under umask 077', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'phm-bundle-'));
  const source = fileURLToPath(new URL('../', import.meta.url));
  try {
    for (const entry of ['infra/prepare.mjs', 'infra/host', 'infra/runtime', 'src', 'projects', 'package.json']) {
      await cp(join(source, entry), join(workspace, entry), { recursive: true });
    }
    execFileSync('/bin/sh', ['-c', 'umask 077; exec "$@"', 'sh', process.execPath, 'infra/prepare.mjs'], {
      cwd: workspace,
    });
    const extracted = join(workspace, 'extracted');
    await mkdir(extracted);
    execFileSync('tar', ['--same-permissions', '-xzf', join(workspace, '.phm/aws/host.tar.gz'), '-C', extracted]);
    assert.equal((await stat(extracted)).mode & 0o777, 0o755);
    assert.ok((await stat(join(extracted, 'src/cli.ts'))).isFile());
    await assert.rejects(stat(join(extracted, 'src/application-cli.ts')), { code: 'ENOENT' });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
