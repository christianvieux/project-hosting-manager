import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('a scheduled probe records readiness and the proxy serves the real fixture', async t => {
  const ip = '127.0.0.2';
  const host = 'phm-demo.christianvieuxdev.com';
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
    export class GetItemCommand {}
    export class PutItemCommand { constructor(input) { this.input = input; } }
    export class DynamoDBClient {
      async send(command) {
        if (command instanceof GetItemCommand) return { Item: { lease: { S: JSON.stringify(lease) } } };
        writes.push(command.input);
        Object.assign(lease, JSON.parse(command.input.Item.lease.S));
      }
    }
  `);
  const ec2 = 'data:text/javascript,' + encodeURIComponent(`
    export class EC2Client {}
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
        if (specifier === './lease.mjs' || specifier === './routing.mjs') {
          return nextResolve(specifier.replace(/\.mjs$/, '.ts'), context);
        }
      }
      return nextResolve(specifier, context);
    },
  });
  const previous = {
    PRIVATE_IP: process.env.PRIVATE_IP, PROJECT_HOST: process.env.PROJECT_HOST,
    PROXY_FUNCTION: process.env.PROXY_FUNCTION,
  };
  let proxy;
  let sweep;
  try {
    process.env.PRIVATE_IP = ip;
    process.env.PROJECT_HOST = host;
    process.env.PROXY_FUNCTION = 'test-proxy';
    ({ proxy, sweep } = await import(handlerUrl));
  } finally {
    hooks.deregister();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const { writes, lease } = await import(dynamodb);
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
});
