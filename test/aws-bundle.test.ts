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
    const output = join(workspace, 'workspace/artifacts/phm');
    execFileSync('tar', ['--same-permissions', '-xzf', join(output, 'host.tar.gz'), '-C', extracted]);
    assert.equal((await stat(extracted)).mode & 0o777, 0o755);
    assert.ok((await stat(join(extracted, 'src/cli.ts'))).isFile());
    await assert.rejects(stat(join(extracted, 'src/application-cli.ts')), { code: 'ENOENT' });
    assert.ok((await stat(join(extracted, 'infra/host/managed.ts'))).isFile());
    assert.ok((await stat(join(extracted, 'infra/host/phm-managed.service'))).isFile());
    const hostPath = join(output, 'host.tar.gz');
    const original = await readFile(hostPath);
    const primary = execFileSync('python3', ['-m', 'zipfile', '-l', join(output, 'lambda.zip')], { encoding: 'utf8' });
    assert.doesNotMatch(primary, /release-catalog\.json/);
    const lambda = join(workspace, 'lambda');
    execFileSync('python3', ['-m', 'zipfile', '-e', join(output, 'lambda.zip'), lambda]);
    execFileSync(process.execPath, ['--input-type=module', '-e',
      'await Promise.all([import("./public.mjs"), import("./routing.mjs"), import("./shared-host.mjs")])'], { cwd: lambda });
    const catalog = { 'sample-app': { archiveSha256: 'a'.repeat(64), cookies: ['sample.sid'] } };
    await writeFile(join(workspace, 'catalog.json'), JSON.stringify(catalog));
    execFileSync(process.execPath, ['infra/prepare.mjs', '--lambda-only', 'catalog.json'], { cwd: workspace });
    const content = execFileSync('python3', ['-c',
      'import sys,zipfile; print(zipfile.ZipFile(sys.argv[1]).read("release-catalog.json").decode())',
      join(output, 'lambda.zip')], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(content), catalog);
    assert.ok(original.equals(await readFile(hostPath)));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
