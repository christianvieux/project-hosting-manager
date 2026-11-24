import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { createController, isLive, recordReadyOrActivity, type Lease, type LeaseStore } from '../infra/runtime/lease.ts';
import { authorized, forward, type GatewayEvent } from '../infra/runtime/routing.ts';

const minute = 60_000;

test('API deployment policy scopes PUT tagging to the encoded PHM hostname', async () => {
  const policy = JSON.parse(await readFile(new URL('../infra/iam/api-deployment-policy.json', import.meta.url), 'utf8'));
  const root = 'arn:aws:apigateway:us-east-1::';
  const domain = root + '/domainnames/demo.example.com';
  assert.deepEqual(policy.Statement.map((statement: { Resource: string | string[] }) => ({ ...statement,
    Resource: typeof statement.Resource === 'string' ? statement.Resource.replace('{{LAUNCHER_HOST}}', 'demo.example.com') : statement.Resource,
  })).filter((statement: { Action: string | string[] }) =>
    [statement.Action].flat().includes('apigateway:PUT')), [{
    Sid: 'ManagePhmDomainTags',
    Effect: 'Allow',
    Action: ['apigateway:GET', 'apigateway:POST', 'apigateway:PUT', 'apigateway:DELETE'],
    Resource: root + '/tags/' + encodeURIComponent(domain),
  }]);
});

test('stage tag-on-create is scoped to the PHM API stage collection', async () => {
  const policy = JSON.parse(await readFile(new URL('../infra/iam/api-deployment-policy.json', import.meta.url), 'utf8'));
  assert.deepEqual(policy.Statement.filter((statement: { Action: string | string[] }) =>
    [statement.Action].flat().includes('apigateway:TagResource')), [{
    Sid: 'PhmStageTagOnCreate',
    Effect: 'Allow',
    Action: 'apigateway:TagResource',
    Resource: 'arn:aws:apigateway:us-east-1::/apis/{{API_ID}}/stages',
    Condition: { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } },
  }]);
});

test('network deployment policy authorizes new rules only with both PHM request tags', async () => {
  const policy = JSON.parse(await readFile(new URL('../infra/iam/network-deployment-policy.json', import.meta.url), 'utf8'));
  assert.deepEqual(policy.Statement, [
    {
      Sid: 'AuthorizeTaggedPhmRules',
      Effect: 'Allow',
      Action: ['ec2:AuthorizeSecurityGroupIngress', 'ec2:AuthorizeSecurityGroupEgress'],
      Resource: 'arn:aws:ec2:us-east-1:{{ACCOUNT_ID}}:security-group-rule/*',
      Condition: {
        StringEquals: { 'aws:RequestTag/Project': 'PHM', 'aws:RequestTag/Environment': 'prototype' },
        'ForAllValues:StringEquals': { 'aws:TagKeys': ['Project', 'Environment'] },
      },
    },
    {
      Sid: 'ReadVpcSecurityGroupsForLambda',
      Effect: 'Allow',
      Action: 'ec2:GetSecurityGroupsForVpc',
      Resource: 'arn:aws:ec2:us-east-1:{{ACCOUNT_ID}}:vpc/{{VPC_ID}}',
    },
  ]);
});

test('Lambda recovery policy allows version listing only on the three PHM functions', async () => {
  const policy = JSON.parse(await readFile(new URL('../infra/iam/lambda-read-policy.json', import.meta.url), 'utf8'));
  assert.deepEqual(policy.Statement, [{
    Sid: 'ReadPhmFunctionVersions',
    Effect: 'Allow',
    Action: 'lambda:ListVersionsByFunction',
    Resource: ['control', 'proxy', 'sweep'].map(name =>
      `arn:aws:lambda:us-east-1:{{ACCOUNT_ID}}:function:phm-prototype-${name}`),
  }]);
});

function fixture() {
  let lease: Lease | undefined;
  let state = 'stopped';
  let current = 0;
  let starts = 0;
  let stops = 0;
  const store: LeaseStore = {
    async read() { return lease; },
    async replace(previous, next) {
      if (lease?.version !== previous?.version) return false;
      lease = next;
      return true;
    },
  };
  const compute = {
    async state() { return state; },
    async start() { starts++; state = 'pending'; },
    async stop() { stops++; state = 'stopping'; },
  };
  return {
    store, compute, controller: createController(store, compute, () => current),
    time(value: number) { current = value; },
    state(value: string) { state = value; },
    counts: () => ({ starts, stops }),
  };
}

test('concurrent cloud activations acquire a single instance lease', async () => {
  const { controller, counts } = fixture();
  const results = await Promise.all([controller.activate(), controller.activate(), controller.activate()]);
  assert.deepEqual(results.sort(), ['accepted', 'busy', 'busy']);
  assert.deepEqual(counts(), { starts: 1, stops: 0 });
});

test('a managed lease uses its approved idle and runtime ceilings', () => {
  const lease: Lease = {
    phase: 'active', version: 'managed', day: 0, starts: 1, startedAt: 0, lastActivity: minute,
    release: { project: 'disposable', archiveSha256: 'a'.repeat(64), contractSha256: 'b'.repeat(64),
      cookies: [], idleTimeoutMinutes: 2, maxRuntimeMinutes: 5 },
  };
  assert.ok(isLive(lease, 3 * minute - 1));
  assert.equal(isLive(lease, 3 * minute), false);
  assert.equal(isLive({ ...lease, lastActivity: 4 * minute }, 5 * minute), false);
});

test('boot expiry keeps an ambiguous activation fenced and stops a late-running host', async () => {
  const { store, compute, state, counts } = fixture();
  let now = 0;
  const controller = createController(store, {
    ...compute, start: async () => { throw new Error('EC2 response timed out'); },
  }, () => now);
  await assert.rejects(controller.activate(), /timed out/);
  assert.equal(await controller.activate(), 'busy');
  now = 5 * minute;
  await controller.sweep();
  assert.equal((await store.read())?.phase, 'stopping');
  state('running');
  await controller.sweep();
  assert.equal(counts().stops, 1);
  state('stopped');
  assert.equal(await controller.activate(), 'busy');
  now++;
  await controller.sweep();
  assert.equal((await store.read())?.phase, 'stopping');
  now += minute;
  await controller.sweep();
  assert.equal((await store.read())?.phase, 'idle');
});

test('status marks initial readiness but only actual activity extends the idle window', async () => {
  const { controller, store } = fixture();
  await controller.activate();
  await recordReadyOrActivity(store, (await store.read())!, 2 * minute, false);
  await recordReadyOrActivity(store, (await store.read())!, 10 * minute, false);
  assert.equal((await store.read())?.lastActivity, 2 * minute);
  await recordReadyOrActivity(store, (await store.read())!, 21 * minute, true);
  assert.equal(isLive(await store.read(), 40 * minute), true);
  assert.equal(isLive(await store.read(), 41 * minute), false);
  await recordReadyOrActivity(store, (await store.read())!, 41 * minute, true);
  assert.equal((await store.read())?.lastActivity, 21 * minute);
});

test('the cloud sweep enforces maximum runtime despite ongoing activity', async () => {
  const { controller, store, state, time, counts } = fixture();
  await controller.activate();
  state('running');
  for (let at = minute; at < 60 * minute; at += 5 * minute) {
    await recordReadyOrActivity(store, (await store.read())!, at, true);
  }
  time(60 * minute);
  await controller.sweep();
  assert.equal((await store.read())?.phase, 'stopping');
  assert.equal(counts().stops, 1);
});

test('daily startup budget survives stop and is available the following UTC day', async () => {
  const { controller, state, time } = fixture();
  for (let cycle = 0; cycle < 2; cycle++) {
    time(cycle * 2 * minute);
    assert.equal(await controller.activate(), 'accepted');
    state('running');
    await controller.shutdown();
    state('stopped');
    time((cycle * 2 + 1) * minute);
    await controller.sweep();
  }
  assert.equal(await controller.activate(), 'daily limit');
  time(24 * 60 * minute);
  assert.equal(await controller.activate(), 'accepted');
});

test('a stale activity update cannot reopen a stopping lease', async () => {
  const { controller, store, state } = fixture();
  await controller.activate();
  state('running');
  const before = (await store.read())!;
  await controller.shutdown();
  assert.equal(await recordReadyOrActivity(store, before, minute, true), false);
  assert.equal((await store.read())?.phase, 'stopping');
});

test('stopping during startup fences readiness and retries a failed EC2 stop', async () => {
  const { store, compute, state, counts } = fixture();
  let now = 0;
  const controller = createController(store, {
    ...compute, stop: async () => {
      await compute.stop();
      if (counts().stops === 1) { state('running'); throw new Error('ambiguous stop'); }
    },
  }, () => now);
  await controller.activate();
  const active = (await store.read())!;
  await controller.shutdown();
  assert.equal(await recordReadyOrActivity(store, active, now, false), false);
  assert.equal(await controller.activate(), 'busy');
  state('running');
  await assert.rejects(controller.sweep(), /ambiguous stop/);
  await controller.sweep();
  assert.equal(counts().stops, 2);
  state('stopped');
  now = minute;
  await controller.sweep();
  assert.equal((await store.read())?.phase, 'idle');
  assert.equal((await store.read())?.starts, 1);
});

test('the sweep reconciles an unexpected stop after readiness and preserves accounting', async () => {
  const { store, controller, time, state } = fixture();
  await controller.activate();
  await recordReadyOrActivity(store, (await store.read())!, 1, false);
  time(minute);
  state('stopped');
  await controller.sweep();
  assert.equal((await store.read())?.phase, 'stopping');
  time(2 * minute);
  await controller.sweep();
  assert.equal((await store.read())?.phase, 'idle');
  assert.equal((await store.read())?.starts, 1);
});

const host = 'demo.example.com';
const token = 'a'.repeat(64);
const hash = createHash('sha256').update(token).digest('hex');
const event: GatewayEvent = {
  requestContext: { domainName: host, http: { method: 'POST' } },
  rawPath: '/__phm/start',
  headers: { origin: `https://${host}`, 'x-phm-activation': token },
};

test('activation requires a matching host, same-origin POST and the correct token', () => {
  assert.equal(authorized(event, host, hash), true);
  assert.equal(authorized({ ...event, requestContext: { domainName: host, http: { method: 'GET' } } }, host, hash), false);
  assert.equal(authorized({ ...event, headers: { ...event.headers, origin: 'https://example.com' } }, host, hash), false);
  assert.equal(authorized({ ...event, headers: { origin: `https://${host}` } }, host, hash), false);
  assert.equal(authorized(event, 'another.projects.example.com', hash), false);
});

test('rotation accepts the new token and rejects the old token', () => {
  const replacement = 'b'.repeat(64);
  const replacementHash = createHash('sha256').update(replacement, 'utf8').digest('hex');
  const rotated = {
    ...event,
    headers: { ...event.headers, 'x-phm-activation': replacement },
  };
  assert.equal(authorized(event, host, replacementHash), false);
  assert.equal(authorized(rotated, host, replacementHash), true);
  assert.equal(authorized(rotated, host, hash), false);
  assert.equal(authorized(rotated, host, createHash('sha256').update(Buffer.from(replacement, 'hex')).digest('hex')), false);
});

test('proxy rejects control paths, encoded traversal and oversize bodies before dialing the origin', async () => {
  assert.equal((await forward(event, 'unused.invalid', 8080)).statusCode, 404);
  assert.equal((await forward({ ...event, rawPath: '/app/../secret' }, 'unused.invalid', 8080)).statusCode, 404);
  assert.equal((await forward({ ...event, rawPath: '/app/%2e%2e/secret' }, 'unused.invalid', 8080)).statusCode, 404);
  assert.equal((await forward({ ...event, rawPath: '/app', body: 'x'.repeat(1024 * 1024 + 1) }, 'unused.invalid', 8080)).statusCode, 413);
});

type LauncherReply = { status: number; state?: string; code?: string };
const statusReply = (state: string) => ({ status: 200, state });

async function launcher(...replies: (LauncherReply | Error)[]) {
  const html = await readFile(new URL('../infra/runtime/launcher.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]+)<\/script>/)?.[1];
  assert.ok(script);
  const status = { textContent: '' };
  const input = { value: token };
  const project = { value: '' };
  const requests: string[] = [];
  const requestHeaders: Record<string, string>[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  let now = 0;
  let onVisibility!: () => void;
  let submit!: (event: { preventDefault(): void; submitter: { value: string } }) => Promise<void>;
  const document = {
    hidden: false,
    addEventListener: (_event: string, listener: () => void) => { onVisibility = listener; },
    querySelector(selector: string) {
      if (selector === '#status') return status;
      if (selector === '#token') return input;
      if (selector === '#project') return project;
      return { addEventListener: (_event: string, handler: typeof submit) => { submit = handler; } };
    },
  };
  runInNewContext(script, {
    document, AbortSignal, Date: { now: () => now },
    fetch: async (url: string, options: { headers?: Record<string, string> }) => {
      requests.push(url);
      requestHeaders.push(options.headers ?? {});
      const reply = replies.shift();
      if (!reply || reply instanceof Error) throw reply ?? new Error('Unexpected request');
      return { ...reply, ok: reply.status < 300, json: async () => ({ state: reply.state, code: reply.code }) };
    },
    clearTimeout: (id: number) => timers.delete(id),
    setTimeout: (fn: () => void) => { timers.set(++nextTimer, fn); return nextTimer; },
  });
  await setImmediate();
  return {
    status, input, project, requests, requestHeaders, timers,
    async tick(elapsed = 10000) {
      now += elapsed;
      const timer = timers.entries().next().value;
      assert.ok(timer);
      timers.delete(timer[0]);
      timer[1]();
      await setImmediate();
    },
    visible(value: boolean) { document.hidden = !value; onVisibility(); },
    start: () => submit({ preventDefault() {}, submitter: { value: 'start' } }),
    stop: () => submit({ preventDefault() {}, submitter: { value: 'stop' } }),
  };
}

test('launcher sends its selected application only when starting', async () => {
  const page = await launcher(statusReply('offline'), { status: 202, state: 'accepted' }, { status: 202, state: 'stopping' });
  page.project.value = 'recipe-app';
  await page.start();
  assert.equal(page.requestHeaders[1]['X-PHM-Project'], 'recipe-app');
  await page.stop();
  assert.equal(page.requestHeaders[2]['X-PHM-Project'], undefined);
});

test('launcher resumes polling on a reload while starting and stops at ready', async () => {
  const page = await launcher(statusReply('starting'), statusReply('starting'), statusReply('ready'));
  assert.equal(page.timers.size, 1);
  await page.tick();
  assert.match(page.status.textContent, /Waiting for the application health check/);
  assert.equal(page.timers.size, 1);
  await page.tick();
  assert.equal(page.status.textContent, 'ready');
  assert.equal(page.timers.size, 0);
  page.visible(false);
  page.visible(true);
  assert.equal(page.requests.length, 3);
});

test('launcher pauses when hidden and immediately resumes without duplicate requests', async () => {
  const page = await launcher(statusReply('starting'), statusReply('starting'), statusReply('offline'));
  page.visible(false);
  assert.equal(page.timers.size, 0);
  assert.equal(page.requests.length, 1);
  page.visible(true);
  page.visible(true);
  assert.equal(page.requests.length, 2);
  await setImmediate();
  assert.equal(page.timers.size, 1);
  await page.tick();
  assert.equal(page.status.textContent, 'offline');
  assert.equal(page.timers.size, 0);
});

test('launcher retries failed status requests and bounds polling on persistent failure', async () => {
  const page = await launcher(new Error('offline'), { status: 503, state: 'offline' }, statusReply('starting'));
  assert.match(page.status.textContent, /temporarily unavailable/);
  assert.equal(page.timers.size, 1);
  await page.tick();
  assert.equal(page.timers.size, 1);
  await page.tick();
  assert.match(page.status.textContent, /Waiting for the application health check/);
  await page.tick(360000);
  assert.equal(page.requests.length, 3);
  assert.equal(page.timers.size, 0);
});

test('launcher reports a throttled activation without retrying or starting a poll', async () => {
  const page = await launcher(statusReply('offline'), { status: 429 });
  await page.start();
  assert.deepEqual(page.requests, ['/__phm/status', '/__phm/start']);
  assert.match(page.status.textContent, /Wait before trying again/);
  assert.equal(page.input.value, '');
  assert.equal(page.timers.size, 0);
});

test('launcher distinguishes the daily startup limit from API throttling', async () => {
  const page = await launcher(statusReply('offline'), { status: 429, code: 'DAILY_START_LIMIT' });
  await page.start();
  assert.match(page.status.textContent, /after midnight UTC/);
  assert.equal(page.timers.size, 0);
});

test('launcher checks status after an ambiguous start without replaying the POST', async () => {
  const page = await launcher(statusReply('offline'), new Error('connection interrupted'), statusReply('starting'));
  await page.start();
  assert.match(page.status.textContent, /outcome unknown/);
  await page.tick();
  assert.deepEqual(page.requests, ['/__phm/status', '/__phm/start', '/__phm/status']);
  assert.match(page.status.textContent, /Waiting for the application health check/);
});
