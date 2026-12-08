import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { createVisitor, projectFromHost, projectStatus } from '../infra/runtime/public.ts';
import { loadReleaseCatalog } from '../infra/runtime/releases.ts';
import { createController, isLive, managedStartupUpdate, type Lease } from '../infra/runtime/lease.ts';

test('only one label and explicitly enabled, host-bound cookies qualify for public routing', () => {
  assert.equal(projectFromHost('test.projects.example.com', 'projects.example.com'), 'test');
  for (const host of ['projects.example.com', 'a.b.projects.example.com', 'test.projects.example.com.bad.test',
    '*.projects.example.com', 'phm-demo.example.com']) {
    assert.equal(projectFromHost(host, 'projects.example.com'), undefined);
  }
  const entry = { archiveSha256: 'a'.repeat(64), contractSha256: 'b'.repeat(64), cookies: ['demo.sid'],
    maxRuntimeMinutes: 60, idleTimeoutMinutes: 20 };
  assert.equal(loadReleaseCatalog(JSON.stringify({ demo: entry }), true).get('demo')?.public, undefined);
  assert.throws(() => loadReleaseCatalog(JSON.stringify({ demo: { ...entry, public: true } }), true));
  assert.equal(loadReleaseCatalog(JSON.stringify({ demo: { ...entry, cookies: ['__Host-demo'], public: true } }),
    true).get('demo')?.public, true);
});

test('the startup failure survives release of the host and unrelated bookings', async () => {
  let now = 0;
  let lease: Lease | undefined;
  const controller = createController({
    read: async () => lease,
    replace: async (_, next) => { lease = next; return true; },
  }, { state: async () => 'stopped', start: async () => {}, stop: async () => {} }, () => now);
  const release = { project: 'demo', contractSha256: 'b'.repeat(64), archiveSha256: 'a'.repeat(64) };
  assert.equal(await controller.activate(release), 'accepted');
  now = 5 * 60_000;
  await controller.sweep();
  now += 60_000;
  await controller.sweep();
  assert.equal(lease?.phase, 'idle');
  assert.deepEqual(lease?.failure, { project: 'demo', contractSha256: release.contractSha256, timeout: true });
  assert.equal(await controller.activate(), 'accepted');
  assert.equal(lease?.failure?.project, 'demo');
});

test('passive visitor requests cannot reserve a lease and a ready release opens directly', async () => {
  const host = 'recipe-app.projects.example.test';
  const project = 'recipe-app';
  const entry = loadReleaseCatalog(JSON.stringify({ [project]: {
    public: true, archiveSha256: 'a'.repeat(64), contractSha256: 'b'.repeat(64),
    displayName: 'Recipes & Ideas', cookies: [], maxRuntimeMinutes: 60, idleTimeoutMinutes: 20,
  } }), true).get(project)!;
  let now = 2000;
  let lease: Lease | undefined;
  let starts = 0;
  const controller = createController({
    read: async () => lease,
    replace: async (previous, next) => {
      if (previous?.version !== lease?.version) return false;
      lease = next;
      return true;
    },
  }, { state: async () => 'stopped', start: async () => { starts++; }, stop: async () => {} }, () => now);
  const page = readFileSync(new URL('../infra/runtime/visitor.html', import.meta.url), 'utf8');
  const visit = createVisitor(page, async () => projectStatus(project, entry, lease, isLive(lease, now), now),
    async () => entry, controller.activate, () => assert.fail('Unexpected visitor error'));
  const headers = { origin: 'https://' + host, 'sec-fetch-site': 'same-origin', 'x-phm-launch': '1' };
  const request = (method: string, rawPath: string, extra: Record<string, string> = {}) =>
    visit({ requestContext: { domainName: host, http: { method } }, rawPath, headers: extra }, project);
  const prefetch = await request('GET', '/', { 'sec-purpose': 'prefetch' });
  assert.equal(prefetch.statusCode, 200);
  assert.match(prefetch.body, /<h1 id="project-name">Recipes &amp; Ideas<\/h1>/);
  assert.match(prefetch.body, /"state":"sleeping"/);
  assert.match(prefetch.body, /href="data:image\/svg/);
  const favicon = await request('GET', '/favicon.ico');
  assert.equal(favicon.statusCode, 200);
  assert.match('content-type' in favicon.headers ? favicon.headers['content-type'] : '', /image\/svg/);
  assert.equal((await request('GET', '/missing-resource')).statusCode, 404);
  assert.equal((await request('POST', '/favicon.ico', headers)).statusCode, 404);
  for (const [method, path] of [['GET', '/'], ['HEAD', '/'], ['GET', '/__phm/project'], ['HEAD', '/__phm/project'],
    ['GET', '/__phm/launch'], ['HEAD', '/__phm/launch']]) {
    await request(method, path, headers);
  }
  assert.equal((await request('POST', '/__phm/launch', { ...headers, origin: 'http://' + host })).statusCode, 403);
  assert.equal((await request('POST', '/__phm/launch', { ...headers, 'sec-fetch-site': 'same-site' })).statusCode, 403);
  assert.equal((await request('POST', '/__phm/launch')).statusCode, 403);
  assert.equal(starts, 0);
  const accepted = await Promise.all(Array.from({ length: 4 }, () => request('POST', '/__phm/launch', headers)));
  assert.deepEqual(accepted.map(result => result.statusCode).sort(), [202, 409, 409, 409]);
  assert.equal(starts, 1);
  now += 3000;
  const reserved = lease!;
  lease = managedStartupUpdate(reserved, reserved, now, 'configuration');
  const status = JSON.parse((await request('GET', '/__phm/project')).body);
  assert.deepEqual(status, { project, state: 'starting', stage: 'configuration', startedAt: 2000, asOf: 5000 });
  assert.match((await request('GET', '/')).body, /"stage":"configuration"/);
  assert.equal(lease!.lastActivity, undefined);
  lease = managedStartupUpdate(lease, reserved, now, 'ready');
  assert.equal(lease!.lastActivity, 5000);
  now += 6000;
  assert.deepEqual(JSON.parse((await request('GET', '/__phm/project')).body),
    { project, state: 'online', startedAt: 2000, asOf: 11000, readyAt: 5000 });
  const response = await request('GET', '/');
  assert.equal(response.statusCode, 302);
  assert.ok('location' in response.headers);
  assert.equal(response.headers.location, '/app');
  assert.equal(lease!.lastActivity, 5000);
});

test('visitor reports the current stage and holds retry until the failed lease is released', () => {
  const entry = loadReleaseCatalog(JSON.stringify({ demo: {
    public: true, archiveSha256: 'a'.repeat(64), contractSha256: 'b'.repeat(64),
    cookies: [], maxRuntimeMinutes: 60, idleTimeoutMinutes: 20,
  } }), true).get('demo')!;
  const lease: Lease = { phase: 'active', version: 'fixture', day: 0, starts: 1, release: entry.release };
  assert.deepEqual(projectStatus('demo', entry, lease, true), { project: 'demo', state: 'starting', stage: 'compute' });
  assert.deepEqual(projectStatus('demo', entry, { ...lease, progress: 'artifact' }, true),
    { project: 'demo', state: 'starting', stage: 'artifact' });
  assert.deepEqual(projectStatus('demo', entry, { ...lease, progress: 'failed' }, false),
    { project: 'demo', state: 'unavailable', reason: 'startup_failed', releasing: true });
});

function visitorScript(initial: { state: string; stage?: string; reason?: string; destination?: string },
  reply: (url: string) => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>) {
  const html = readFileSync(new URL('../infra/runtime/visitor.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]+)<\/script>/)![1];
  const label = { textContent: '' };
  const status = { textContent: '' };
  let start!: () => Promise<void>;
  const launch = { hidden: true, disabled: false, dataset: { starting: '' }, querySelector: () => label,
    addEventListener: (_event: string, listener: typeof start) => { start = listener; } };
  const nodes: Record<string, unknown> = { '#launch': launch, '#status': status,
    '#initial': { textContent: JSON.stringify(initial) }, '#check': { addEventListener() {} }, '#progress': {}, '#elapsed': {} };
  const stages = ['compute', 'contract', 'artifact', 'image', 'configuration', 'startup', 'readiness'].map(step => ({
    dataset: { step }, querySelector: () => ({}), setAttribute() {}, removeAttribute() {},
  }));
  const storage = new Map<string, string>();
  const requests: string[] = [];
  const destinations: string[] = [];
  let now = 10_000;
  let timer: (() => Promise<void>) | undefined;
  runInNewContext(script, {
    document: { visibilityState: 'visible', querySelector: (selector: string) => nodes[selector],
      querySelectorAll: () => stages, addEventListener() {} },
    window: { addEventListener() {} }, navigator: {}, Date: { now: () => now }, AbortSignal, performance,
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: storage.set.bind(storage) },
    location: { replace: (path: string) => destinations.push(path) },
    fetch: (url: string) => { requests.push(url); return reply(url); },
    setTimeout: (callback: typeof timer) => { timer = callback; }, clearTimeout: () => { timer = undefined; }, setInterval() {},
  });
  return { launch, label, status, start, requests, destinations, async poll(after = 3500) {
    now += after;
    assert.ok(timer);
    await timer();
  } };
}

const response = (status: number, state: string, reason?: string) => ({ status, ok: status < 300,
  json: async () => ({ state, stage: 'compute', reason }) });

test('the visitor shows startup immediately, ignores duplicate requests, and opens the original destination', async () => {
  const submitted = Promise.withResolvers<ReturnType<typeof response>>();
  const destination = '/app/notes/nested?tag=one&tag=two';
  const page = visitorScript({ state: 'sleeping', destination }, url =>
    url === '/__phm/launch' ? submitted.promise : Promise.resolve(response(200, 'online')));
  assert.equal(page.launch.hidden, false);
  assert.equal(page.launch.disabled, true);
  assert.equal(page.launch.dataset.starting, 'true');
  await page.start();
  assert.deepEqual(page.requests, ['/__phm/launch']);
  submitted.resolve(response(202, 'starting'));
  await setImmediate();
  assert.equal(page.launch.disabled, true);
  assert.equal(page.launch.dataset.starting, 'true');
  await page.poll();
  assert.deepEqual(page.destinations, [destination]);
});

test('reloading during startup keeps progress and allows a retry only after a failed launch', async () => {
  const page = visitorScript({ state: 'starting', stage: 'configuration' }, async url =>
    url === '/__phm/launch' ? response(202, 'starting') : response(200, 'unavailable', 'startup_failed'));
  assert.equal(page.launch.disabled, true);
  assert.equal(page.launch.dataset.starting, 'true');
  assert.match(page.status.textContent, /Preparing application settings/);
  assert.deepEqual(page.requests, []);
  await page.poll();
  assert.equal(page.label.textContent, 'Retry startup');
  assert.equal(page.launch.disabled, false);
  assert.equal(page.launch.dataset.starting, 'false');
  await page.start();
  assert.equal(page.launch.disabled, true);
  assert.equal(page.launch.dataset.starting, 'true');
  assert.deepEqual(page.requests, ['/__phm/project', '/__phm/launch']);
});

test('a throttled launch stops the indicator and checks availability without retrying automatically', async () => {
  const page = visitorScript({ state: 'sleeping' }, async url =>
    url === '/__phm/launch' ? response(429, 'sleeping') : response(200, 'sleeping'));
  await setImmediate();
  assert.equal(page.launch.dataset.starting, 'false');
  assert.match(page.status.textContent, /temporarily limited/);
  await page.poll(18_001);
  assert.equal(page.label.textContent, 'Start demo');
  assert.equal(page.launch.disabled, false);
  assert.deepEqual(page.requests, ['/__phm/launch', '/__phm/project']);
});
