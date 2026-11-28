import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { projectFromHost, projectStatus } from '../infra/runtime/public.ts';
import { loadReleaseCatalog } from '../infra/runtime/releases.ts';
import { createController, type Lease } from '../infra/runtime/lease.ts';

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
  assert.deepEqual(lease?.failure, { project: 'demo', contractSha256: release.contractSha256 });
  assert.equal(await controller.activate(), 'accepted');
  assert.equal(lease?.failure?.project, 'demo');
});

test('visitor refresh reads persisted state and never replays the start', async () => {
  const script = /<script>([^]*?)<\/script>/.exec(readFileSync(new URL('../infra/runtime/visitor.html', import.meta.url), 'utf8'))![1];
  const requests: string[] = [];
  let state = 'sleeping';
  let destination = '';
  const startPage = () => {
    const button = { hidden: true, disabled: false, addEventListener: (_: string, click: () => Promise<void>) => { onClick = click; } };
    const status = { textContent: '' };
    const controls = { '#launch': button, '#status': status, '#check': { addEventListener() {} }, '#progress': {} };
    let onClick: () => Promise<void>;
    let poll: () => Promise<void>;
    runInNewContext(script, {
      document: { querySelector: (selector: keyof typeof controls) => controls[selector], addEventListener() {} },
      location: { replace: (path: string) => { destination = path; } },
      setTimeout: (callback: () => Promise<void>) => { poll = callback; },
      clearTimeout() {}, AbortSignal,
      fetch: async (path: string) => {
        requests.push(path);
        if (path === '/__phm/launch') state = 'starting';
        return { ok: true, status: path === '/__phm/launch' ? 202 : 200, json: async () => ({ state, stage: 'configuration' }) };
      },
    });
    return { button, status, click: () => onClick(), poll: () => poll() };
  };
  const first = startPage();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(first.button.hidden, false);
  assert.deepEqual(requests, ['/__phm/project']);
  await Promise.all([first.click(), first.click()]);
  const refreshed = startPage();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(refreshed.button.hidden, true);
  assert.match(refreshed.status.textContent, /Preparing application configuration/);
  state = 'online';
  await refreshed.poll();
  assert.equal(destination, '/app');
  assert.equal(requests.filter(path => path === '/__phm/launch').length, 1);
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
