import { execFileSync } from 'node:child_process';
import { chmod, cp, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { loadProjects } from '../src/config.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, '.phm/aws');
const includeCompany = process.argv.slice(2).includes('--include-company');
if (process.argv.slice(2).some((arg) => arg !== '--include-company')) throw new Error('Usage: node infra/prepare.mjs [--include-company]');
if (process.platform !== 'linux' || process.arch !== 'x64' || process.versions.node.split('.')[0] !== '24') {
  throw new Error('Prepare the Ubuntu x86-64 host bundle with a trusted Linux x86-64 Node.js 24 binary.');
}

await mkdir(output, { recursive: true, mode: 0o700 });
const work = await mkdtemp(join(output, 'prepare-'));
try {
  const lambda = join(work, 'lambda');
  const host = join(work, 'host');
  await Promise.all([mkdir(lambda), mkdir(host)]);
  // The archived root becomes /opt/phm and must be traversable by DynamicUser.
  await chmod(host, 0o755);
  for (const name of ['lease', 'routing', 'lifecycle']) {
    const path = name === 'lifecycle' ? 'src/lifecycle.ts' : `infra/runtime/${name}.ts`;
    const source = await readFile(join(root, path), 'utf8');
    await writeFile(join(lambda, `${name}.mjs`),
      stripTypeScriptTypes(source.replace('../../src/lifecycle.ts', './lifecycle.mjs')));
  }
  for (const file of ['handler.mjs', 'launcher.html']) await copyFile(join(root, 'infra/runtime', file), join(lambda, file));
  for (const name of ['src', 'projects', 'package.json']) {
    await cp(join(root, name), join(host, name), {
      recursive: true,
      filter: (source) => source !== join(root, 'src/application-cli.ts'),
    });
  }
  await copyFile(process.execPath, join(host, 'node'));
  await chmod(join(host, 'node'), 0o755);
  await copyFile(join(root, 'infra/host/fixture.mjs'), join(host, 'fixture.mjs'));
  if (includeCompany) {
    const project = (await loadProjects()).find(({ id }) => id === 'company-website');
    if (!project || project.deployment.public !== 'blocked') throw new Error('Expected the private smoke-test project.');
    const [service] = project.services;
    const image = `phm/${project.id}/${service.id}:${service.repository.commit}`;
    execFileSync('docker', ['image', 'save', '--output', join(host, 'company-website.tar'), image], { stdio: 'inherit' });
  }
  const entries = ['handler.mjs', 'launcher.html', 'lease.mjs', 'routing.mjs', 'lifecycle.mjs'];
  const writeZip = [
    'import sys, zipfile',
    'from pathlib import Path',
    'with zipfile.ZipFile(sys.argv[1], "w") as archive:',
    '    for name in sys.argv[2:]:',
    '        archive.writestr(zipfile.ZipInfo(name), Path(name).read_bytes(), zipfile.ZIP_DEFLATED)',
  ].join('\n');
  execFileSync('python3', ['-c', writeZip, join(work, 'lambda.zip'), ...entries], { cwd: lambda });
  execFileSync('tar', [
    '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
    '-C', host, '-czf', join(work, 'host.tar.gz'), '.',
  ], { stdio: 'inherit' });
  for (const file of ['lambda.zip', 'host.tar.gz']) await rename(join(work, file), join(output, file));
  console.log('Prepared local AWS artifacts in .phm/aws/');
} finally {
  await rm(work, { recursive: true, force: true });
}
