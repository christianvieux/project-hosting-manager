import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { waitForContract } from '../src/contract-docker.ts';
import { activationIdentity, managedOriginPort, releaseIdentity } from '../infra/runtime/releases.ts';
import { releaseHeader } from '../infra/runtime/routing.ts';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const sha = (contents: Buffer | string) => createHash('sha256').update(contents).digest('hex');
const publicHost = 'demo.example.invalid';
const fixture = `
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

console.log('application server started');
createServer((req, res) => {
  if (req.url === '/health') return res.writeHead(204).end();
  if (req.url !== '/app') return res.writeHead(404).end();
  const key = process.env.FIXTURE_VALUE_FILE;
  res.end(JSON.stringify({
    message: process.env.FIXTURE_MESSAGE,
    loopbackOnly: Object.values(networkInterfaces()).flat().every(item => item.internal),
    secret: key ? readFileSync(key, 'utf8') === 'disposable-secret' : false,
  }));
}).listen(Number(process.env.PORT), process.env.HOST || '0.0.0.0');
`;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

function contract(id: string, port: number) {
  return {
    version: 1, id, sources: [{ url: 'https://example.invalid/testing/disposable', commit: 'a'.repeat(40) }],
    services: [{ id: 'web', port, health: { path: '/health', status: 204 }, memoryMiB: 64 }],
    environment: { required: ['FIXTURE_MESSAGE'], secrets: [] },
    lifecycle: { idleTimeoutMinutes: 2, maxRuntimeMinutes: 4, stopSeconds: 2 },
    routing: { path: '/app', cookies: [] },
  };
}

function cli(home: string, extra: NodeJS.ProcessEnv = {}) {
  return async (...args: string[]) => (await exec(process.execPath, [join(root, 'src/cli.ts'), ...args],
    { env: { ...process.env, PHM_HOME: home, PHM_CATALOG_DIR: undefined, PHM_PROJECTS_DIR: undefined,
      FIXTURE_MESSAGE: 'disposable', ...extra }, timeout: 120_000 })).stdout.trim();
}

test('native registration, exact approval, health, diagnostics and stop use the same contract', async t => {
  const home = await mkdtemp(join(tmpdir(), 'phm-native-'));
  const phm = cli(home);
  const id = 'disposable-native';
  const port = await freePort();
  const input = join(home, 'input.json');
  t.after(async () => {
    await phm('cleanup', id).catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(join(home, 'app.mjs'), fixture);
  const data = { ...contract(id, port), runtime: { mode: 'native', driver: { entry: 'app.mjs', sha256: sha(fixture), args: [] } } };
  await writeFile(input, JSON.stringify(data));
  assert.match(await phm('register', input), /disposable-native/);
  await assert.rejects(phm('register', input), /EEXIST/);
  await assert.rejects(phm('start', id), /Review the contract/);
  await phm('validate', id);
  await phm('approve', id);
  const settings = join(home, 'state', 'console', 'environment');
  await mkdir(settings, { recursive: true });
  await writeFile(join(settings, id + '.json'), '{"FIXTURE_MESSAGE":"saved workspace setting"}', { mode: 0o600 });
  const fromWorkspace = cli(home, { FIXTURE_MESSAGE: undefined });
  assert.match(await fromWorkspace('doctor', id), /stopped/);
  assert.match(await phm('start', id), /ready at/);
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/app`)).json()).message, 'saved workspace setting');
  assert.match(await phm('status', id), /ready/);
  assert.match(await phm('doctor', id), /ready/);
  assert.match(await phm('logs', id), /application server started/);
  assert.match(await phm('stop', id), /stopped/);
  await writeFile(input, JSON.stringify(data, null, 2));
  await phm('register', input, '--replace');
  await assert.rejects(phm('start', id), /Review the contract/);
});

const mockProvider = `
#!/usr/bin/env node
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
const [service, operation, ...args] = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
const home = process.env.PHM_TEST_PROVIDER;
if (!home) process.exit(1);
process.on('uncaughtException', error => {
  if (error.code !== 'EEXIST') fs.appendFileSync(join(home, 'mock-errors.log'), String(error) + String.fromCharCode(10));
  process.exit(1);
});
const read = file => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
const key = join(home, arg('--key'));
if (service === 's3api' && operation === 'put-object') {
  const body = fs.readFileSync(arg('--body'));
  const checksum = createHash('sha256').update(body).digest('base64');
  if (arg('--if-none-match') !== '*' || arg('--checksum-sha256') !== checksum) process.exit(1);
  fs.mkdirSync(dirname(key), { recursive: true });
  fs.writeFileSync(key, body, { flag: 'wx' });
} else if (service === 's3api' && operation === 'head-object') {
  console.log(JSON.stringify({ ChecksumSHA256: createHash('sha256').update(fs.readFileSync(key)).digest('base64') }));
} else if (service === 's3api' && operation === 'get-object') {
  const target = args[args.indexOf('--range') + 2];
  fs.copyFileSync(key, target);
} else if (service === 'dynamodb' && operation === 'get-item') {
  const item = read(join(home, JSON.parse(arg('--key')).pk.S + '.json'));
  console.log(JSON.stringify({ Item: item }));
} else if (service === 'dynamodb' && operation === 'put-item') {
  const pending = JSON.parse(arg('--item'));
  if (!['catalog', 'host'].includes(pending.pk.S)) process.exit(1);
  const path = join(home, pending.pk.S + '.json');
  const lock = path + '.lock';
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(lock); break; } catch (error) {
      if (error.code !== 'EEXIST' || i >= 80) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    const previous = read(path);
    const values = args.includes('--expression-attribute-values') ? JSON.parse(arg('--expression-attribute-values')) : {};
    if (previous ? previous.version.S !== (values[':old'] ?? values[':v'])?.S
        : arg('--condition-expression') !== 'attribute_not_exists(pk)') {
      console.error('ConditionalCheckFailedException');
      process.exitCode = 1;
    } else {
      fs.writeFileSync(path + '.next', JSON.stringify(pending));
      fs.renameSync(path + '.next', path);
    }
  } finally {
    fs.rmdirSync(lock);
  }
} else if (service === 'ssm' && operation === 'get-parameter') {
  if (!arg('--name').endsWith('/FIXTURE_VALUE')) process.exit(1);
  console.log(JSON.stringify({ Parameter: { Name: arg('--name'), Type: 'SecureString', Value: 'disposable-secret' } }));
} else process.exit(1);
`.trimStart();

test('disposable Docker releases serve exclusively and concurrently through the packaged production host', {
  skip: process.env.PHM_DOCKER_SMOKE !== '1', timeout: 240_000,
}, async t => {
  const home = await mkdtemp(join(root, 'workspace', 'phm-smoke-'));
  const runtime = await mkdtemp('/dev/shm/phm-smoke-');
  const id = 'disposable-' + randomUUID().slice(0, 8);
  const port = await freePort();
  const data = contract(id, port);
  const source = data.sources[0];
  const tag = `phm-managed/${id}:${source.commit}`;
  const sibling = id + '-sibling';
  const siblingTag = `phm-managed/${sibling}:${source.commit}`;
  const cacheTags = new Set<string>();
  const runner = id + '-runner';
  const bundle = join(home, 'bundle');
  const hostState = join(home, 'host-state');
  const logs = join(home, 'host.log');
  const cloud = join(home, 'provider');
  const bin = join(home, 'bin');
  const docker = async (...args: string[]) => (await exec('docker', args, { timeout: 120_000 })).stdout.trim();
  const mock = { PHM_TEST_PROVIDER: cloud, PHM_LEASE_TABLE: 'phm-smoke', PHM_ARTIFACT_BUCKET: 'phm-smoke-bucket' };
  const phm = cli(home, { ...mock, PATH: bin + ':' + process.env.PATH });
  async function writeHost<T extends { version: string }>(row: T) {
    const file = join(cloud, 'host.json');
    await writeFile(file + '.test', JSON.stringify({ version: { S: row.version }, lease: { S: JSON.stringify(row) } }));
    await rename(file + '.test', file);
  }
  let runnerStarted = false;
  t.after(async () => {
    if (runnerStarted) {
      await docker('stop', '--time', '50', runner).catch(() => {});
      await docker('rm', '-f', runner).catch(() => {});
    }
    await phm('cleanup', id).catch(() => {});
    await docker('image', 'rm', tag).catch(() => {});
    await docker('image', 'rm', siblingTag).catch(() => {});
    for (const cached of cacheTags) await docker('image', 'rm', cached).catch(() => {});
    await docker('image', 'rm', id).catch(() => {});
    if (runnerStarted) await docker('run', '--rm', '-v', home + ':/work', '-v', runtime + ':/runtime', 'ubuntu:24.04',
      'rm', '-rf', '/work/host-state', '/runtime').catch(() => {});
    await rm(runtime, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  assert.equal(await docker('ps', '-a', '--filter', 'name=^/phm-managed$', '-q'), '');
  assert.equal(await docker('ps', '--filter', 'publish=' + managedOriginPort, '-q'), '');
  for (const path of [cloud, bin, bundle, hostState]) await mkdir(path);
  await chmod(runtime, 0o700);
  await writeFile(join(bin, 'aws'), mockProvider, { mode: 0o755 });
  const context = join(home, 'context');
  await mkdir(context);
  await writeFile(join(context, 'app.mjs'), fixture);
  const base = await docker('image', 'inspect', '--format', '{{index .RepoDigests 0}}', 'node:24-bookworm-slim');
  await writeFile(join(context, 'Dockerfile'), [
    'FROM ' + base,
    `LABEL org.opencontainers.image.source="${source.url}" org.opencontainers.image.revision="${source.commit}"`,
    'COPY app.mjs /app.mjs', 'USER 1000:1000', 'CMD ["node", "/app.mjs"]', '',
  ].join('\n'));
  await docker('build', '--pull=false', '--provenance=false', '--network=none', '--platform', 'linux/amd64', '-t', tag, context);
  const image = await docker('image', 'inspect', '--format', '{{.Id}}', tag);
  const archive = join(home, 'app.tar.gz');
  await docker('image', 'save', '--platform', 'linux/amd64', '--output', join(home, 'app.tar'), tag);
  await exec('gzip', ['-n', join(home, 'app.tar')]);
  const archiveBytes = await readFile(archive);
  cacheTags.add('phm-verified:' + sha(archiveBytes));
  const index = JSON.parse((await exec('tar', ['-xOzf', archive, 'index.json'])).stdout);
  const manifestSha256 = index.manifests[0].digest.slice(7);
  const input = join(home, 'input.json');
  const parameter = '/phm/apps/' + id + '/FIXTURE_VALUE';
  await writeFile(input, JSON.stringify({
    ...data, services: [{ ...data.services[0], containerPort: 4100, image }], runtime: { mode: 'docker' },
    environment: { ...data.environment, secrets: [{ name: 'FIXTURE_VALUE', parameter }] },
    release: { archiveSha256: sha(archiveBytes), bytes: (await stat(archive)).size,
      production: { manifestSha256, settings: { FIXTURE_MESSAGE: 'production fixture' } } },
  }));
  await phm('register', input);
  await assert.rejects(phm('publish', id, archive), /Review the contract/);
  await phm('approve', id);
  await phm('start', id);
  assert.match(await phm('doctor', id), /ready/);
  assert.match(await phm('logs', id), /application server started/);
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/app`)).json()).message, 'disposable');
  await phm('stop', id);
  await phm('publish', id, archive);
  await phm('publish', id, archive);
  const catalog = JSON.parse(JSON.parse(await readFile(join(cloud, 'catalog.json'), 'utf8')).catalog.S);
  const release = { project: id, ...catalog[id] };
  const activation = randomUUID();
  await writeHost({ phase: 'active', startedAt: Date.now(), version: activation, activation, release });
  await docker('image', 'rm', tag);
  await exec(process.execPath, [join(root, 'infra/prepare.mjs')], { env: { ...process.env, PHM_BUNDLE_DIR: bundle } });
  await exec('tar', ['-xzf', join(bundle, 'host.tar.gz'), '-C', bundle]);
  // Enter the same Linux namespace and Docker path the EC2 service uses.
  const path = bin + ':' + bundle + ':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  await docker('run', '-d', '--name', runner, '--pid=host', '--cgroupns=host', '--network=host',
    '--cap-add=SYS_ADMIN', '--cap-add=SYS_PTRACE', '--security-opt=apparmor=unconfined',
    '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', '/usr/bin/docker:/usr/bin/docker:ro',
    '-v', home + ':' + home, '-v', runtime + ':' + runtime,
    ...Object.entries({ ...mock, PATH: path, PHM_HOME: hostState, RUNTIME_DIRECTORY: runtime, PHM_PUBLIC_HOST: publicHost,
      PHM_PRIVATE_IP: '127.0.0.1', PHM_CACHE_PROTECTED: 'none' }).flatMap(([key, value]) => ['-e', key + '=' + value]),
    'ubuntu:24.04', 'bash', '-c', 'mkdir -p /var/lib/docker; exec "$@" >"$0" 2>&1',
    logs, join(bundle, 'node'), join(bundle, 'infra/host/managed.ts'));
  runnerStarted = true;
  const url = `http://127.0.0.1:${managedOriginPort}`;
  const headers = { host: publicHost, [releaseHeader]: activationIdentity(releaseIdentity(id, release.archiveSha256), activation) };
  const request = (path: string, requestHeaders = headers) => new Promise<{ status?: number; body: string } | undefined>(resolve => {
    get(url + path, { headers: requestHeaders, signal: AbortSignal.timeout(1500) }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', () => resolve(undefined));
    }).on('error', () => resolve(undefined));
  });
  for (let attempt = 0; attempt < 60 && (await request('/__ready'))?.status !== 200; attempt++) await pause(500);
  const diagnostics = await readFile(logs, 'utf8').catch(() => 'No host logs.');
  const providerErrors = await readFile(join(cloud, 'mock-errors.log'), 'utf8').catch(() => '');
  assert.equal((await request('/__ready'))?.status, 200, diagnostics + providerErrors);
  const readLease = async () => JSON.parse(JSON.parse(await readFile(join(cloud, 'host.json'), 'utf8')).lease.S);
  for (let attempt = 0; attempt < 20 && (await readLease()).lastActivity === undefined; attempt++) await pause(250);
  assert.equal(typeof (await readLease()).lastActivity, 'number');
  assert.equal((await request('/app', { ...headers, [releaseHeader]: 'wrong-activation' }))?.status, 503);
  const response = await request('/app');
  assert.equal(response?.status, 200);
  assert.deepEqual(JSON.parse(response.body), { message: 'production fixture', loopbackOnly: true, secret: true });
  const metadata = await docker('container', 'inspect', 'phm-managed');
  assert.doesNotMatch(metadata, /disposable-secret/);
  await phm('unpublish', id);
  assert.equal((await request('/app'))?.status, 200);
  await writeHost({ phase: 'stopping', version: randomUUID() });
  for (let attempt = 0; attempt < 30 && (await request('/app'))?.status === 200; attempt++) await pause(500);
  assert.equal((await request('/app'))?.status, 503);
  for (let attempt = 0; attempt < 30 && await docker('ps', '-aq', '--filter', 'name=^/phm-managed$'); attempt++) await pause(500);
  assert.equal(await docker('ps', '-aq', '--filter', 'name=^/phm-managed$'), '');
  await phm('publish', id, archive);
  assert.equal(JSON.parse(JSON.parse(await readFile(join(cloud, 'catalog.json'), 'utf8')).catalog.S)[id].contractSha256,
    release.contractSha256);

  const siblingArchive = join(home, 'sibling.tar.gz');
  await docker('image', 'tag', image, siblingTag);
  await docker('image', 'save', '--platform', 'linux/amd64', '--output', join(home, 'sibling.tar'), siblingTag);
  await exec('gzip', ['-n', join(home, 'sibling.tar')]);
  await docker('image', 'rm', siblingTag);
  const siblingBytes = await readFile(siblingArchive);
  const archiveSha256 = sha(siblingBytes);
  cacheTags.add('phm-verified:' + archiveSha256);
  const siblingIndex = JSON.parse((await exec('tar', ['-xOzf', siblingArchive, 'index.json'])).stdout);
  const siblingInput = join(home, 'sibling.json');
  await writeFile(siblingInput, JSON.stringify({
    ...data, id: sibling, services: [{ ...data.services[0], containerPort: 4100, image }],
    runtime: { mode: 'docker' }, release: { archiveSha256, bytes: siblingBytes.length,
      production: { manifestSha256: siblingIndex.manifests[0].digest.slice(7), settings: { FIXTURE_MESSAGE: 'second fixture' } } },
  }));
  await phm('register', siblingInput);
  await phm('approve', sibling);
  await phm('publish', sibling, siblingArchive);
  const published = JSON.parse(JSON.parse(await readFile(join(cloud, 'catalog.json'), 'utf8')).catalog.S);
  const active = (project: string) => {
    const activation = randomUUID();
    return { version: activation, activation, phase: 'active', day: 1, starts: 2, startedAt: Date.now(),
      release: { project, ...published[project] } };
  };
  const apps = { [id]: active(id), [sibling]: active(sibling) };
  await writeHost({ schema: 2, version: randomUUID(), phase: 'active', day: 1, starts: 2,
    capacity: { memoryMiB: 1408, cpuMillis: 1900, storageMiB: 3072 }, apps });
  const scope = (project: string) => ({
    host: publicHost,
    [releaseHeader]: activationIdentity(releaseIdentity(project, apps[project].release.archiveSha256), apps[project].activation),
  });
  for (let attempt = 0; attempt < 90; attempt++) {
    const state = await readLease();
    if (state.apps?.[id]?.readyAt && state.apps?.[sibling]?.readyAt) break;
    await pause(500);
  }
  const both = await readLease();
  assert.ok(both.apps[id]?.readyAt && both.apps[sibling]?.readyAt, await readFile(logs, 'utf8'));
  assert.equal(JSON.parse((await request('/app', scope(id)))!.body).message, 'production fixture');
  assert.equal(JSON.parse((await request('/app', scope(sibling)))!.body).message, 'second fixture');
  assert.equal((await request('/__logs', scope(id)))?.status, 409);
  assert.match((await request('/__logs', scope(sibling)))!.body, /application server started/);
  const stopping = { ...both.apps[id], version: randomUUID(), phase: 'stopping', releaseAfter: Date.now() + 120_000 };
  await writeHost({ ...both, version: randomUUID(), apps: { ...both.apps, [id]: stopping } });
  for (let attempt = 0; attempt < 40 && (await readLease()).apps[id]; attempt++) await pause(350);
  assert.equal((await readLease()).apps[id], undefined);
  assert.equal((await request('/app', scope(id)))?.status, 503);
  assert.equal((await request('/app', scope(sibling)))?.status, 200);
});

test('fast connection refusals leave time for a slow service to become ready', async () => {
  let attempts = 0;
  await waitForContract(async () => ++attempts > 30 ? 'ready' : 'health endpoint unreachable');
  assert.equal(attempts, 31);
});
