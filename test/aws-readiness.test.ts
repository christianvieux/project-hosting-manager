import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createReleaseOrigin } from '../infra/host/release-origin.ts';
import { managedOriginPort } from '../infra/runtime/releases.ts';

test('scheduled readiness and proxy requests follow the active release', async t => {
  const ip = '127.0.0.2';
  const host = 'demo.example.com';
  const fixture = spawn(process.execPath, [fileURLToPath(new URL('../infra/host/fixture.mjs', import.meta.url))], {
    env: { ...process.env, PHM_PRIVATE_IP: ip },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const exited = once(fixture, 'exit');
  t.after(async () => {
    fixture.kill();
    await exited;
  });

  let status: number | undefined;
  for (let attempt = 0; attempt < 30 && status === undefined && fixture.exitCode === null; attempt++) {
    try {
      const response = await fetch(`http://${ip}:8080/__ready`, { signal: AbortSignal.timeout(250) });
      status = response.status;
      await response.text();
    } catch {
      await setTimeout(50);
    }
  }
  assert.equal(status, 200);

  const dynamodb = 'data:text/javascript,' + encodeURIComponent(`
    export const writes = [];
    export const lease = { phase: 'active', startedAt: Date.now(), version: 'initial' };
    let catalog;
    export function setCatalog(value) { catalog = value; }
    export function setLease(value) {
      for (const key of Object.keys(lease)) delete lease[key];
      Object.assign(lease, value);
    }
    export class GetItemCommand { constructor(input) { this.input = input; } }
    export class PutItemCommand { constructor(input) { this.input = input; } }
    export class DynamoDBClient {
      async send(command) {
        if (command instanceof GetItemCommand) return command.input.Key.pk.S === 'catalog'
          ? catalog && { Item: { catalog: { S: JSON.stringify(catalog) } } } || {}
          : { Item: { lease: { S: JSON.stringify(lease) } } };
        writes.push(command.input);
        setLease(JSON.parse(command.input.Item.lease.S));
      }
    }
  `);
  const ec2 = 'data:text/javascript,' + encodeURIComponent(`
    export const starts = [];
    export class EC2Client {
      async send(command) {
        if (command instanceof DescribeInstancesCommand) {
          return { Reservations: [{ Instances: [{ State: { Name: 'stopped' } }] }] };
        }
        starts.push(command);
      }
    }
    export class DescribeInstancesCommand {}
    export class StartInstancesCommand {}
    export class StopInstancesCommand {}
  `);
  const lambda = 'data:text/javascript,' + encodeURIComponent(`
    export const invocations = [];
    export class LambdaClient { async send(command) { invocations.push(command.input); } }
    export class InvokeCommand { constructor(input) { this.input = input; } }
  `);
  const handlerUrl = new URL('../infra/runtime/handler.mjs', import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === handlerUrl) {
        if (specifier === '@aws-sdk/client-dynamodb') return { url: dynamodb, shortCircuit: true };
        if (specifier === '@aws-sdk/client-ec2') return { url: ec2, shortCircuit: true };
        if (specifier === '@aws-sdk/client-lambda') return { url: lambda, shortCircuit: true };
        if (specifier === './visitor-settings.mjs') return nextResolve('../../src/visitor-settings.ts', context);
        if (['./lease.mjs', './routing.mjs', './releases.mjs', './public.mjs', './shared-host.mjs'].includes(specifier)) {
          return nextResolve(specifier.replace(/\.mjs$/, '.ts'), context);
        }
      }
      return nextResolve(specifier, context);
    },
  });
  const previous = {
    PRIVATE_IP: process.env.PRIVATE_IP, PROJECT_HOST: process.env.PROJECT_HOST,
    PROXY_FUNCTION: process.env.PROXY_FUNCTION,
    PHM_MANAGED_CATALOG: process.env.PHM_MANAGED_CATALOG, ACTIVATE_HASH: process.env.ACTIVATE_HASH,
    PHM_PROJECT_ALIASES: process.env.PHM_PROJECT_ALIASES,
    PHM_PROJECT_DOMAIN: process.env.PHM_PROJECT_DOMAIN, PHM_PORTFOLIO_ORIGIN: process.env.PHM_PORTFOLIO_ORIGIN,
  };
  const release = { project: 'test-managed', archiveSha256: 'a'.repeat(64), contractSha256: 'b'.repeat(64),
    idleTimeoutMinutes: 5, maxRuntimeMinutes: 10, cookies: ['managed.sid'] };
  const testToken = 'b'.repeat(64);
  let proxy;
  let sweep;
  let control;
  try {
    process.env.PRIVATE_IP = ip;
    process.env.PROJECT_HOST = host;
    process.env.PROXY_FUNCTION = 'test-proxy';
    process.env.ACTIVATE_HASH = createHash('sha256').update(testToken).digest('hex');
    process.env.PHM_MANAGED_CATALOG = '1';
    process.env.PHM_PROJECT_DOMAIN = 'projects.example.test';
    process.env.PHM_PROJECT_ALIASES = JSON.stringify({ notes: { project: release.project, preferred: true,
      paths: { '/': '/app/home', '/home': '/app/home' } } });
    process.env.PHM_PORTFOLIO_ORIGIN = 'https://www.example.test';
    ({ control, proxy, sweep } = await import(handlerUrl));
  } finally {
    hooks.deregister();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const { writes, lease, setLease, setCatalog } = await import(dynamodb);
  const request = {
    requestContext: { domainName: host, http: { method: 'GET' } },
    rawPath: '/app',
  };
  assert.equal((await proxy({ ...request, readinessVersion: lease.version })).statusCode, 503);
  await proxy({ readinessVersion: 'stale' });
  assert.equal(writes.length, 0);
  const { invocations } = await import(lambda);
  await sweep();
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].FunctionName, 'test-proxy');
  assert.equal(invocations[0].InvocationType, 'Event');
  await proxy(JSON.parse(invocations[0].Payload));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].ExpressionAttributeValues[':v'].S, 'initial');
  assert.ok(lease.lastActivity >= lease.startedAt);
  const response = await proxy({ ...request, rawPath: '/__phm/status' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { state: 'ready' });
  const page = await proxy(request);
  assert.equal(page.statusCode, 200);
  assert.equal(Buffer.from(page.body, 'base64').toString(), 'PHM routing fixture');
  const post = await proxy({
    ...request,
    requestContext: { domainName: host, http: { method: 'POST' } },
    rawPath: '/app/check',
    headers: { authorization: 'fixture-only' },
    cookies: ['phm_fixture=ok'],
    body: 'fixture',
  });
  assert.equal(post.statusCode, 200);
  assert.equal(post.cookies.length, 2);
  assert.deepEqual(JSON.parse(Buffer.from(post.body, 'base64').toString()), {
    bytes: 7, method: 'POST', authorization: true, cookie: true,
  });
  fixture.kill();
  await exited;
  const failed = await proxy({ ...request, rawPath: '/__phm/status' });
  assert.deepEqual(JSON.parse(failed.body), { state: 'unavailable' });
  assert.equal(writes.length, 1);

  setLease({ phase: 'idle', version: 'idle', day: 0, starts: 0 });
  const { project, ...binding } = release;
  setCatalog({ [project]: binding });
  const launcher = await control({ ...request, rawPath: '/' });
  assert.match(launcher.body, /<option value="test-managed">Test Managed<\/option>/);
  assert.doesNotMatch(launcher.body, /<option value="unpublished">/);
  const start = (project: string, token: string) => control({
    requestContext: { domainName: host, http: { method: 'POST' } },
    rawPath: '/__phm/start',
    headers: { 'x-phm-project': project, 'x-phm-activation': token, origin: `https://${host}` },
  });
  assert.equal((await start(release.project, 'invalid')).statusCode, 403);
  assert.equal((await start('unpublished', testToken)).statusCode, 404);
  assert.equal(writes.length, 1);
  assert.equal((await start(release.project, testToken)).statusCode, 202);
  assert.deepEqual(lease.release, release);
  assert.equal(lease.starts, 1);
  assert.equal((await start('company-website', testToken)).statusCode, 409);
  assert.equal((await import(ec2)).starts.length, 1);
  setCatalog(undefined);
  assert.doesNotMatch((await control({ ...request, rawPath: '/' })).body, /test-managed/);

  let hits = 0;
  let lastPath: string | undefined;
  const backend = createServer((req, res) => {
    hits++;
    lastPath = req.url;
    if (req.url === '/app/missing') res.statusCode = 404;
    if (req.url?.startsWith('/app/assets/')) {
      const script = req.url.endsWith('.js');
      res.setHeader('content-type', script ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8');
      res.setHeader('cache-control', 'public, max-age=900');
      if (req.url.includes('sensitive')) res.setHeader('set-cookie', '__Host-demo.sid=fixture; Path=/; HttpOnly; Secure; SameSite=Lax');
      if (req.url.includes('spoofed')) {
        res.setHeader('x-phm-static-max-age', '900');
        res.setHeader('cache-control', 'private, max-age=3600');
      }
      if (req.url.includes('missing')) res.statusCode = 404;
      res.end(script ? 'let fixture = true;' : 'body { color: black; }');
      return;
    }
    if (req.url === '/app/slow') setLease({ ...lease, phase: 'stopping', version: 'stopping' });
    res.setHeader('set-cookie', [
      'managed.sid=fixture; Path=/app; HttpOnly; Secure; SameSite=Lax',
      'managed.sid=wrong-scope; Path=/; HttpOnly; Secure; SameSite=Lax',
      'other.sid=fixture; Path=/app; HttpOnly; Secure; SameSite=Lax',
      '__Host-demo.sid=fixture; Path=/; HttpOnly; Secure; SameSite=Lax',
      '__Host-demo.sid=bad; Domain=projects.example.test; Path=/; HttpOnly; Secure; SameSite=Lax',
    ]);
    res.setHeader('service-worker-allowed', '/');
    res.end(JSON.stringify({
      cookie: req.headers.cookie, authorization: req.headers.authorization, release: req.headers['x-phm-release'],
    }));
  }).listen(0, '127.0.0.1');
  t.after(() => { backend.close(); });
  await once(backend, 'listening');
  const backendPort = (backend.address() as { port: number }).port;
  const wrongOrigin = createReleaseOrigin(release, host, backendPort, '11111111-1111-4111-8111-111111111111').listen(managedOriginPort, ip);
  await once(wrongOrigin, 'listening');
  try {
    const wrong = await proxy({ ...request, rawPath: '/__phm/status' });
    assert.deepEqual(JSON.parse(wrong.body), { state: 'starting' });
    assert.equal(hits, 0);
  } finally {
    wrongOrigin.close();
    await once(wrongOrigin, 'close');
  }
  const origin = createReleaseOrigin(release, host, backendPort, lease.activation).listen(managedOriginPort, ip);
  t.after(() => { origin.close(); });
  await once(origin, 'listening');
  await proxy({ readinessVersion: lease.version });
  assert.ok(lease.lastActivity);
  const selectedStatus = await proxy({ ...request, rawPath: '/__phm/status' });
  assert.deepEqual(JSON.parse(selectedStatus.body), { state: 'ready', project: 'Test Managed' });
  const managed = await proxy({
    ...request, cookies: ['managed.sid=fixture', 'other.sid=excluded'],
    headers: { authorization: 'fixture-only', 'X-PHM-Release': 'wrong-origin', 'x-phm-project': 'company-website' },
  });
  assert.equal(managed.statusCode, 200);
  assert.deepEqual(JSON.parse(Buffer.from(managed.body, 'base64').toString()), { cookie: 'managed.sid=fixture' });
  assert.deepEqual(managed.cookies, ['managed.sid=fixture; Path=/app; HttpOnly; Secure; SameSite=Lax']);
  assert.equal(managed.headers['x-phm-release'], undefined);
  assert.equal(managed.headers['service-worker-allowed'], undefined);
  assert.equal(managed.headers['content-security-policy'], "worker-src 'none'");
  assert.equal((await proxy({ ...request, rawPath: '/app/slow' })).statusCode, 503);

  const visitors = (path: string, method = 'GET', project = release.project) => ({
    requestContext: { domainName: project + '.projects.example.test', http: { method } },
    rawPath: path,
  });
  const launch = (project = release.project, origin = 'https://' + project + '.projects.example.test') => control({
    ...visitors('/__phm/launch', 'POST', project),
    headers: { origin, 'sec-fetch-site': 'same-origin', 'x-phm-launch': '1', 'x-phm-project': 'ignored' },
  });
  const publicBinding = { ...binding, cookies: ['__Host-demo.sid'], public: true };
  setLease({ phase: 'idle', version: 'idle', day: 0, starts: 0 });
  setCatalog({ [project]: binding });
  assert.equal((await launch()).statusCode, 404);
  assert.equal((await control(visitors('/favicon.ico'))).statusCode, 404);
  const staticPaths = ['style.css', 'script.js', 'sensitive.css', 'spoofed.css', 'missing.css'].map(name => '/app/assets/' + name);
  setCatalog({ [project]: { ...publicBinding, browserCache: { maxAgeSeconds: 120, paths: staticPaths } },
    other: { ...publicBinding, cookies: [] } });
  const count = writes.length;
  const favicon = await control(visitors('/favicon.ico'));
  assert.equal(favicon.statusCode, 200);
  assert.match(favicon.headers['content-type'], /^image\/svg\+xml/);
  assert.equal((await control(visitors('/'))).statusCode, 200);
  assert.deepEqual(JSON.parse((await control(visitors('/__phm/project'))).body), { project, state: 'sleeping' });
  const portfolio = await control({ ...request, rawPath: '/__phm/projects/' + project, headers: { origin: 'https://www.example.test' } });
  assert.equal(portfolio.headers['access-control-allow-origin'], 'https://www.example.test');
  assert.equal(portfolio.headers['access-control-allow-credentials'], undefined);
  const batch = (rawQueryString: string) => control({
    ...request, rawPath: '/__phm/projects', rawQueryString, headers: { origin: 'https://www.example.test' },
  });
  const snapshot = await batch('ids=' + project + ',missing');
  assert.equal(snapshot.headers['access-control-allow-origin'], 'https://www.example.test');
  assert.equal(snapshot.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(snapshot.body).projects, [
    { project, state: 'sleeping', url: 'https://notes.projects.example.test/' }, { project: 'missing', state: 'not_published' },
  ]);
  for (const query of ['', 'ids=../home', 'ids=a,a', 'ids=' + Array.from({ length: 21 }, (_, i) => 'p' + i).join(',')]) {
    assert.equal((await batch(query)).statusCode, 400);
  }
  const query = 'tag=one&tag=two&next=%2Fdetail%3Fa%3D1&search=%24%26';
  const destination = '/app/home?' + query;
  const navigate = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  const deepPath = '/app/notes/nested/item/';
  const deepDestination = deepPath + '?' + query + '&return=app-value';
  const deep = { ...visitors(deepPath), rawQueryString: deepDestination.split('?')[1], headers: navigate };
  const aliasDeep = { ...deep, requestContext: visitors(deepPath, 'GET', 'notes').requestContext };
  const aliasHome = { ...visitors('/home', 'GET', 'notes'), rawQueryString: query };
  const aliasLocation = (await control(aliasHome)).headers.location;
  const canonical = 'https://' + project + '.projects.example.test/';
  assert.equal((await control(visitors('/', 'GET', 'notes'))).headers.location, canonical + '?return=%2Fapp%2Fhome');
  assert.equal(aliasLocation, canonical + '?return=' + encodeURIComponent(destination));
  assert.equal((await control({ ...visitors('/', 'GET', 'notes'), rawQueryString: query })).headers.location,
    aliasLocation);
  const canonicalHome = { ...visitors('/'), rawQueryString: new URL(aliasLocation).search.slice(1) };
  assert.ok((await control(canonicalHome)).body.includes(JSON.stringify(destination)));
  const aliasResponse = await proxy(aliasDeep);
  assert.equal(aliasResponse.statusCode, 302);
  assert.equal(aliasResponse.headers.location, new URL(deepDestination, canonical).href);
  assert.equal((await proxy({ ...aliasDeep, requestContext: visitors(deepPath, 'POST', 'notes').requestContext })).statusCode, 404);
  const deepRedirect = await proxy(deep);
  assert.equal(deepRedirect.headers.location, '/?return=' + encodeURIComponent(deepDestination));
  const deepLauncher = { ...visitors('/'), rawQueryString: new URL(deepRedirect.headers.location, canonical).search.slice(1) };
  const initialState = async () => JSON.parse((await control(deepLauncher)).body.match(/id="initial"[^>]*>([^<]+)</)![1]);
  assert.deepEqual(await initialState(), { project, state: 'sleeping', destination: deepDestination });
  for (const host of [project, 'notes']) {
    for (const path of ['/app/%2e%2e/secret', '/app/../secret', '/app//item', '/app\\item']) {
      assert.equal((await proxy({ ...visitors(path, 'GET', host), headers: navigate })).statusCode, 404);
    }
  }
  for (const event of [
    visitors(deepPath), visitors(deepPath, 'HEAD'),
    { ...visitors('/app/api/items'), headers: { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } },
    { ...visitors(staticPaths[0]), headers: { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'style' } },
  ]) {
    const response: { statusCode: number; headers: Record<string, string | undefined> } = await proxy(event);
    assert.equal(response.statusCode, 503);
    assert.equal(response.headers.location, undefined);
  }
  assert.equal((await proxy(visitors(staticPaths[0], 'GET', 'notes'))).headers.location,
    new URL(staticPaths[0], canonical).href);
  assert.equal((await control(visitors('/home', 'GET', 'other'))).statusCode, 404);
  assert.equal((await control(visitors('/__phm/stop', 'POST', 'notes'))).statusCode, 404);
  assert.equal(JSON.parse(portfolio.body).url, 'https://notes.projects.example.test/');
  assert.match((await control({ ...request, rawPath: '/' })).body, /data-visitor-url="https:\/\/notes\.projects\.example\.test\/"/);
  const hostile = await control({ ...request, rawPath: '/__phm/projects/' + project, headers: { origin: 'https://other.example.test' } });
  assert.equal(hostile.headers['access-control-allow-origin'], undefined);
  assert.equal((await launch('unknown')).statusCode, 404);
  assert.equal((await launch(project, 'https://other.projects.example.test')).statusCode, 403);
  assert.equal((await control(visitors('/__phm/launch', 'POST'))).statusCode, 403);
  assert.equal((await control(visitors('/__phm/stop', 'POST'))).statusCode, 404);
  assert.equal((await control(visitors('/__phm/start', 'POST'))).statusCode, 404);
  assert.equal((await proxy(visitors('/__phm/status'))).statusCode, 404);
  assert.equal(writes.length, count);
  const maintenance = (mode: string, token = testToken) => control({
    requestContext: { domainName: host, http: { method: 'POST' } }, rawPath: '/__phm/maintenance',
    headers: { origin: 'https://' + host, 'x-phm-activation': token, 'x-phm-maintenance': mode },
  });
  assert.equal((await maintenance('pause', 'wrong')).statusCode, 403);
  assert.equal((await maintenance('pause')).statusCode, 200);
  assert.equal(JSON.parse((await launch()).body).state, 'maintenance');
  assert.equal(JSON.parse((await start(project, testToken)).body).state, 'maintenance');
  assert.equal(JSON.parse((await control(visitors('/__phm/project'))).body).state, 'maintenance');
  assert.equal((await maintenance('resume')).statusCode, 200);

  origin.close();
  await once(origin, 'close');
  assert.equal((await launch('notes')).statusCode, 404);
  assert.equal((await launch()).statusCode, 202);
  assert.equal(lease.release.project, project);
  assert.equal((await launch()).statusCode, 409);
  assert.equal(JSON.parse((await control(visitors('/__phm/project'))).body).state, 'starting');
  assert.equal(JSON.parse((await control(visitors('/__phm/project', 'GET', 'other'))).body).state, 'busy');
  assert.equal((await proxy(deep)).headers.location, deepRedirect.headers.location);
  assert.equal((await initialState()).state, 'starting');
  assert.equal((await initialState()).destination, deepDestination);
  const publicOrigin = createReleaseOrigin(release, host, backendPort, lease.activation).listen(managedOriginPort, ip);
  t.after(() => { publicOrigin.close(); });
  await once(publicOrigin, 'listening');
  await proxy({ readinessVersion: lease.version });
  assert.equal(JSON.parse((await control(visitors('/__phm/project'))).body).state, 'online');
  assert.equal((await control(visitors('/'))).headers.location, '/app');
  const beforeReads = writes.length;
  assert.equal((await control(canonicalHome)).headers.location, destination);
  assert.equal((await control(deepLauncher)).headers.location, deepDestination);
  assert.equal(JSON.parse((await batch('ids=' + project)).body).projects[0].state, 'online');
  assert.equal(writes.length, beforeReads);
  assert.equal((await proxy(visitors('/app/home'))).statusCode, 200);
  assert.equal((await proxy(deep)).statusCode, 200);
  assert.equal(lastPath, deepDestination);
  assert.equal((await proxy({ ...visitors('/app/missing'), headers: navigate })).statusCode, 404);
  const publicPage = await proxy({
    ...visitors('/app'), cookies: ['__Host-demo.sid=allowed', 'other.sid=ignored'],
    headers: { authorization: 'hidden', 'x-phm-activation': testToken },
  });
  assert.equal(publicPage.statusCode, 200);
  assert.equal(publicPage.headers['x-phm-release'], undefined);
  assert.deepEqual(publicPage.cookies, ['__Host-demo.sid=fixture; Path=/; HttpOnly; Secure; SameSite=Lax']);
  assert.deepEqual(JSON.parse(Buffer.from(publicPage.body, 'base64').toString()), { cookie: '__Host-demo.sid=allowed' });
  assert.equal((await proxy(visitors('/app', 'POST'))).statusCode, 403);
  assert.equal((await proxy({ ...visitors('/app/detail', 'GET', 'other'), headers: navigate })).headers.location,
    '/?return=%2Fapp%2Fdetail');
  assert.equal((await proxy({ ...visitors('/app/home', 'GET', 'other'), rawQueryString: query, headers: navigate })).headers.location,
    '/?return=' + encodeURIComponent(destination));
  assert.equal((await proxy(visitors('/app/assets/style.css', 'GET', 'other'))).statusCode, 503);
  assert.equal((await control({ ...visitors('/'), rawQueryString: 'return=%2Fapp%2Fdetail' })).headers.location, '/app/detail');
  for (const unsafe of ['//external.test/app', 'https://external.test/app', '/app/../../secret', '/app/%2Fsecret',
    '/app\\external.test', '/app?x=1#fragment', '/app?\r\nLocation:https://external.test', '/app/' + 'a'.repeat(512)]) {
    assert.equal((await control({ ...visitors('/'), rawQueryString: 'return=' + encodeURIComponent(unsafe) })).headers.location, '/app');
  }
  for (const path of staticPaths.slice(0, 2)) {
    const asset: { statusCode: number; headers: Record<string, string | undefined> } = await proxy(visitors(path));
    assert.equal(asset.statusCode, 200);
    assert.equal(asset.headers['cache-control'], 'private, max-age=120');
    assert.equal(asset.headers['x-phm-static-max-age'], undefined);
  }
  for (const event of [
    ...staticPaths.slice(2).map(path => visitors(path)),
    visitors('/app/assets/unapproved.css'),
    { ...visitors(staticPaths[0]), headers: { authorization: 'secret' } },
    { ...visitors(staticPaths[0]), cookies: ['unknown=private'] },
    { ...visitors(staticPaths[0]), rawQueryString: 'personal=1' },
    { ...request, rawPath: staticPaths[0] },
  ]) assert.equal((await proxy(event)).headers['cache-control'], 'no-store');
  setLease({ ...lease, phase: 'stopping' });
  assert.equal((await proxy(deep)).headers.location, deepRedirect.headers.location);
  assert.equal((await initialState()).state, 'stopping');
  setCatalog({});
  assert.equal((await proxy(visitors('/app'))).statusCode, 404);
  setCatalog({ [project]: publicBinding });
  setLease({ phase: 'idle', version: 'idle', day: Math.floor(Date.now() / 86400000), starts: 2,
    failure: { project, contractSha256: binding.contractSha256 } });
  assert.equal(JSON.parse((await control(visitors('/__phm/project'))).body).reason, 'startup_failed');
  assert.equal((await launch()).statusCode, 202);
  assert.equal(lease.starts, 3);
});
