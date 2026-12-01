import { projectFixture } from './project-fixture.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { CommandError, type runPrivateCommand } from '../src/command.ts';
import { loadProjects, validateProjectConfig, type ProjectConfig } from '../src/config.ts';
import { createLocalRuntime } from '../src/local-runtime.ts';
import { createParameterStore } from '../src/secrets.ts';

const existing = projectFixture;
const parameter = '/phm/apps/onboarding-demo/DEMO_VALUE';
const exampleValue = 'mock-only value; & \n next line';
const app = {
  ...existing,
  id: 'onboarding-demo',
  services: [{
    ...existing.services[0],
    startup: ['node', 'server.js', '${literal}; & quoted'] as ProjectConfig['services'][number]['startup'],
    port: 8080,
    environment: { PORT: '8080' },
    health: { ...existing.services[0].health, path: '/ready', failureThreshold: 1 },
  }],
  localApplication: {
    workingDirectory: 'service',
    requiredEnvironment: ['DEMO_MODE'],
    secrets: [{ name: 'DEMO_VALUE', parameter }],
  },
} satisfies ProjectConfig;
const project = validateProjectConfig(app);

test('validates local onboarding while preserving the existing registry shape', () => {
  assert.deepEqual(project, app);
  assert.equal(existing.id, 'demo-website');
  assert.equal(existing.localApplication, undefined);
  assert.equal(existing.deployment.public, 'blocked');
});

test('loads the documented example and renders exact, separate Parameter Store grants', async (t) => {
  const root = new URL('../', import.meta.url);
  const readme = await readFile(new URL('guides/development.md', root), 'utf8');
  const example = readme.match(/Illustrative[^]*?```json\n([^]*?)\n```/)?.[1];
  assert.ok(example);
  const workspace = await mkdtemp(join(tmpdir(), 'phm-application-policy-'));
  const registry = await mkdtemp(join(tmpdir(), 'phm-external-registry-'));
  t.after(() => Promise.all([workspace, registry].map(path => rm(path, { force: true, recursive: true }))));
  await Promise.all(['src', 'infra/iam'].map((name) => mkdir(join(workspace, name), { recursive: true })));
  await Promise.all([
    cp(new URL('src/catalog.ts', root), join(workspace, 'src/catalog.ts')),
    cp(new URL('src/config.ts', root), join(workspace, 'src/config.ts')),
    cp(new URL('src/visitor-settings.ts', root), join(workspace, 'src/visitor-settings.ts')),
    cp(new URL('src/paths.ts', root), join(workspace, 'src/paths.ts')),
    cp(new URL('infra/iam/application-policy.mjs', root), join(workspace, 'infra/iam/application-policy.mjs')),
    writeFile(join(registry, 'example-app.json'), example),
    writeFile(join(workspace, 'package.json'), '{"type":"module"}'),
  ]);
  assert.equal((await loadProjects(registry))[0].id, 'example-app');
  const run = promisify(execFile);
  for (const [mode, action] of [['read', 'ssm:GetParameter'], ['write', 'ssm:PutParameter']]) {
    const { stdout } = await run(process.execPath, [
      'infra/iam/application-policy.mjs', 'example-app', '123456789012', 'us-east-1', mode,
    ], { cwd: workspace, env: { ...process.env, PHM_PROJECTS_DIR: registry } });
    assert.deepEqual(JSON.parse(stdout), {
      Version: '2012-10-17',
      Statement: [{
        Effect: 'Allow',
        Action: action,
        Resource: ['arn:aws:ssm:us-east-1:123456789012:parameter/phm/apps/example-app/APP_SIGNING_SECRET'],
      }],
    });
  }
});

test('rejects missing references, cross-app references, credential variables, and duplicates', () => {
  for (const changes of [
    { secrets: [{ name: 'DEMO_VALUE' }] },
    { secrets: [{ name: 'DEMO_VALUE', parameter: '/phm/apps/other/DEMO_VALUE' }] },
    { secrets: [{ name: 'DEMO_VALUE', parameter: `${parameter}:2` }] },
    { secrets: [{ name: 'DEMO_VALUE', parameter, value: 'unexpected' }] },
    { secrets: [...app.localApplication.secrets, ...app.localApplication.secrets] },
    { requiredEnvironment: ['DEMO_VALUE'] },
    { requiredEnvironment: ['AWS_ACCESS_KEY_ID'] },
    { requiredEnvironment: ['NODE_OPTIONS'] },
  ]) {
    assert.throws(() => validateProjectConfig({ ...app, localApplication: { ...app.localApplication, ...changes } }));
  }
});

test('requires a private one-service manifest with no mounts and a safe working directory', () => {
  for (const workingDirectory of ['/abs', '..', 'service/../escape', 'service\\escape']) {
    assert.throws(() => validateProjectConfig({ ...app, localApplication: { ...app.localApplication, workingDirectory } }));
  }
  for (const service of [
    { ...app.services[0], port: 80, environment: {} },
    { ...app.services[0], port: 65536, environment: {} },
    { ...app.services[0], volumes: [{ id: 'data', mountPath: '/app/data' }] },
    { ...app.services[0], environment: { PASSWORD: 'fixture' } },
  ]) assert.throws(() => validateProjectConfig({ ...app, services: [service] }));
  assert.throws(() => validateProjectConfig({ ...app, deployment: { ...app.deployment, public: 'review-required' } }));
});

const image = `sha256:${'a'.repeat(64)}`;
const containerId = 'test-container';
const settings = createHash('sha256').update(JSON.stringify(project)).digest('hex');
const imageLabels = {
  'io.phm.managed': 'local',
  'io.phm.project': project.id,
  'io.phm.service': 'web',
  'org.opencontainers.image.revision': project.services[0].repository.commit,
  'org.opencontainers.image.source': project.services[0].repository.url,
  'io.phm.launch': settings,
};
const signal = AbortSignal.timeout(10_000);

function mockRuntime(options: {
  environment?: NodeJS.ProcessEnv;
  resolutionFailure?: boolean;
  probeFailure?: boolean;
  startFailure?: boolean;
  invalidValue?: boolean;
  volumes?: object;
  network?: string;
  imageLabels?: Record<string, string>;
} = {}) {
  const calls: string[][] = [];
  const secrets: string[] = [];
  const inputs: string[] = [];
  let state = 'absent';
  let labels: Record<string, string> = {};
  const runtime = createLocalRuntime(async (args) => {
    calls.push(args);
    switch (args.slice(0, 2).join(' ')) {
      case 'image inspect':
        assert.equal(args.at(-1), image);
        return JSON.stringify({ Id: image, Config: { Labels: options.imageLabels ?? imageLabels, Volumes: options.volumes } });
      case 'container inspect':
        if (state === 'absent') throw new CommandError('docker', 1, 'No such container');
        return JSON.stringify({
          Id: containerId, Config: { Labels: labels }, Mounts: [],
          HostConfig: { NetworkMode: options.network ?? 'none' },
          NetworkSettings: { Networks: { none: {} }, Ports: {} },
          State: { Status: state, ExitCode: 0, StartedAt: 'test-start' },
        });
      case 'container create':
        state = 'created';
        labels = Object.fromEntries(args.flatMap((arg, index) => arg === '--label' ? [args[index + 1].split('=')] : []));
        return containerId;
      case `exec ${containerId}`:
        if (options.probeFailure) throw new Error(exampleValue);
        return '';
      case 'container stop':
        state = 'exited';
        return '';
      case 'container rm':
        state = 'absent';
        return '';
      default:
        throw new Error('Unexpected Docker operation');
    }
  }, undefined, {
    reviewedImage: image,
    hostEnvironment: options.environment ?? { DEMO_MODE: 'sandbox', AWS_SESSION_TOKEN: 'ambient' },
    async resolveSecret(reference) {
      secrets.push(reference);
      if (options.resolutionFailure) throw new Error(exampleValue);
      return options.invalidValue ? 'contains\0nul' : exampleValue;
    },
    async startWithInput(id, input) {
      assert.equal(id, containerId);
      inputs.push(input);
      if (options.startFailure) throw new Error(exampleValue);
      state = 'running';
    },
  });
  return { runtime, calls, inputs, secrets };
}

test('passes only allowed settings and declared secrets through stdin, then checks private readiness and removes the app', async () => {
  const { runtime, calls, secrets, inputs } = mockRuntime();
  const session = await runtime.startSupervised(project, signal);
  const create = calls.find(([kind, operation]) => kind === 'container' && operation === 'create');
  assert.ok(create);
  for (const [flag, expected] of [
    ['--user', '1000:1000'], ['--network', 'none'], ['--log-driver', 'none'],
    ['--workdir', '/app/service'], ['--cap-drop', 'ALL'],
  ]) assert.equal(create[create.indexOf(flag) + 1], expected);
  for (const flag of ['--publish', '--env', '--volume', '--mount', '--privileged']) assert.ok(!create.includes(flag));
  assert.deepEqual(create.slice(-3), ['--', 'server.js', '${literal}; & quoted']);
  assert.ok(calls.some(([operation]) => operation === 'exec'));
  assert.deepEqual(secrets, [parameter]);
  assert.deepEqual(JSON.parse(inputs[0]), {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/node', NODE_ENV: 'production',
    PORT: '8080', DEMO_MODE: 'sandbox', DEMO_VALUE: exampleValue,
  });
  assert.ok(!JSON.stringify(calls).includes('mock-only value'));
  await session.stop();
  assert.equal((await runtime.status(project)).state, 'absent');
});

test('fails before container creation when configuration or secret retrieval fails', async () => {
  for (const [options, message] of [
    [{ environment: {} }, /required setting DEMO_MODE/],
    [{ resolutionFailure: true }, /declared secret for DEMO_VALUE/],
    [{ invalidValue: true }, /declared secret for DEMO_VALUE/],
    [{ volumes: { '/app/data': {} } }, /no image volumes/],
    [{ imageLabels: { ...imageLabels, 'io.phm.launch': 'stale' } }, /match the application configuration/],
  ] as const) {
    const { runtime, calls, inputs } = mockRuntime(options);
    await assert.rejects(runtime.startSupervised(project, signal), (error: Error) => (
      message.test(error.message) && !String(error.stack).includes('mock-only value') && !error.cause
    ));
    assert.ok(calls.every(([, operation]) => operation !== 'create'));
    assert.deepEqual(inputs, []);
  }
});

test('cleans up after private startup, health-check, and isolation failures without leaking details', async () => {
  for (const [options, message] of [
    [{ startFailure: true }, /private launch/],
    [{ probeFailure: true }, /HTTP readiness check failed/],
    [{ network: 'bridge' }, /isolated container settings/],
  ] as const) {
    const { runtime, calls } = mockRuntime(options);
    await assert.rejects(runtime.startSupervised(project, signal), (error: Error) => (
      message.test(error.message) && !String(error.stack).includes('mock-only value') && !error.cause
    ));
    assert.ok(calls.some(([kind, operation]) => kind === 'container' && operation === 'rm'));
  }
});

test('blocks unattended build and startup through the conventional local runtime', async () => {
  const runtime = createLocalRuntime(async () => assert.fail('Docker must not be contacted'));
  await assert.rejects(runtime.build(project), /Review the source and packaging/);
  await assert.rejects(runtime.start(project), /require supervised startup/);
  await assert.rejects(runtime.startSupervised(project, signal), /reviewed image ID/);
});

const aws = { AWS_PROFILE: 'phm-test', AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'ambient' };

test('requests one SecureString by its exact name and registers data through stdin', { skip: process.platform !== 'linux' }, async () => {
  const calls: Parameters<typeof runPrivateCommand>[] = [];
  let registrationInput: number | undefined;
  const store = createParameterStore(aws, async (...call) => {
    calls.push(call);
    if (call[1].includes('cli_history')) return 'disabled\n';
    if (call[1].includes('get-parameter')) {
      return JSON.stringify({ Parameter: { Name: parameter, Type: 'SecureString', Value: exampleValue } });
    }
    const input = call[2].input;
    assert.equal(typeof input, 'number');
    registrationInput = input as number;
    const descriptor = `/proc/self/fd/${input}`;
    assert.match(await readlink(descriptor), /^\/dev\/shm\/phm-parameter-.*\/stdin \(deleted\)$/);
    assert.equal(await readFile(descriptor, 'utf8'), exampleValue);
    return '';
  });
  assert.equal(await store.resolve(parameter, signal), exampleValue);
  await store.put(parameter, exampleValue, true);
  const [, get, getOptions] = calls[1];
  assert.deepEqual(get.slice(-7), ['ssm', 'get-parameter', '--name', parameter, '--with-decryption', '--output', 'json']);
  assert.equal(getOptions.env.AWS_EC2_METADATA_DISABLED, 'true');
  assert.equal(getOptions.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS, 'true');
  assert.equal(getOptions.env.AWS_ACCESS_KEY_ID, undefined);
  const [, put, putOptions] = calls[3];
  assert.deepEqual(put.slice(-11), [
    'ssm', 'put-parameter', '--name', parameter, '--type', 'SecureString',
    '--tier', 'Standard', '--value', 'file:///dev/stdin', '--overwrite',
  ]);
  assert.equal(putOptions.input, registrationInput);
  await assert.rejects(readlink(`/proc/self/fd/${registrationInput}`), { code: 'ENOENT' });
  assert.ok(!JSON.stringify([get, put]).includes('mock-only value'));
});

test('refuses AWS CLI history and redacts AWS errors and invalid responses', { skip: process.platform !== 'linux' }, async () => {
  const recording = createParameterStore(aws, async (_, args) => {
    assert.ok(args.includes('cli_history'));
    return 'enabled';
  });
  await assert.rejects(recording.resolve(parameter, signal), /cli_history=disabled/);
  for (const response of [
    () => { throw new Error(exampleValue); },
    () => JSON.stringify({ Parameter: { Name: parameter, Type: 'String', Value: exampleValue } }),
    () => JSON.stringify({ Parameter: { Name: '/wrong', Type: 'SecureString', Value: exampleValue } }),
    () => exampleValue,
  ]) {
    const store = createParameterStore(aws, async (_, args) => args.includes('cli_history') ? 'disabled' : response());
    await assert.rejects(store.resolve(parameter, signal), (error: Error) => (
      /could not return the declared SecureString/.test(error.message)
      && !String(error.stack).includes('mock-only value') && !error.cause
    ));
  }
  const store = createParameterStore(aws, async (_, args) => {
    if (args.includes('cli_history')) return 'disabled';
    throw new Error(exampleValue);
  });
  await assert.rejects(store.put(parameter, exampleValue, false), (error: Error) => (
    /write failed/.test(error.message) && !String(error.stack).includes('mock-only value') && !error.cause
  ));
});
