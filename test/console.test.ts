import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OperationError } from '../src/command.ts';
import { withApplicationOperation } from '../src/application-operation.ts';
import { localDockerReady, localOperation, saveLocalOperation } from '../src/local-startup.ts';
import type { Contract } from '../src/catalog.ts';
import { dockerReadiness, ownedDockerStatus, quoteFolioLogEvents } from '../src/console/runtime.ts';
import { environmentReport } from '../src/console/environment.ts';
import { createSessions } from '../src/console/auth.ts';
import { validateSettings } from '../src/console/settings.ts';
import { projectFixture } from './project-fixture.ts';

test('Console sessions enforce login rate limits, idle and absolute expiry, and logout', async () => {
  let now = 1000;
  const sessions = createSessions(async value => value === 'valid', () => now);
  await assert.rejects(sessions.login('invalid'), /Incorrect/);
  await assert.rejects(sessions.login('valid'), /Wait briefly/);
  now += 1000;
  const first = await sessions.login('valid');
  assert.match(first.cookie, /Path=\/; HttpOnly; Secure; SameSite=Strict/);
  const old = sessions.read(first.cookie);
  const reset = await sessions.login('valid', first.cookie);
  assert.notEqual(old.csrf, reset.csrf);
  assert.throws(() => sessions.read(first.cookie), /expired/);
  now += 31 * 60_000;
  assert.throws(() => sessions.read(reset.cookie), /expired/);
  const later = await sessions.login('valid');
  for (let n = 0; n < 16; n++) {
    now += 29 * 60_000;
    sessions.touch(sessions.read(later.cookie).id);
  }
  now += 16 * 60_000;
  assert.throws(() => sessions.read(later.cookie), /expired/);
  const final = await sessions.login('valid');
  assert.match(sessions.logout(sessions.read(final.cookie).id), /Max-Age=0/);
  assert.throws(() => sessions.read(final.cookie), /expired/);
});

test('Console settings accept local-only installations and normalize the exact HTTPS launcher', () => {
  assert.equal(validateSettings({}).profile, '');
  const settings = validateSettings({
    profile: 'phm-operator', region: 'us-east-1', bucket: 'example-artifacts', table: 'phm-lease',
    projectDomain: 'projects.example.com', launcher: 'https://demo.example.com/',
  });
  assert.equal(settings.launcher, 'https://demo.example.com');
  assert.equal(validateSettings({ activationFile: '/private/activation token' }).activationFile, '/private/activation token');
  assert.throws(() => validateSettings({ activationFile: 'activation-token' }), /PHM_ACTIVATION_TOKEN_FILE/);
  for (const launcher of ['http://demo.example.com', 'https://demo.example.com/app', 'https://127.0.0.1',
    'https://operator@demo.example.com', 'https://demo.example.com:443', 'https://phm.localhost.']) {
    assert.throws(() => validateSettings({ launcher }), /setting|valid DNS name/);
  }
  assert.throws(() => validateSettings({ password: 'unknown-setting' }), /Unknown installation setting/);
});

test('application environment separates a build input, workspace settings, inherited values, and secret references', async () => {
  const contract = {
    id: 'famous-quotes',
    runtime: { mode: 'docker', driver: { entry: 'packaging/famous-quotes/local.mjs' } },
    environment: { required: ['ALLOWED_ORIGINS', 'SETTING', 'UNSET'],
      secrets: [{ name: 'MONGODB_URI', parameter: '/phm/apps/famous-quotes/MONGODB_URI', local: false }] },
  } as Contract;
  const report = await environmentReport(contract, { ALLOWED_ORIGINS: 'http://127.0.0.1:4312' },
    { ALLOWED_ORIGINS: 'ignored', SETTING: 'inherited launch value' });
  const states = Object.fromEntries(report.local.map(({ name, state, value }) => [name, [state, value]]));
  assert.deepEqual(states.ALLOWED_ORIGINS, ['configured', 'http://127.0.0.1:4312']);
  assert.deepEqual(states.SETTING, ['inherited', undefined]);
  assert.deepEqual(states.UNSET, ['missing', undefined]);
  assert.deepEqual(states.MONGODB_URI, ['unavailable', undefined]);
  const build = report.local.find(row => row.name === 'VITE_API_URL');
  assert.equal(build?.stage, 'Build');
  assert.equal(build?.value, '/app/api');
  assert.match(build?.change ?? '', /Rebuild image and reapprove/);
  assert.equal(report.aws.find(row => row.name === 'VITE_API_URL')?.state, 'unavailable');
  assert.doesNotMatch(JSON.stringify(report), /inherited launch value/);
});

test('the reviewed QuoteFolio log projection drops arbitrary application output', () => {
  const time = '2026-11-25T07:00:00.000000000Z';
  const safe = time + ' Quotes MongoDB connection established.';
  assert.equal(quoteFolioLogEvents([
    safe, time + ' Quotes API listening. password=private', 'Authorization: bearer password',
    time + ' arbitrary output with private values', 'Quotes API listening.',
  ].join('\n')), safe);
});

test('Console authenticates admin requests, constrains file access, and keeps secret values out of reads', {
  timeout: 15_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'phm-console-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const host = 'phm.localhost:' + port;
  const origin = 'http://' + host;
  const password = 'disposable test password';
  const bin = join(home, 'bin');
  const cloud = join(home, 'cloud.json');
  await mkdir(bin);
  await writeFile(cloud, '{}');
  await writeFile(join(bin, 'aws'), `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(process.env.PHM_TEST_CLOUD, 'utf8'));
let result;
if (args[0] === 'sts' && args[1] === 'get-caller-identity') {
  result = { Account: '123456789012', Arn: 'mock-role' };
} else if (args[0] === 'dynamodb' && args[1] === 'get-item' && args.includes('--consistent-read')) {
  const key = JSON.parse(args[args.indexOf('--key') + 1]).pk.S;
  if (state.denied) { console.error('AccessDenied'); process.exit(1); }
  result = state[key] ?? {};
} else if (args[0] === 'ssm' && args[1] === 'describe-parameters') {
  const [filter] = JSON.parse(args[args.indexOf('--parameter-filters') + 1]);
  if (filter.Key !== 'Name' || filter.Option !== 'Equals') process.exit(2);
  result = { Parameters: (state.parameters ?? []).filter(param => filter.Values.includes(param.Name)) };
} else process.exit(2);
console.log(JSON.stringify(result));
`, { mode: 0o700 });
  const childEnv = { ...process.env, PHM_HOME: home, PHM_CONSOLE_PORT: String(port),
    AWS_PROFILE: 'fixture-profile', PHM_LEASE_TABLE: 'fixture-lease',
    PATH: bin + ':' + process.env.PATH, PHM_TEST_CLOUD: cloud,
    PHM_CATALOG_DIR: undefined, PHM_PROJECTS_DIR: undefined };
  const run = (...args: string[]) => spawn(
    process.execPath, [new URL('../src/console/server.ts', import.meta.url).pathname, ...args], { env: childEnv });
  const setup = run('init');
  setup.stdin.end(password + '\n');
  assert.equal((await once(setup, 'exit'))[0], 0);
  const passwordFile = join(home, 'state', 'console', 'password.json');
  assert.equal((await lstat(passwordFile)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(passwordFile, 'utf8'), /disposable/);

  const consoleProcess = run();
  t.after(() => { consoleProcess.kill(); });
  await Promise.race([
    once(consoleProcess.stdout, 'data'),
    once(consoleProcess, 'exit').then(() => { throw new Error('Console did not start.'); }),
  ]);
  let session: { cookie?: string; csrf?: string } = {};
  type Result = { status: number; cookie?: string; data: any };
  function api(path: string, body?: object, override: Record<string, string> = {}) {
    return new Promise<Result>((resolve, reject) => {
      const bytes = body === undefined ? undefined : JSON.stringify(body);
      const headers = {
        host, 'x-phm-console': '1', ...(session.cookie && { cookie: session.cookie }),
        ...(bytes !== undefined && { origin, 'content-type': 'application/json', 'x-phm-csrf': session.csrf ?? '',
          'content-length': String(Buffer.byteLength(bytes)) }),
        ...override,
      };
      const req = request({ host: '127.0.0.1', port, path: '/api/' + path, headers, method: bytes === undefined ? 'GET' : 'POST' },
        async res => {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode!, cookie: res.headers['set-cookie']?.[0], data: JSON.parse(Buffer.concat(chunks).toString()) });
        });
      req.on('error', reject);
      req.end(bytes);
    });
  }

  assert.equal((await api('apps')).status, 401);
  assert.equal((await api('health')).status, 401);
  assert.equal((await api('diagnostics/test-app')).status, 401);
  assert.equal((await api('environment/test-app')).status, 401);
  assert.equal((await api('settings')).status, 401);
  assert.equal((await api('operation', { operation: 'start' })).status, 401);
  assert.equal((await api('login', { password }, { origin: 'http://unrelated.example.com' })).status, 403);
  assert.equal((await api('login', { password }, { host: 'other.localhost:' + port })).status, 403);
  const login = await api('login', { password });
  assert.equal(login.status, 200);
  session = { cookie: login.cookie?.split(';', 1)[0], csrf: login.data.csrf };
  assert.equal((await api('apps', undefined, { 'sec-fetch-site': 'same-site' })).status, 403);
  assert.equal((await api('settings', { profile: 'wrong' }, { 'x-phm-csrf': '' })).status, 403);
  assert.equal((await api('entry', { path: 'packaging/../../arbitrary.mjs' })).status, 400);
  await mkdir(join(home, 'packaging'));
  await symlink(passwordFile, join(home, 'packaging', 'link.mjs'));
  assert.equal((await api('entry', { path: 'packaging/link.mjs' })).status, 400);
  const path = 'packaging/app.mjs';
  await writeFile(join(home, path), 'export {};\n');
  const { data } = await api('entry', { path });

  const contract = {
    version: 1, id: 'test-app', sources: [], runtime: { mode: 'native', driver: { entry: path, sha256: data.sha256, args: [] } },
    services: [{ id: 'web', port: 4529, health: { path: '/health', status: 200 }, memoryMiB: 64 }],
    environment: { required: ['SETTING'], secrets: [{ name: 'API_TOKEN', parameter: '/phm/apps/test-app/API_TOKEN', local: true }] },
    lifecycle: { idleTimeoutMinutes: 1, maxRuntimeMinutes: 2, stopSeconds: 2 }, routing: { path: '/', cookies: [] },
  };
  assert.equal((await api('validate', { contract: { ...contract, id: '/' } })).data.field, 'id');
  assert.equal((await api('apps', { contract })).status, 200);
  assert.equal((await api('apps', { contract })).status, 409);
  assert.deepEqual((await api('health')).data.checks, [{
    id: 'test-app', registry: 'contract', state: 'stopped', detail: 'The native supervisor is stopped.',
  }]);
  const report = (await api('diagnostics/test-app')).data;
  assert.equal(report.runtime.state, 'stopped');
  assert.deepEqual(report.health, { path: '/health', status: 200 });
  assert.match(report.restriction, /private configuration/);
  const { data: { fingerprint } } = await api('apps/test-app');
  const operation = { fingerprint, id: contract.id };
  const secret = 'only-from-the-private-write';
  assert.equal((await api('operation', { ...operation, operation: 'local-secret', name: 'API_TOKEN', value: secret })).status, 200);
  assert.equal((await api('operation', { ...operation, operation: 'local-secret', name: 'API_TOKEN', value: 'duplicate' })).status, 409);
  const secretPath = join(home, 'secrets', 'test-app', 'API_TOKEN');
  assert.equal(await readFile(secretPath, 'utf8'), secret);
  assert.equal((await lstat(secretPath)).mode & 0o777, 0o600);
  assert.equal((await api('operation', { ...operation, operation: 'logs' })).status, 403);
  const envReport = (await api('environment/test-app')).data;
  assert.equal(envReport.local.find((row: { name: string }) => row.name === 'API_TOKEN').state, 'configured');
  assert.equal(envReport.aws.find((row: { name: string }) => row.name === 'API_TOKEN').state, 'unavailable');
  assert.doesNotMatch(JSON.stringify(envReport), /only-from-the-private-write/);
  const remote = async () => (await api('environment/test-app/aws')).data.aws.find((row: { name: string }) => row.name === 'API_TOKEN');
  assert.equal((await remote()).state, 'missing');
  await writeFile(cloud, JSON.stringify({ parameters: [{ Name: '/phm/apps/test-app/API_TOKEN', Type: 'SecureString', Value: secret }] }));
  assert.equal((await remote()).state, 'configured');
  assert.doesNotMatch(JSON.stringify(await remote()), /only-from-the-private-write/);
  for (const route of ['apps', 'apps/test-app', 'jobs', 'settings']) {
    assert.doesNotMatch(JSON.stringify((await api(route)).data), new RegExp(secret));
  }
  const remove = { ...operation, operation: 'remove', confirmation: contract.id };
  assert.equal((await api('operation', { ...remove, confirmation: 'wrong' })).status, 400);
  assert.equal((await api('operation', remove, { 'x-phm-csrf': '' })).status, 403);

  async function job(body: object) {
    const accepted = await api('operation', body);
    assert.equal(accepted.status, 202);
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = (await api('jobs')).data.find((item: { id: string }) => item.id === accepted.data.id);
      if (current.state !== 'running') return current;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Operation did not finish');
  }

  const previousHome = process.env.PHM_HOME;
  process.env.PHM_HOME = home;
  try {
    await withApplicationOperation(contract.id, async () => {
      const blocked = await api('operation', remove);
      assert.equal(blocked.status, 409);
      assert.match(blocked.data.error, /already in progress/);
    });
  } finally {
    if (previousHome === undefined) delete process.env.PHM_HOME;
    else process.env.PHM_HOME = previousHome;
  }

  const startup = join(home, 'state', contract.id, 'start');
  await mkdir(startup, { recursive: true });
  assert.match((await job(remove)).detail, /Stop the local application/);
  await rm(startup, { recursive: true });
  assert.match((await job({ ...remove, fingerprint: 'stale' })).detail, /contract changed/);
  await writeFile(cloud, JSON.stringify({ denied: true }));
  assert.match((await job(remove)).detail, /lacks permission/);
  const release = { archiveSha256: '1'.repeat(64), contractSha256: '2'.repeat(64), cookies: [],
    idleTimeoutMinutes: 1, maxRuntimeMinutes: 2 };
  await writeFile(cloud, JSON.stringify({ catalog: { Item: { catalog: { S: JSON.stringify({ [contract.id]: release }) } } } }));
  assert.match((await job(remove)).detail, /Unpublish this application/);
  const lease = { phase: 'active', day: Math.floor(Date.now() / 86_400_000), starts: 1,
    release: { ...release, project: contract.id } };
  await writeFile(cloud, JSON.stringify({ host: { Item: { lease: { S: JSON.stringify(lease) } } } }));
  assert.match((await job(remove)).detail, /wait for its lease to clear/);
  await writeFile(cloud, '{}');

  await mkdir(join(home, 'catalog', 'legacy'));
  await writeFile(join(home, 'catalog', 'legacy', projectFixture.id + '.json'), JSON.stringify(projectFixture));
  assert.match((await job({ ...remove, id: projectFixture.id, confirmation: projectFixture.id })).detail, /compatibility registry/);
  const company = { ...contract, id: 'company-website', environment: { required: [], secrets: [] } };
  assert.equal((await api('apps', { contract: company })).status, 200);
  const companyRecord = (await api('apps/company-website')).data;
  const companyRemoval = { operation: 'remove', id: company.id, confirmation: company.id, fingerprint: companyRecord.fingerprint };
  const { release: _managedRelease, ...legacyLease } = lease;
  await writeFile(cloud, JSON.stringify({ host: { Item: { lease: { S: JSON.stringify(legacyLease) } } } }));
  assert.match((await job(companyRemoval)).detail, /wait for its lease to clear/);
  await writeFile(cloud, '{}');
  assert.equal((await job(companyRemoval)).state, 'succeeded');

  assert.equal((await job({ ...remove, operation: 'approve' })).state, 'succeeded');
  assert.equal((await api('apps', { contract: { ...contract, lifecycle: { ...contract.lifecycle, stopSeconds: 3 } }, fingerprint })).status, 200);
  const replaced = (await api('apps/test-app')).data.fingerprint;
  assert.equal((await job({ ...remove, operation: 'approve', fingerprint: replaced })).state, 'succeeded');
  assert.equal((await job({ ...remove, fingerprint: replaced })).state, 'succeeded');
  assert.equal((await api('apps/test-app')).status, 404);
  assert.deepEqual((await api('apps')).data.apps, []);
  for (const hash of [fingerprint, replaced]) {
    await assert.rejects(lstat(join(home, 'state', 'approvals', hash)), { code: 'ENOENT' });
    await assert.rejects(lstat(join(home, 'state', 'console', 'history', contract.id, hash + '.json')), { code: 'ENOENT' });
  }
  assert.equal(await readFile(join(home, path), 'utf8'), 'export {};\n');
  assert.equal(await readFile(secretPath, 'utf8'), secret);
  assert.equal((await api('apps', { contract })).status, 200);
  assert.equal((await api('apps/test-app')).data.approved, false);
  const cli = (confirmation: string) => spawn(process.execPath,
    [new URL('../src/cli.ts', import.meta.url).pathname, 'unregister', 'test-app', '--confirm', confirmation], { env: childEnv });
  assert.equal((await once(cli('wrong'), 'exit'))[0], 1);
  assert.equal((await once(cli('test-app'), 'exit'))[0], 0);
  assert.equal((await api('apps/test-app')).status, 404);

  assert.equal((await api('settings', { profile: 'fake-profile', launcher: 'https://demo.example.com/' })).status, 200);
  const settings = (await api('settings')).data;
  assert.equal(settings.active.profile, 'fixture-profile');
  assert.equal(settings.saved.profile, 'fake-profile');
  assert.equal(settings.saved.launcher, 'https://demo.example.com');
  assert.equal((await api('logout', {})).status, 200);
  assert.equal((await api('apps')).status, 401);
});

test('production status scopes reads and reports gateway throttling', async t => {
  const { production } = await import('../src/production.ts');
  const home = await mkdtemp(join(tmpdir(), 'phm-console-production-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const environment = {
    PHM_HOME: home,
    PHM_LEASE_TABLE: 'mock-lease',
    PHM_ACTIVATION_TOKEN_FILE: join(home, 'activation-token'),
  };
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const token = '5'.repeat(64);
  await writeFile(environment.PHM_ACTIVATION_TOKEN_FILE, token, { mode: 0o600 });
  const calls: string[] = [];
  let catalogDenied = false;
  let catalog: unknown;
  async function mockAws(args: string[]) {
    assert.deepEqual(args.slice(-2), ['--profile', 'fixture-profile']);
    calls.push(args[0] + ' ' + args[1]);
    if (args[0] === 'sts') return { Account: '123456789012', Arn: 'mock-role' };
    if (args[0] === 'ec2') return { Reservations: [{ Instances: [{ State: { Name: 'stopped' } }] }] };
    const key = JSON.parse(args[args.indexOf('--key') + 1]).pk.S;
    assert.equal(args[args.indexOf('--table-name') + 1], 'mock-lease');
    assert.ok(args.includes('--consistent-read'));
    assert.ok(['host', 'catalog'].includes(key));
    if (catalogDenied && key === 'catalog') throw new OperationError(403, 'Catalog access denied.');
    return key === 'catalog' && catalog ? { Item: { catalog: { S: JSON.stringify(catalog) } } } : {};
  }
  const mockLauncher: typeof fetch = async (url, options) => {
    assert.equal(url, 'https://demo.example.com/__phm/start');
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.method, 'POST');
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('origin'), 'https://demo.example.com');
    assert.equal(headers.get('x-phm-project'), 'fixture');
    assert.equal(headers.get('x-phm-activation'), token);
    return new Response('{"message":"Too Many Requests"}', { status: 429 });
  };
  const client = production({
    profile: 'fixture-profile', launcher: 'https://demo.example.com', table: environment.PHM_LEASE_TABLE,
    instance: 'i-00000000000000000', projectDomain: 'projects.example.com',
  }, 'https://demo.example.com', mockAws, mockLauncher);
  const status = await client.status();
  assert.deepEqual(status.catalog, { value: [] });
  assert.deepEqual(status.host, { value: 'stopped' });
  assert.deepEqual(status.lease, { value: { phase: 'idle', ready: false, maintenance: false } });
  assert.deepEqual(calls.sort(), ['dynamodb get-item', 'dynamodb get-item', 'ec2 describe-instances', 'sts get-caller-identity']);
  assert.doesNotMatch(JSON.stringify(status), /123456789012|mock-role/);
  await assert.rejects(client.control('start', 'fixture'), /launcher is throttling/);

  catalog = { fixture: { public: true, cookies: [], archiveSha256: 'a'.repeat(64), contractSha256: 'b'.repeat(64),
    idleTimeoutMinutes: 10, maxRuntimeMinutes: 20 } };
  assert.equal((await client.catalogAccess())[0]?.url, 'https://fixture.projects.example.com/');
  await writeFile(join(home, 'public-projects.tfvars.json'), JSON.stringify({
    project_aliases: { notes: { project: 'fixture', preferred: true } },
  }));
  assert.equal((await client.catalogAccess())[0]?.url, 'https://notes.projects.example.com/');

  catalogDenied = true;
  await chmod(environment.PHM_ACTIVATION_TOKEN_FILE, 0o644);
  const limited = await client.status();
  assert.deepEqual(limited.connection, { value: 'Authenticated' });
  assert.deepEqual(limited.catalog, { error: 'Catalog access denied.' });
  assert.equal(limited.configured, false);
  assert.match(limited.controlError ?? '', /owner-only regular file/);
  await assert.rejects(client.catalogAccess(), /Catalog access denied/);
  await assert.rejects(client.control('start', 'fixture'), /owner-only regular file/);
});

test('Console checks compatible Docker ownership, exit state, and the registered loopback binding', async () => {
  const contract: Contract = {
    version: 1, id: 'fixture', sources: [],
    runtime: { mode: 'docker', driver: { entry: 'packaging/local.mjs', sha256: 'a'.repeat(64), args: [] } },
    services: [{ id: 'web', image: 'sha256:' + 'b'.repeat(64), port: 4530, containerPort: 8080,
      health: { path: '/health', status: 200 }, memoryMiB: 64 }],
    environment: { required: [], secrets: [] },
    lifecycle: { idleTimeoutMinutes: 1, maxRuntimeMinutes: 2, stopSeconds: 2 }, routing: { path: '/app', cookies: [] },
  };
  const id = 'a'.repeat(64);
  const image = contract.services[0].image;
  let details = 'created 0 0001-01-01T00:00:00Z ' + image + ' null';
  const docker = async (args: string[]) => {
    if (args[0] === 'ps') {
      assert.ok(args.includes('name=^/phm-local-fixture$'));
      assert.ok(args.includes('label=org.phm.local=fixture'));
      return id;
    }
    assert.equal(args.at(-1), id);
    return details;
  };
  assert.equal((await ownedDockerStatus(contract, docker))?.state, 'starting');
  details = 'exited 17 2026-11-24T00:00:00Z ' + image + ' null';
  assert.deepEqual(await ownedDockerStatus(contract, docker), { state: 'failed', detail: 'The Docker container exited with code 17.' });
  details = 'running 0 2026-11-24T00:00:00Z ' + image + ' {"8080/tcp":[{"HostIp":"0.0.0.0","HostPort":"4530"}]}';
  assert.deepEqual(await ownedDockerStatus(contract, docker), { state: 'failed', detail: 'The registered loopback port is not bound by this container.',
    startedAt: Date.parse('2026-11-24T00:00:00Z') });
});

test('Docker initialization uses its startup deadline and later failures stay unhealthy', () => {
  const failedProbe = { state: 'unhealthy', detail: 'unexpected HTTP 503.' } as const;
  const passedProbe = { state: 'ready', detail: 'HTTP 200' } as const;
  const launch = 1000;
  const budget = 45000;
  const check = (sample: typeof failedProbe | typeof passedProbe, now: number, ready = false, at = launch, failed = false) =>
    dockerReadiness(at, budget, sample, ready, now, failed);
  assert.equal(check(failedProbe, 2000).state, 'starting');
  assert.equal(check(failedProbe, 45999).deadline, 46000);
  assert.equal(check(failedProbe, 46000).state, 'failed');
  assert.equal(check(passedProbe, 2000).state, 'ready');
  assert.equal(check(failedProbe, 3000, true).state, 'unhealthy');
  assert.equal(check(failedProbe, 5000, false, 4500).state, 'starting');
  assert.equal(check(failedProbe, 75000).state, 'failed');
  assert.equal(check(failedProbe, 3000, false, launch, true).state, 'failed');
});

test('local lifecycle evidence is private and tied to the exact Docker launch', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'phm-local-startup-'));
  const previous = process.env.PHM_HOME;
  process.env.PHM_HOME = folder;
  t.after(async () => {
    if (previous === undefined) delete process.env.PHM_HOME;
    else process.env.PHM_HOME = previous;
    await rm(folder, { recursive: true, force: true });
  });
  const instance = 'a'.repeat(64);
  const replacement = 'b'.repeat(64);
  assert.equal(await localOperation('fixture'), undefined);
  await saveLocalOperation('fixture', 'starting');
  assert.equal(await localOperation('fixture'), 'starting');
  assert.equal(await localDockerReady('fixture', instance, 1000), false);
  await localDockerReady('fixture', instance, 1000, true);
  assert.equal(await localDockerReady('fixture', instance, 1000), true);
  assert.equal(await localDockerReady('fixture', instance, 2000), false);
  assert.equal(await localDockerReady('fixture', replacement, 1000), false);
  assert.equal((await lstat(join(folder, 'state', 'fixture', 'local-docker-ready'))).mode & 0o777, 0o600);
  await saveLocalOperation('fixture', 'stopping');
  assert.equal(await localOperation('fixture'), 'stopping');
  await saveLocalOperation('fixture', 'failed');
  assert.equal(await localOperation('fixture'), 'failed');
  await mkdir(join(folder, 'state', 'portfolio', 'fixture', 'starting'), { recursive: true });
  const contract = { id: 'fixture', runtime: { mode: 'docker', driver: { entry: 'packaging/local.mjs' } } } as Contract;
  assert.deepEqual(await ownedDockerStatus(contract, async () => ''), {
    state: 'failed', detail: 'The startup operation ended before its driver finished.',
  });
});

test('production Console reports shared applications and scopes lifecycle requests', async t => {
  const { production } = await import('../src/production.ts');
  const home = await mkdtemp(join(tmpdir(), 'phm-console-shared-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, 'activation');
  const previousTable = process.env.PHM_LEASE_TABLE;
  const previousToken = process.env.PHM_ACTIVATION_TOKEN_FILE;
  process.env.PHM_LEASE_TABLE = 'mock-lease';
  process.env.PHM_ACTIVATION_TOKEN_FILE = file;
  t.after(() => {
    if (previousTable === undefined) delete process.env.PHM_LEASE_TABLE;
    else process.env.PHM_LEASE_TABLE = previousTable;
    if (previousToken === undefined) delete process.env.PHM_ACTIVATION_TOKEN_FILE;
    else process.env.PHM_ACTIVATION_TOKEN_FILE = previousToken;
  });
  await writeFile(file, '5'.repeat(64), { mode: 0o600 });
  const now = Date.now();
  const app = (project: string) => ({ version: project, phase: 'active', day: 1, starts: 2, startedAt: now,
    release: { project, archiveSha256: 'a'.repeat(64), contractSha256: 'c'.repeat(64),
      resources: { memoryMiB: 64, outbound: false, persistent: false } } });
  const row = { schema: 2, version: 'host', phase: 'active', day: 1, starts: 2,
    capacity: { memoryMiB: 640, cpuMillis: 1900, storageMiB: 3072 },
    apps: { first: { ...app('first'), readyAt: now, lastActivity: now }, second: app('second') } };
  let saved: object = row;
  let creditReads = 0;
  async function aws(args: string[]) {
    if (args[0] === 'sts') return { Account: 'fixture', Arn: 'fixture' };
    if (args[0] === 'ec2') return { Reservations: [{ Instances: [{ State: { Name: 'running' } }] }] };
    if (args[0] === 'cloudwatch') {
      creditReads++;
      assert.ok(args.includes('CPUCreditBalance'));
      return { Datapoints: [{ Average: 2, Timestamp: new Date(now - 300_000).toISOString() },
        { Average: 0.125, Timestamp: new Date(now).toISOString() }] };
    }
    const key = JSON.parse(args[args.indexOf('--key') + 1]).pk.S;
    return key === 'host' ? { Item: { lease: { S: JSON.stringify(saved) } } } : {};
  }
  const requests: [string, string | null, string | null][] = [];
  const launcher: typeof fetch = async (url, options) => {
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('x-phm-activation'), '5'.repeat(64));
    assert.equal(headers.get('origin'), 'https://demo.example.com');
    requests.push([String(url), headers.get('x-phm-project'), headers.get('x-phm-restart')]);
    if (headers.get('x-phm-project') === 'full') return new Response('{"state":"capacity"}', { status: 409 });
    if (String(url).endsWith('/logs')) return new Response('fixture stdout');
    return new Response('{"state":"accepted"}', { status: 202 });
  };
  const client = production({ profile: 'operator', table: 'mock-lease', instance: 'i-123',
    launcher: 'https://demo.example.com', projectDomain: 'projects.example.com' }, 'https://demo.example.com', aws, launcher);
  const result = await client.status();
  const lease = result.lease && 'value' in result.lease ? result.lease.value : undefined;
  assert.ok(lease && 'applications' in lease && lease.applications && lease.capacity);
  assert.deepEqual(lease.applications.map(entry => [entry.project, entry.ready]), [['first', true], ['second', false]]);
  assert.deepEqual(lease.capacity.available, { memoryMiB: 464, cpuMillis: 800, storageMiB: 1536 });
  assert.deepEqual(result.credits, { balance: 0.125, at: now });
  await client.status();
  assert.equal(creditReads, 1);
  await assert.rejects(client.assertUnpublished('second'), /Stop the production session/);
  await assert.rejects(client.control('start', 'full'), /insufficient capacity/);
  await client.control('stop', 'first');
  await client.control('restart', 'second');
  assert.equal(await client.control('logs', 'first'), 'fixture stdout');
  assert.deepEqual(requests.slice(1), [
    ['https://demo.example.com/__phm/stop', 'first', null],
    ['https://demo.example.com/__phm/start', 'second', '1'],
    ['https://demo.example.com/__phm/logs', 'first', null],
  ]);
  saved = app('first');
  await assert.rejects(client.control('stop', 'second'), /require the shared production runtime/);
  assert.equal(requests.length, 4);
});

test('local shared review accepts scoped start and blocks cloud operations', async t => {
  const { makeConsole } = await import('../src/console/server.ts');
  const home = await mkdtemp(join(tmpdir(), 'phm-review-console-'));
  const previous = process.env.PHM_HOME;
  process.env.PHM_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PHM_HOME;
    else process.env.PHM_HOME = previous;
    await rm(home, { force: true, recursive: true });
  });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const actions: [string, string | undefined][] = [];
  const { server, origin } = await makeConsole(address.port, async () => true, {
    async status() { return { checkedAt: Date.now(), configured: true, connection: { value: 'Connected' } }; },
    async control(operation, id) { actions.push([operation, id]); return 'Accepted'; },
  });
  server.listen(address.port, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const headers = { origin, 'x-phm-console': '1', 'content-type': 'application/json' };
  const login = await fetch(origin + '/api/login', { method: 'POST', headers, body: JSON.stringify({ password: 'fixture' }) });
  const { csrf, review } = await login.json();
  assert.equal(review, true);
  const cookie = login.headers.getSetCookie()[0].split(';', 1)[0];
  const post = (body: object) => fetch(origin + '/api/operation', { method: 'POST',
    headers: { ...headers, cookie, 'x-phm-csrf': csrf }, body: JSON.stringify(body) });
  assert.equal((await post({ operation: 'publish', id: 'test-app' })).status, 400);
  assert.equal((await post({ operation: 'production-stop', id: 'test-app' })).status, 400);
  assert.equal((await post({ operation: 'activate', id: 'test-app' })).status, 202);
  for (let attempt = 0; attempt < 20; attempt++) {
    const jobs = await fetch(origin + '/api/jobs', { headers: { cookie, 'x-phm-console': '1' } }).then(r => r.json());
    if (jobs[0]?.state === 'succeeded') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepEqual(actions, [['start', 'test-app']]);
});
