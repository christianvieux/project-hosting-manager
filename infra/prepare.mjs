import { execFileSync } from 'node:child_process';
import { chmod, cp, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { validateContract } from '../src/catalog.ts';
import { dataDirectory, storageDirectory } from '../src/paths.ts';
import { loadReleaseCatalog } from './runtime/releases.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const lambdaOnly = args[0] === '--lambda-only';
if (!(args.length === 0 || (lambdaOnly && args.length <= 2))) {
  throw new Error('Usage: node infra/prepare.mjs [--lambda-only [legacy-catalog.json]]');
}
const output = storageDirectory(process.env.PHM_BUNDLE_DIR ?? join(dataDirectory(), 'artifacts', 'phm'), 'PHM_BUNDLE_DIR');
if (process.platform !== 'linux' || process.arch !== 'x64' || process.versions.node.split('.')[0] !== '24') {
  throw new Error('Prepare the Ubuntu x86-64 host bundle with a trusted Linux x86-64 Node.js 24 binary.');
}

await mkdir(output, { recursive: true, mode: 0o700 });
const work = await mkdtemp(join(output, 'prepare-'));
try {
  const lambda = join(work, 'lambda');
  await mkdir(lambda);
  const modules = ['lease', 'routing', 'releases', 'lifecycle', 'visitor-settings', 'public', 'shared-host'];
  for (const name of modules) {
    const path = ['lifecycle', 'visitor-settings'].includes(name) ? `src/${name}.ts` : `infra/runtime/${name}.ts`;
    const source = await readFile(join(root, path), 'utf8');
    await writeFile(join(lambda, `${name}.mjs`),
      stripTypeScriptTypes(source.replaceAll(/(from ['"])(?:\.\.\/\.\.\/src\/|\.\/)([a-z-]+)\.ts(['"])/g, '$1./$2.mjs$3')));
  }
  for (const file of ['handler.mjs', 'launcher.html', 'visitor.html']) await copyFile(join(root, 'infra/runtime', file), join(lambda, file));
  const entries = ['handler.mjs', 'launcher.html', 'visitor.html', ...modules.map(name => name + '.mjs')];
  if (lambdaOnly && args[1]) {
    const text = await readFile(args[1], 'utf8');
    const input = JSON.parse(text);
    const contracts = Array.isArray(input) ? input.map(validateContract) : undefined;
    if (contracts && new Set(contracts.map(contract => contract.id)).size !== contracts.length) {
      throw new Error('Duplicate application in release snapshot.');
    }
    const releaseCatalog = loadReleaseCatalog(contracts ? JSON.stringify(Object.fromEntries(
      contracts.filter(contract => contract.release).map(contract => [contract.id, {
        archiveSha256: contract.release.archiveSha256, cookies: contract.routing.cookies,
      }]),
    )) : text);
    const catalog = Object.fromEntries([...releaseCatalog].map(([id, target]) => [id, {
      archiveSha256: target.release.archiveSha256, cookies: target.origin.cookies,
    }]));
    await writeFile(join(lambda, 'release-catalog.json'), JSON.stringify(catalog));
    entries.push('release-catalog.json');
  }
  const writeZip = [
    'import sys, zipfile',
    'from pathlib import Path',
    'with zipfile.ZipFile(sys.argv[1], "w") as archive:',
    '    for name in sys.argv[2:]:',
    '        archive.writestr(zipfile.ZipInfo(name), Path(name).read_bytes(), zipfile.ZIP_DEFLATED)',
  ].join('\n');
  execFileSync('python3', ['-c', writeZip, join(work, 'lambda.zip'), ...entries], { cwd: lambda });
  if (!lambdaOnly) {
    const host = join(work, 'host');
    // The archived root becomes /opt/phm and must be traversable by DynamicUser.
    await mkdir(host);
    await chmod(host, 0o755);
    for (const name of ['src', 'package.json']) {
      await cp(join(root, name), join(host, name), {
        recursive: true,
        filter: (source) => source !== join(root, 'src/application-cli.ts') && source !== join(root, 'src/console'),
      });
    }
    await copyFile(process.execPath, join(host, 'node'));
    await chmod(join(host, 'node'), 0o755);
    await copyFile(join(root, 'infra/host/fixture.mjs'), join(host, 'fixture.mjs'));
    for (const [directory, files] of [
      ['infra/host', ['managed.ts', 'loopback-bridge.ts', 'container-network.ts', 'network-dns.ts',
        'network-policy.ts', 'network-relay.ts', 'outbound.ts', 'storage.ts', 'image-cache.ts', 'phm-managed.service',
        'phm-watchdog.service', 'phm-watchdog.timer', 'watchdog.ts', 'release-origin.ts', 'verify-release.ts', 'production-archive.ts']],
      ['infra/runtime', ['lease.ts', 'releases.ts', 'routing.ts', 'shared-host.ts']],
    ]) {
      await mkdir(join(host, directory), { recursive: true });
      for (const file of files) await copyFile(join(root, directory, file), join(host, directory, file));
    }
    execFileSync('tar', [
      '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--mode=u+rwX,go+rX,go-w',
      '-C', host, '-czf', join(work, 'host.tar.gz'), '.',
    ], { stdio: 'inherit' });
    await rename(join(work, 'host.tar.gz'), join(output, 'host.tar.gz'));
  }
  await rename(join(work, 'lambda.zip'), join(output, 'lambda.zip'));
  console.log('Prepared local ' + (lambdaOnly ? 'Lambda bundle' : 'AWS bundles') + ' in ' + output);
} finally {
  await rm(work, { recursive: true, force: true });
}
