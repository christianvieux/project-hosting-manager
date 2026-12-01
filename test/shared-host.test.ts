import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createSharedOrigin } from '../infra/host/release-origin.ts';
import { isLive, managedStartupUpdate, recordReadyOrActivity } from '../infra/runtime/lease.ts';
import { activationIdentity, releaseIdentity, type Release } from '../infra/runtime/releases.ts';
import { releaseHeader } from '../infra/runtime/routing.ts';
import { acknowledgeCleanup, appStore, availableCapacity, createSharedController, defaultCapacity,
  projectLease, reservation, setMaintenance, shared, type Capacity, type HostRow, type HostStore } from '../infra/runtime/shared-host.ts';

const minute = 60_000;
const first = { project: 'recipes', archiveSha256: 'a'.repeat(64), contractSha256: 'b'.repeat(64),
  idleTimeoutMinutes: 1, maxRuntimeMinutes: 10, cookies: [], resources: { memoryMiB: 192, outbound: true, persistent: false } };
const second = { ...first, project: 'quotefolio', archiveSha256: 'c'.repeat(64), idleTimeoutMinutes: 5 };
const third = { ...first, project: 'chapterlist', archiveSha256: 'd'.repeat(64),
  resources: { memoryMiB: 144, outbound: false, persistent: true } };

function fixture(capacity?: Capacity) {
  let row: HostRow | undefined;
  let state = 'stopped';
  let now = 10 * minute;
  let starts = 0;
  let stops = 0;
  const store: HostStore = {
    async read() { return row; },
    async replace(previous, next) {
      if (previous?.version !== row?.version) return false;
      row = next;
      return true;
    },
  };
  const clock = () => now;
  const compute = {
    async state() { return state; },
    async start() { starts++; state = 'running'; },
    async stop() { stops++; state = 'stopping'; },
  };
  async function ready(release: Release) {
    const app = projectLease(row, release.project)!;
    assert.equal(await recordReadyOrActivity(appStore(store, release.project), app, now, false), true);
  }
  async function clean(project: string) {
    await acknowledgeCleanup(store, project, projectLease(row, project)!.activation!, clock);
  }
  return { ...createSharedController(store, compute, capacity, clock), store, compute, ready, clean, clock,
    clockAdvance: (ms: number) => { now += ms; }, counts: () => ({ starts, stops }),
    host: () => { assert.ok(shared(row)); return row; }, state: (value: string) => { state = value; } };
}

test('one compute start admits independent, idempotent sessions with reserved capacity', async () => {
  const f = fixture({ ...defaultCapacity, memoryMiB: 1408 });
  assert.deepEqual(await Promise.all([f.activate(first), f.activate(second), f.activate(first), f.activate(third)]),
    ['accepted', 'accepted', 'accepted', 'accepted']);
  assert.deepEqual(Object.keys(f.host().apps).sort(), ['chapterlist', 'quotefolio', 'recipes']);
  assert.equal(f.host().starts, 3);
  assert.deepEqual(f.counts(), { starts: 1, stops: 0 });
  assert.deepEqual(availableCapacity(f.host()), { memoryMiB: 664, cpuMillis: 0, storageMiB: 512 });
  assert.equal(reservation({ ...first, resources: undefined }).memoryMiB, 352);
});

test('memory, CPU and storage reject admissions without changing active sessions', async () => {
  for (const [axis, limit] of [['memoryMiB', 500], ['cpuMillis', 1000], ['storageMiB', 1000]] as const) {
    const f = fixture({ ...defaultCapacity, [axis]: limit });
    assert.equal(await f.activate(first), 'accepted');
    const original = f.host();
    assert.equal(await f.activate(second), 'capacity');
    assert.equal(f.host(), original);
    assert.deepEqual(f.counts(), { starts: 1, stops: 0 });
  }
});

test('expiry, activity, failure and cleanup are scoped, and the last cleanup fences shutdown', async () => {
  const f = fixture();
  await Promise.all([f.activate(first), f.activate(second)]);
  await Promise.all([f.ready(first), f.ready(second)]);
  const before = f.host().apps.quotefolio;
  f.clockAdvance(minute + 1);
  assert.equal(await recordReadyOrActivity(appStore(f.store, second.project), before, f.clock(), true), true);
  await f.sweep();
  assert.equal(f.host().apps.recipes.phase, 'stopping');
  assert.equal(f.host().apps.quotefolio.lastActivity, f.clock());
  await f.sweep({ guest: true });
  assert.equal(f.counts().stops, 0);
  await f.clean(first.project);
  assert.equal(f.host().apps.recipes, undefined);
  const healthy = f.host().apps.quotefolio;
  assert.ok(isLive(healthy, f.clock()));
  const failing = managedStartupUpdate(healthy, healthy, f.clock(), 'failed')!;
  assert.ok(await appStore(f.store, second.project).replace(healthy, failing));
  await f.sweep();
  await f.sweep();
  assert.equal(f.counts().stops, 0);
  await f.clean(second.project);
  assert.equal(f.host().apps.quotefolio.failure?.project, second.project);
  await f.sweep();
  assert.equal(f.host().phase, 'stopping');
  assert.equal(await f.activate(third), 'busy');
  f.state('stopped');
  f.clockAdvance(minute);
  await f.sweep();
  assert.equal(f.host().phase, 'idle');
  assert.equal(await f.activate(third), 'accepted');
  assert.deepEqual(f.counts(), { starts: 2, stops: 1 });
});

test('an application restart pins the replacement and ignores stale cleanup and activity', async () => {
  const f = fixture();
  await f.activate(first);
  await f.activate(second);
  await f.ready(first);
  await f.ready(second);
  const earlier = f.host().apps.recipes;
  const other = f.host().apps.quotefolio;
  const revision = { ...first, contractSha256: 'e'.repeat(64) };
  assert.equal(await f.activate(revision, true), 'accepted');
  assert.equal(f.host().apps.recipes.phase, 'stopping');
  await f.clean(first.project);
  const current = f.host().apps.recipes;
  assert.notEqual(current.activation, earlier.activation);
  assert.deepEqual(current.release, revision);
  await acknowledgeCleanup(f.store, first.project, earlier.activation!, f.clock);
  assert.equal(await appStore(f.store, first.project).replace(earlier, { ...earlier, version: 'late' }), false);
  assert.equal(f.host().apps.recipes, current);
  assert.equal(f.host().apps.quotefolio, other);
  assert.deepEqual(f.counts(), { starts: 1, stops: 0 });
});

test('reckoning with stopped compute or a delayed start preserves newer admissions', async () => {
  const f = fixture();
  await f.activate(first);
  f.state('stopped');
  await f.sweep();
  assert.equal(f.counts().starts, 1);
  f.clockAdvance(31_000);
  await f.sweep();
  assert.equal(f.counts().starts, 2);
  await f.ready(first);
  await f.activate(second);
  f.state('stopped');
  await f.sweep();
  assert.equal(f.host().apps.recipes.phase, 'stopping');
  assert.equal(f.host().apps.quotefolio.phase, 'active');
  f.clockAdvance(31_000);
  await f.sweep();
  assert.equal(f.counts().starts, 3);
});

test('watchdog bounds abandoned cleanup and protects a new session during a stale shutdown decision', async () => {
  const f = fixture();
  await f.activate(first);
  await f.ready(first);
  await f.shutdown(first.project);
  f.clockAdvance(2 * minute + 1);
  const other = createSharedController(f.store, { ...f.compute, async state() {
    assert.equal(await f.activate(second), 'accepted');
    return 'running';
  } }, defaultCapacity, f.clock);
  await other.sweep({ guest: true });
  assert.equal(f.counts().stops, 0);
  assert.equal(f.host().apps.quotefolio.phase, 'active');
  await f.shutdown(second.project);
  f.clockAdvance(2 * minute + 1);
  await f.sweep({ guest: true });
  assert.equal(f.counts().stops, 1);
});

test('cleanup cannot promote a queued restart after the watchdog fences compute shutdown', async () => {
  const f = fixture();
  await f.activate(first);
  await f.ready(first);
  assert.equal(await f.activate(first, true), 'accepted');
  f.clockAdvance(2 * minute + 1);
  await f.sweep({ guest: true });
  assert.equal(f.host().phase, 'stopping');
  await f.clean(first.project);
  assert.equal(f.host().apps.recipes, undefined);
  assert.deepEqual(f.counts(), { starts: 1, stops: 1 });
});

test('one private listener serves both activations and removes only the scoped route', async t => {
  const backends = await Promise.all([first, second].map(async ({ project }) => {
    const server = createServer((req, res) => res.end(project + ' ' + req.headers.host)).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return address.port;
  }));
  const origin = createSharedOrigin();
  const operator = 'launcher.example.test';
  const one = '11111111-1111-4111-8111-111111111111';
  const two = '22222222-2222-4222-8222-222222222222';
  const remove = origin.register(first, operator, backends[0], one, undefined, async () => 'recipes only');
  origin.register(second, operator, backends[1], two);
  origin.server.listen(0, '127.0.0.1');
  t.after(() => origin.server.close());
  await once(origin.server, 'listening');
  const address = origin.server.address();
  assert.ok(address && typeof address !== 'string');
  function get(release: Release, id: string, visitor: string | null = release.project, path = '/app') {
    return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      request({ host: '127.0.0.1', port: (address as { port: number }).port, path, headers: {
        host: operator, ...(visitor && { 'x-phm-app-host': visitor + '.projects.example.test' }),
        [releaseHeader]: activationIdentity(releaseIdentity(release.project, release.archiveSha256), id),
      } }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject).end();
    });
  }
  assert.deepEqual(await Promise.all([get(first, one), get(second, two)]), [
    { status: 200, body: 'recipes recipes.projects.example.test' },
    { status: 200, body: 'quotefolio quotefolio.projects.example.test' },
  ]);
  assert.deepEqual(await get(first, one, null, '/__logs'), { status: 200, body: 'recipes only' });
  assert.equal((await get(first, one, first.project, '/__logs')).status, 409);
  assert.equal((await get(second, two, null, '/__logs')).status, 409);
  assert.equal((await get(first, one, second.project)).status, 503);
  remove();
  assert.equal((await get(first, one)).status, 503);
  assert.equal((await get(second, two)).status, 200);
});

test('the two proxy hops allow browser-only caching for explicitly public raster images', async t => {
  const backend = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/app/account.jpg' ? 'application/json' : 'image/jpeg');
    res.setHeader('cache-control', 'public, max-age=86400');
    if (req.url === '/app/session.jpg') res.setHeader('set-cookie', 'example=value; Path=/; Secure; HttpOnly');
    if (req.url === '/app/custom.jpg') res.setHeader('vary', 'Accept-Encoding, Cookie');
    res.end('fixture');
  }).listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => backend.close());
  const origin = createSharedOrigin();
  const operator = 'launcher.example.test';
  const visitor = 'recipes.projects.example.test';
  const activation = '11111111-1111-4111-8111-111111111111';
  const identity = activationIdentity(releaseIdentity(first.project, first.archiveSha256), activation);
  origin.register(first, operator, (backend.address() as { port: number }).port, activation);
  origin.server.listen(0, '127.0.0.1');
  await once(origin.server, 'listening');
  t.after(() => origin.server.close());
  const port = (origin.server.address() as { port: number }).port;
  const { forward } = await import('../infra/runtime/routing.ts');
  const fetchImage = (path: string, options: { method?: string; headers?: Record<string, string>; admin?: boolean; query?: string } = {}) =>
    forward({ requestContext: { domainName: options.admin ? operator : visitor, http: { method: options.method ?? 'GET' } },
      rawPath: '/app/' + path, rawQueryString: options.query, headers: options.headers }, '127.0.0.1', port, undefined,
    { identity, cookies: [], ...(!options.admin && { originHost: operator, appHost: visitor }) });
  assert.equal((await fetchImage('cover.jpg')).headers['cache-control'], 'private, max-age=3600');
  for (const [path, options] of [
    ['account.jpg', {}], ['session.jpg', {}], ['custom.jpg', {}], ['page', {}],
    ['cover.jpg', { admin: true }], ['cover.jpg', { query: 'x=1' }], ['cover.jpg', { method: 'POST' }],
    ['cover.jpg', { headers: { authorization: 'fixture' } }], ['cover.jpg', { headers: { range: 'bytes=0-4' } }],
  ] as const) {
    assert.equal((await fetchImage(path, options)).headers['cache-control'], 'no-store', path + JSON.stringify(options));
  }
});


test('maintenance fences a concurrent reservation and cancels queued restarts across cleanup', async () => {
  const f = fixture();
  const activate = f.activate(first);
  await setMaintenance(f.store, true);
  assert.equal(await activate, 'maintenance');
  assert.equal(f.counts().starts, 0);
  await setMaintenance(f.store, false);
  assert.equal(await f.activate(first), 'accepted');
  assert.equal(await f.activate(second), 'accepted');
  await f.ready(second);
  assert.equal(await f.activate(first, true), 'accepted');
  assert.ok(f.host().apps[first.project].restart);
  await setMaintenance(f.store, true);
  assert.equal(f.host().apps[first.project].restart, undefined);
  assert.equal(await f.activate(second, true), 'maintenance');
  assert.equal(f.host().apps[second.project].phase, 'active');
  await f.shutdown(second.project);
  await f.clean(first.project);
  await f.clean(second.project);
  f.clockAdvance(minute);
  await f.sweep();
  f.state('stopped');
  f.clockAdvance(minute);
  await f.sweep();
  assert.equal(f.host().phase, 'idle');
  assert.equal(f.host().maintenance, true);
  assert.equal(await f.activate(first), 'maintenance');
  await setMaintenance(f.store, false);
  assert.equal(await f.activate(first), 'accepted');
});
