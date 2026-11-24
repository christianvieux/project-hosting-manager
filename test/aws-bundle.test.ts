import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
    for (const entry of ['infra/prepare.mjs', 'infra/host', 'infra/runtime', 'src', 'package.json']) {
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
    const hostPath = join(workspace, '.phm/aws/host.tar.gz');
    const original = await readFile(hostPath);
    const catalog = { 'recipe-app': { archiveSha256: 'a'.repeat(64), cookies: ['phm.recipe.sid'] } };
    await writeFile(join(workspace, 'catalog.json'), JSON.stringify(catalog));
    execFileSync(process.execPath, ['infra/prepare.mjs', '--lambda-only', 'catalog.json'], { cwd: workspace });
    const content = execFileSync('python3', ['-c',
      'import sys,zipfile; print(zipfile.ZipFile(sys.argv[1]).read("release-catalog.json").decode())',
      join(workspace, '.phm/recipe-lambda/lambda.zip')], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(content), catalog);
    assert.ok(original.equals(await readFile(hostPath)));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
