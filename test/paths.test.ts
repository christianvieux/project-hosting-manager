import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { storageDirectory } from '../src/paths.ts';

const checkout = fileURLToPath(new URL('../', import.meta.url));

test('uses the checkout workspace regardless of the shell working directory', async () => {
  const module = new URL('../src/paths.ts', import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--input-type=module', '-e', 'console.log((await import(process.argv[1])).dataDirectory())', module,
  ], { cwd: tmpdir(), env: { ...process.env, PHM_HOME: undefined } });
  assert.equal(stdout.trim(), join(checkout, 'workspace'));
});

test('allows workspace and standalone host storage while rejecting writes into tracked source', async t => {
  const external = await mkdtemp(join(tmpdir(), 'phm-paths-'));
  t.after(() => rm(external, { recursive: true, force: true }));
  const alias = join(external, 'alias');
  await symlink(join(checkout, 'src'), alias, 'dir');
  assert.equal(storageDirectory(join(checkout, 'workspace', 'state'), 'PHM_HOME'), join(checkout, 'workspace', 'state'));
  assert.equal(storageDirectory(external, 'PHM_HOME'), external);
  assert.throws(() => storageDirectory(join(checkout, 'src'), 'PHM_HOME'), /must use workspace/);
  assert.throws(() => storageDirectory(join(alias, 'new'), 'PHM_HOME'), /must use workspace/);
  assert.throws(() => storageDirectory('relative', 'PHM_HOME'), /absolute/);
});
