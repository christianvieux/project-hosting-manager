import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OperationError } from '../src/command.ts';
import type { Contract } from '../src/catalog.ts';
import { dockerReadiness, ownedDockerStatus } from '../src/console/runtime.ts';
import { createSessions } from '../src/console/auth.ts';
import { validateSettings } from '../src/console/settings.ts';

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
  for (const launcher of ['http://demo.example.com', 'https://demo.example.com/app', 'https://127.0.0.1',
    'https://operator@demo.example.com', 'https://demo.example.com:443', 'https://phm.localhost.']) {
    assert.throws(() => validateSettings({ launcher }), /setting|valid DNS name/);
  }
  assert.throws(() => validateSettings({ password: 'unknown-setting' }), /Unknown installation setting/);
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
  const childEnv = { ...process.env, PHM_HOME: home, PHM_CONSOLE_PORT: String(port),
    AWS_PROFILE: '', PHM_CATALOG_DIR: undefined, PHM_PROJECTS_DIR: undefined };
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
  for (const route of ['apps', 'apps/test-app', 'jobs', 'settings']) {
    assert.doesNotMatch(JSON.stringify((await api(route)).data), new RegExp(secret));
  }
  assert.equal((await api('settings', { profile: 'fake-profile', launcher: 'https://demo.example.com/' })).status, 200);
  const settings = (await api('settings')).data;
  assert.equal(settings.active.profile, '');
  assert.equal(settings.saved.profile, 'fake-profile');
  assert.equal(settings.saved.launcher, 'https://demo.example.com');
  assert.equal((await api('logout', {})).status, 200);
  assert.equal((await api('apps')).status, 401);
});

test('production status scopes reads and distinguishes the quota from gateway throttling', async t => {
  const { production } = await import('../src/production.ts');
  const home = await mkdtemp(join(tmpdir(), 'phm-console-production-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const environment = {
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
    return {};
  }
  let body = '{"code":"DAILY_START_LIMIT"}';
  const mockLauncher: typeof fetch = async (url, options) => {
    assert.equal(url, 'https://demo.example.com/__phm/start');
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.method, 'POST');
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('origin'), 'https://demo.example.com');
    assert.equal(headers.get('x-phm-project'), 'fixture');
    assert.equal(headers.get('x-phm-activation'), token);
    return new Response(body, { status: 429 });
  };
  const client = production({
    profile: 'fixture-profile', launcher: 'https://demo.example.com', table: environment.PHM_LEASE_TABLE,
    instance: 'i-00000000000000000', projectDomain: 'projects.example.com',
  }, 'https://demo.example.com', mockAws, mockLauncher);
  const status = await client.status();
  assert.deepEqual(status.catalog, { value: [] });
  assert.deepEqual(status.host, { value: 'stopped' });
  assert.deepEqual(status.lease, { value: { phase: 'idle', used: 0, remaining: 2, ready: false } });
  assert.deepEqual(calls.sort(), ['dynamodb get-item', 'dynamodb get-item', 'ec2 describe-instances', 'sts get-caller-identity']);
  assert.doesNotMatch(JSON.stringify(status), /123456789012|mock-role/);
  await assert.rejects(client.control('start', 'fixture'), /daily startup limit/);
  body = '{"message":"Too Many Requests"}';
  await assert.rejects(client.control('start', 'fixture'), /launcher is throttling/);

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
  let details = 'created 0 0001-01-01T00:00:00Z null';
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
  details = 'exited 17 2026-11-24T00:00:00Z null';
  assert.deepEqual(await ownedDockerStatus(contract, docker), { state: 'failed', detail: 'The Docker container exited with code 17.' });
  details = 'running 0 2026-11-24T00:00:00Z {"8080/tcp":[{"HostIp":"0.0.0.0","HostPort":"4530"}]}';
  assert.deepEqual(await ownedDockerStatus(contract, docker), { state: 'unhealthy', detail: 'The registered loopback port is not bound by this container.' });
});

test('Docker initialization uses its startup deadline and later failures stay unhealthy', () => {
  const failedProbe = { state: 'unhealthy', detail: 'unexpected HTTP 503.' } as const;
  const passedProbe = { state: 'ready', detail: 'HTTP 200' } as const;
  const launch = 1000;
  const budget = 45000;
  const check = (id: string, sample: typeof failedProbe | typeof passedProbe, now: number, at = launch) =>
    dockerReadiness('readiness-test', id, at, budget, sample, now);
  assert.equal(check('one', failedProbe, 2000).state, 'starting');
  assert.equal(check('one', failedProbe, 45999).deadline, 46000);
  assert.equal(check('one', failedProbe, 46000).state, 'failed');
  assert.equal(check('two', passedProbe, 2000).state, 'ready');
  assert.equal(check('two', failedProbe, 3000).state, 'unhealthy');
  assert.equal(check('two', failedProbe, 5000, 4500).state, 'starting');
  assert.equal(check('older', failedProbe, 75000).state, 'unhealthy');
});
