import assert from 'node:assert/strict';
import test from 'node:test';
import { CommandError } from '../src/command.ts';
import { loadProjects, type ProjectConfig } from '../src/config.ts';
import { DockerTimeoutError } from '../src/docker.ts';
import { createLocalRuntime, type Readiness } from '../src/local-runtime.ts';
import { superviseProject } from '../src/supervisor.ts';

const project = (await loadProjects()).find(({ id }) => id === 'company-website');
assert.ok(project);
project.services[0].health.failureThreshold = 1;

const healthy: Readiness = { ready: true, detail: 'HTTP 200' };
const unhealthy: Readiness = { ready: false, detail: 'HTTP 503, expected 200' };
const containerId = 'owned-container-id';
const imageId = 'owned-image-id';
const name = 'prm-company-website.web';
const owner = {
  'io.prm.managed': 'local',
  'io.prm.project': 'company-website',
  'io.prm.service': 'web',
};
const source = {
  'org.opencontainers.image.revision': project.services[0].repository.commit,
  'org.opencontainers.image.source': project.services[0].repository.url,
};
const loopback = { '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '3000' }] };

function dockerError(detail: string): CommandError {
  return new CommandError('docker', 1, detail);
}

function fakeDocker() {
  const fake = {
    calls: [] as string[][],
    id: containerId,
    labels: undefined as Record<string, string> | undefined,
    imageLabels: { ...owner, ...source } as Record<string, string> | undefined,
    ports: loopback,
    state: 'created',
    startedAt: 'first-start',
    exitCode: 0,
    startError: undefined as Error | undefined,
    createConflict: false,
    crashOnStart: false,
    onCreate: () => {},
    createError: undefined as Error | undefined,
    onInspect: (_reference: string) => {},
    onStart: async (_signal?: AbortSignal) => {},
    onRemove: async () => {},
  };
  async function docker(args: string[], signal?: AbortSignal): Promise<string> {
    fake.calls.push(args);
    switch (args.slice(0, 2).join(' ')) {
      case 'image inspect':
        if (!fake.imageLabels) throw dockerError('No such image');
        return JSON.stringify({ Id: imageId, Config: { Labels: fake.imageLabels } });
      case 'container inspect': {
        const reference = args.at(-1)!;
        fake.onInspect(reference);
        if (!fake.labels || (reference !== name && reference !== fake.id)) throw dockerError('No such container');
        return JSON.stringify({
          Id: fake.id,
          Config: { Labels: fake.labels },
          State: { Status: fake.state, ExitCode: fake.exitCode, StartedAt: fake.startedAt },
          NetworkSettings: { Ports: fake.ports },
        });
      }
      case 'container create':
        fake.labels = Object.fromEntries(args.flatMap((arg, index) => (
          arg === '--label' ? [args[index + 1].split('=')] : []
        )));
        fake.onCreate();
        if (fake.createError) throw fake.createError;
        if (fake.createConflict) {
          fake.state = 'running';
          throw dockerError('Conflict. The container name "/prm-company-website.web" is already in use');
        }
        return fake.id;
      case 'container start':
        assert.equal(args.at(-1), fake.id);
        if (fake.startError) throw fake.startError;
        fake.state = fake.crashOnStart ? 'exited' : 'running';
        fake.exitCode = fake.crashOnStart ? 1 : 0;
        await fake.onStart(signal);
        return fake.id;
      case 'container stop':
        assert.equal(args.at(-1), fake.id);
        fake.state = 'exited';
        return containerId;
      case 'container wait':
        assert.equal(args.at(-1), containerId);
        return String(fake.exitCode);
      case 'container rm':
        assert.equal(args.at(-1), fake.id);
        assert.notEqual(fake.state, 'running');
        await fake.onRemove();
        fake.labels = undefined;
        return containerId;
      default:
        assert.fail(`Unexpected Docker command ${args.join(' ')}`);
    }
  }
  return {
    fake,
    docker,
    count: (verb: string) => fake.calls.filter((args) => args[1] === verb).length,
  };
}

test('starts a labeled container from an existing image and reuses it on repeated start', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  assert.deepEqual(await runtime.start(project), {
    alreadyRunning: false,
    status: { state: 'running', readiness: healthy },
  });
  assert.equal((await runtime.start(project)).alreadyRunning, true);
  assert.equal(count('create'), 1);
  assert.equal(count('start'), 1);
  const create = fake.calls.find((args) => args[1] === 'create');
  assert.ok(create);
  for (const flag of ['--init', '--read-only']) assert.ok(create.includes(flag));
  for (const [flag, value] of [
    ['--name', name], ['--publish', '127.0.0.1:3000:3000'], ['--entrypoint', 'node'],
    ['--user', 'node'], ['--pull', 'never'],
  ]) {
    assert.equal(create[create.indexOf(flag) + 1], value);
  }
  assert.deepEqual(create.slice(-2), [imageId, 'server.js']);
  assert.ok(create.includes('NODE_ENV=production'));
  assert.equal(fake.labels?.['io.prm.project'], 'company-website');
});

test('reports HTTP readiness independently of container state', async () => {
  const { docker } = fakeDocker();
  let result = healthy;
  const runtime = createLocalRuntime(docker, async () => result);
  await runtime.start(project);
  result = unhealthy;
  assert.deepEqual(await runtime.status(project), { state: 'running', readiness: unhealthy });
  await assert.rejects(runtime.start(project), /Startup failed: HTTP 503, expected 200/);
  assert.equal((await runtime.status(project)).state, 'running');
});

test('skips HTTP when the inspected running container lacks the expected loopback binding', async () => {
  const { docker, fake } = fakeDocker();
  let probes = 0;
  const runtime = createLocalRuntime(docker, async () => {
    probes++;
    return healthy;
  });
  await runtime.start(project);
  fake.ports = { '3000/tcp': [{ HostIp: '0.0.0.0', HostPort: '3000' }] };
  assert.match((await runtime.status(project)).readiness.detail, /loopback port binding is missing/);
  assert.equal(probes, 1);
});

test('stops gracefully by container ID and treats repeated stop as a no-op', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  await runtime.start(project);
  assert.equal(await runtime.stop(project), true);
  assert.equal(await runtime.stop(project), false);
  assert.equal((await runtime.status(project)).state, 'absent');
  assert.deepEqual(fake.calls.find((args) => args[1] === 'stop'), ['container', 'stop', '--time', '10', containerId]);
  assert.equal(count('rm'), 1);
});

test('removes an already exited container without sending a stop signal', async () => {
  const { docker, fake, count } = fakeDocker();
  fake.labels = owner;
  fake.state = 'exited';
  const runtime = createLocalRuntime(docker);
  assert.equal(await runtime.stop(project), true);
  assert.equal(count('stop'), 0);
  assert.equal(count('rm'), 1);
});

test('reports a missing image before creating a container', async () => {
  const { docker, fake, count } = fakeDocker();
  fake.imageLabels = undefined;
  await assert.rejects(createLocalRuntime(docker).start(project), /Run prm build company-website first/);
  assert.equal(count('create'), 0);
});

test('leaves an unrelated container or image with the same name alone', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker);
  fake.labels = {};
  await assert.rejects(runtime.stop(project), /PRM does not own/);
  await assert.rejects(runtime.start(project), /PRM does not own/);
  fake.labels = undefined;
  fake.imageLabels = {};
  await assert.rejects(runtime.build(project), /PRM does not own/);
  await assert.rejects(runtime.start(project), /PRM does not own/);
  assert.equal(count('stop') + count('rm') + count('create'), 0);
});

test('handles a concurrent start that claims the container name', async () => {
  const { docker, fake, count } = fakeDocker();
  fake.createConflict = true;
  const result = await createLocalRuntime(docker, async () => healthy).start(project);
  assert.equal(result.alreadyRunning, true);
  assert.equal(count('start') + count('rm'), 0);
});

test('reports a port conflict and removes the failed container', async () => {
  const { docker, fake, count } = fakeDocker();
  fake.startError = dockerError('failed to bind host port: address already in use');
  await assert.rejects(createLocalRuntime(docker).start(project), /Loopback port 3000 is unavailable/);
  assert.equal(fake.labels, undefined);
  assert.equal(count('rm'), 1);
});

test('reports a startup crash and removes the failed container', async () => {
  const { docker, fake } = fakeDocker();
  fake.crashOnStart = true;
  await assert.rejects(createLocalRuntime(docker).start(project), /container is exited \(exit code 1\)/);
  assert.equal(fake.labels, undefined);
});

test('removes a newly started container that stays unhealthy', async () => {
  const { docker, fake, count } = fakeDocker();
  await assert.rejects(createLocalRuntime(docker, async () => unhealthy).start(project), /HTTP 503/);
  assert.equal(count('stop'), 1);
  assert.equal(fake.labels, undefined);
});

test('reports daemon failures separately from an absent resource', async () => {
  const unavailable = dockerError('Cannot connect to the Docker daemon');
  const runtime = createLocalRuntime(async () => { throw unavailable; });
  await assert.rejects(runtime.status(project), unavailable);
});

test('rejects a service shape outside the local runtime scope before calling Docker', async () => {
  const input: ProjectConfig = structuredClone(project);
  input.services[0].volumes.push({ id: 'data', mountPath: '/app/data' });
  const runtime = createLocalRuntime(async () => assert.fail('Docker should not have been called'));
  await assert.rejects(runtime.start(input), /requires one Node.js 24 service without persistent volumes/);
});

test('supervised startup rejects existing containers and a concurrent name reservation', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  const { signal } = new AbortController();
  await runtime.start(project);
  await assert.rejects(runtime.startSupervised(project, signal), /project container already exists/);
  assert.equal(count('create'), 1);
  assert.equal(count('rm'), 0);
  await runtime.stop(project);

  fake.createConflict = true;
  await assert.rejects(runtime.startSupervised(project, signal), /project container already exists/);
  assert.equal(count('start'), 1);
  assert.equal(count('rm'), 1);
});

test('manual start cannot restart a container owned by a supervisor', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  const { signal } = new AbortController();
  const container = await runtime.startSupervised(project, signal);
  fake.state = 'exited';
  fake.exitCode = 143;
  await assert.rejects(runtime.start(project), /belongs to a supervised session/);
  assert.equal(count('start'), 1);
  assert.equal(await container.wait(signal), 143);
  await container.stop();
  assert.equal(count('rm'), 1);
});

test('a shutdown request during creation removes the container before launch', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  const cancel = new AbortController();
  const reason = new Error('maximum runtime');
  fake.onCreate = () => cancel.abort(reason);
  await assert.rejects(runtime.startSupervised(project, cancel.signal), reason);
  assert.equal(count('start'), 0);
  assert.equal(count('rm'), 1);
});

test('failed creation can recover and remove a labeled container when Docker did not return its ID', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  fake.createError = dockerError('interrupted while creating container');
  await assert.rejects(runtime.startSupervised(project, new AbortController().signal), /interrupted/);
  assert.equal(count('start'), 0);
  assert.equal(count('rm'), 1);
  assert.equal(fake.labels, undefined);
});

test('maximum runtime cancels a stalled Docker start and removes the exact container', { timeout: 2000 }, async () => {
  const { docker, fake, count } = fakeDocker();
  const entered = Promise.withResolvers<void>();
  const deadline = Promise.withResolvers<void>();
  let now = 0;
  fake.onStart = (signal) => new Promise((_, reject) => {
    assert.ok(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    entered.resolve();
  });
  const session = superviseProject(project, createLocalRuntime(docker, async () => healthy), {
    clock: { now: () => now, sleep: () => deadline.promise },
    onReady: () => assert.fail('Stalled container should not be ready'),
  });
  await entered.promise;
  assert.equal(fake.state, 'running');
  now = project.lifecycle.maxRuntimeMinutes * 60_000;
  deadline.resolve();
  assert.equal(await session.done, 'maximum runtime');
  assert.equal(count('stop'), 1);
  assert.deepEqual(fake.calls.find((args) => args[1] === 'rm'), ['container', 'rm', containerId]);
});

test('reconciles late creation after timeout using the original attempt label', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  fake.createError = new DockerTimeoutError('container create', 10);
  fake.onCreate = () => {
    const original = fake.labels;
    let checks = 0;
    fake.onInspect = (reference) => {
      if (reference !== name) return;
      checks++;
      // Another session is visible on the first lookup. The late creation appears on the second.
      fake.id = checks === 1 ? 'newer-container-id' : containerId;
      fake.labels = checks === 1
        ? { ...owner, 'io.prm.start-attempt': 'newer', 'io.prm.supervisor': 'newer' }
        : original;
    };
  };
  await assert.rejects(runtime.startSupervised(project, new AbortController().signal), /create timed out/);
  assert.equal(count('start'), 0);
  assert.deepEqual(fake.calls.filter((args) => args[1] === 'rm'), [['container', 'rm', containerId]]);
});

test('cleans up a timed-out start that completes on the daemon during removal', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  fake.onStart = async () => {
    fake.state = 'created';
    throw new DockerTimeoutError('container start', 10);
  };
  fake.onRemove = async () => {
    if (count('rm') === 1) {
      fake.state = 'running';
      throw dockerError('cannot remove container: container is running');
    }
  };
  await assert.rejects(runtime.startSupervised(project, new AbortController().signal), /start timed out/);
  assert.equal(count('stop'), 1);
  assert.equal(count('rm'), 2);
  assert.equal(fake.labels, undefined);
});

test('startup cannot report ready if the container was removed during the HTTP probe', async () => {
  const { docker, fake } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => {
    fake.labels = undefined;
    return healthy;
  });
  await assert.rejects(runtime.start(project), /Startup failed: no container/);
});

for (const change of ['stopped', 'replaced', 'restarted']) {
  test(`status rejects a successful probe when the container is ${change} mid-probe`, async () => {
    const { docker, fake } = fakeDocker();
    let changeDuringProbe = false;
    const runtime = createLocalRuntime(docker, async () => {
      if (!changeDuringProbe) return healthy;
      if (change === 'stopped') fake.state = 'exited';
      if (change === 'replaced') fake.id = 'replacement-id';
      if (change === 'restarted') fake.startedAt = 'second-start';
      return healthy;
    });
    await runtime.start(project);
    changeDuringProbe = true;
    const status = await runtime.status(project);
    assert.equal(status.readiness.ready, false);
    assert.equal(status.state, change === 'stopped' ? 'exited' : change === 'replaced' ? 'absent' : 'running');
    assert.equal(fake.calls.at(-1)?.at(-1), containerId);
  });
}

test('overlapping manual and supervisor cleanup waits for the exact container to disappear', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  const session = await runtime.startSupervised(project, new AbortController().signal);
  const firstRemoval = Promise.withResolvers<void>();
  const overlap = Promise.withResolvers<void>();
  fake.onRemove = async () => {
    if (count('rm') === 1) {
      firstRemoval.resolve();
      await overlap.promise;
    } else {
      overlap.resolve();
      throw dockerError('removal of container container-id is already in progress');
    }
  };
  const manual = runtime.stop(project);
  await firstRemoval.promise;
  await session.stop();
  assert.equal(await manual, true);
  assert.equal(count('rm'), 2);
  assert.equal(fake.labels, undefined);
});

test('late daemon removal after a timeout is confirmed by ID and genuine cleanup failures are reported', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  await runtime.start(project);
  fake.onRemove = async () => { throw dockerError('permission denied'); };
  await assert.rejects(runtime.stop(project), /Could not confirm removal of container .*permission denied/);
  assert.equal(count('rm'), 1);
  assert.ok(fake.labels);

  fake.onRemove = async () => {
    // The daemon removes the old ID and a newer session takes its name.
    fake.id = 'replacement-id';
    throw new DockerTimeoutError('container rm', 10);
  };
  assert.equal(await runtime.stop(project), true);
  assert.equal(count('rm'), 2);
  assert.ok(fake.labels);
});

test('reports an unresolved creation after bounded checks without touching a different attempt', async () => {
  const { docker, fake, count } = fakeDocker();
  const runtime = createLocalRuntime(docker, async () => healthy);
  fake.createError = new DockerTimeoutError('container create', 10);
  fake.onCreate = () => {
    fake.id = 'replacement-id';
    fake.labels = { ...owner, 'io.prm.start-attempt': 'replacement', 'io.prm.supervisor': 'replacement' };
  };
  await assert.rejects(runtime.startSupervised(project, new AbortController().signal),
    /Docker may still create prm-company-website\.web \(io\.prm\.start-attempt=.*\).*No matching container/);
  assert.equal(count('stop') + count('rm'), 0);
  assert.equal(fake.id, 'replacement-id');
});
