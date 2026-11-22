import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { loadProjects } from '../src/config.ts';
import { createLifecyclePolicy } from '../src/lifecycle.ts';
import { superviseProject } from '../src/supervisor.ts';

const project = (await loadProjects()).find(({ id }) => id === 'company-website');
assert.ok(project);
const minute = 60_000;
const limits = { idleTimeoutMinutes: 2, maxRuntimeMinutes: 5 };
const input = { ...project, lifecycle: limits };

class FakeClock {
  time = 0;
  sleepers = new Set<{ at: number; wake(): void }>();

  now() {
    return this.time;
  }

  sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const sleeper = {
        at: this.time + ms,
        wake: () => {
          signal.removeEventListener('abort', cancel);
          this.sleepers.delete(sleeper);
          resolve();
        },
      };
      const cancel = () => {
        this.sleepers.delete(sleeper);
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.sleepers.add(sleeper);
    });
  }

  async advance(ms: number) {
    this.time += ms;
    for (const sleeper of this.sleepers) if (sleeper.at <= this.time) sleeper.wake();
    await setImmediate();
  }
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function fixture() {
  const clock = new FakeClock();
  const state = { stops: 0, ready: false };
  const container = {
    wait: waitForAbort as (signal: AbortSignal) => Promise<number | undefined>,
    async stop() { state.stops++; },
  };
  const runtime = { async startSupervised() { return container; } };
  const onReady = () => { state.ready = true; };
  return { clock, state, container, runtime, onReady };
}

test('idle budget begins at first readiness and cannot be reset after expiration', () => {
  const clock = new FakeClock();
  const policy = createLifecyclePolicy(limits, () => clock.now());
  clock.time = 2 * minute;
  assert.equal(policy.recordActivity(), false);
  assert.deepEqual(policy.nextDeadline(), { reason: 'maximum runtime', remainingMs: 3 * minute });
  policy.markReady();
  clock.time += minute;
  policy.markReady();
  assert.deepEqual(policy.nextDeadline(), { reason: 'idle timeout', remainingMs: minute });
  clock.time += minute;
  assert.deepEqual(policy.nextDeadline(), { reason: 'idle timeout', remainingMs: 0 });
  assert.equal(policy.recordActivity(), false);
});

test('activity can move the idle deadline only within the maximum runtime', () => {
  const clock = new FakeClock();
  const policy = createLifecyclePolicy(limits, () => clock.now());
  policy.markReady();
  for (let minuteNumber = 1; minuteNumber <= 4; minuteNumber++) {
    clock.time = minuteNumber * minute;
    assert.equal(policy.recordActivity(), true);
  }
  assert.deepEqual(policy.nextDeadline(), { reason: 'maximum runtime', remainingMs: minute });
  clock.time = 5 * minute;
  assert.equal(policy.recordActivity(), false);
});

test('maximum runtime wins a tie between deadlines', () => {
  const clock = new FakeClock();
  const policy = createLifecyclePolicy({ idleTimeoutMinutes: 2, maxRuntimeMinutes: 2 }, () => clock.now());
  policy.markReady();
  clock.time = 2 * minute;
  assert.deepEqual(policy.nextDeadline(), { reason: 'maximum runtime', remainingMs: 0 });
});

test('supervisor stops once at inactivity expiration', async () => {
  const { clock, state, runtime, onReady } = fixture();
  const session = superviseProject(input, runtime, { clock, onReady });
  await clock.advance(0);
  assert.equal(state.ready, true);
  await clock.advance(2 * minute - 1);
  assert.equal(state.stops, 0);
  await clock.advance(1);
  assert.equal(await session.done, 'idle timeout');
  assert.equal(state.stops, 1);
  assert.equal(clock.sleepers.size, 0);
  assert.equal(session.recordActivity(), false);
});

test('trusted activity postpones inactivity but the supervisor still stops at maximum runtime', async () => {
  const { clock, state, runtime } = fixture();
  const session = superviseProject(input, runtime, { clock });
  assert.equal(session.recordActivity(), false);
  await clock.advance(0);
  for (let count = 0; count < 4; count++) {
    await clock.advance(minute);
    assert.equal(session.recordActivity(), true);
    assert.equal(state.stops, 0);
  }
  await clock.advance(minute);
  assert.equal(await session.done, 'maximum runtime');
  assert.equal(state.stops, 1);
});

test('supervisor enforces maximum runtime even while startup is pending', async () => {
  const { clock, state, onReady } = fixture();
  const session = superviseProject(input, {
    startSupervised: (_project, signal) => waitForAbort(signal),
  }, { clock, onReady });
  await clock.advance(2 * minute);
  assert.equal(session.recordActivity(), false);
  assert.equal(clock.sleepers.size, 1);
  await clock.advance(3 * minute);
  assert.equal(await session.done, 'maximum runtime');
  assert.equal(state.ready, false);
});

test('supervisor starts inactivity monitoring after delayed startup', async () => {
  const { clock, container, state } = fixture();
  const session = superviseProject(input, {
    async startSupervised(_project, signal) {
      await clock.sleep(minute, signal);
      return container;
    },
  }, { clock });
  await clock.advance(minute);
  await clock.advance(2 * minute - 1);
  assert.equal(state.stops, 0);
  await clock.advance(1);
  assert.equal(await session.done, 'idle timeout');
});

test('operator interruption and external exit trigger cleanup and report their reasons', async () => {
  const { clock, state, runtime, container } = fixture();
  const operator = new AbortController();
  const interrupted = superviseProject(input, runtime, { clock, signal: operator.signal });
  await clock.advance(0);
  operator.abort(new Error('SIGTERM'));
  assert.equal(await interrupted.done, 'SIGTERM');
  assert.equal(state.stops, 1);

  container.wait = async () => 137;
  const external = superviseProject(input, runtime, { clock });
  assert.equal(await external.done, 'container exited (code 137)');
  assert.equal(state.stops, 2);
  assert.equal(clock.sleepers.size, 0);
});

test('startup errors cancel lifecycle timers and report the original cause', async () => {
  const { clock } = fixture();
  const session = superviseProject(input, {
    async startSupervised() { throw new Error('image missing'); },
  }, { clock });
  await assert.rejects(session.done, /startup failed: image missing/);
  assert.equal(clock.sleepers.size, 0);
});

test('shutdown errors preserve the trigger and report failed cleanup', async () => {
  const { clock, container, runtime } = fixture();
  container.stop = async () => { throw new Error('daemon unavailable'); };
  const session = superviseProject(input, runtime, { clock });
  const rejected = assert.rejects(session.done, /idle timeout: cleanup failed: daemon unavailable/);
  await clock.advance(0);
  await clock.advance(2 * minute);
  await rejected;
  assert.equal(clock.sleepers.size, 0);
});
