import { setTimeout } from 'node:timers/promises';
import type { ProjectConfig } from './config.ts';
import { createLifecyclePolicy } from './lifecycle.ts';
import type { createLocalRuntime, SupervisedContainer } from './local-runtime.ts';

type Clock = {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
};

type Options = {
  clock?: Clock;
  signal?: AbortSignal;
  onReady?: () => void;
};

const monotonicClock: Clock = {
  now: () => performance.now(),
  sleep: (ms, signal) => setTimeout(ms, undefined, { signal }),
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function superviseProject(
  project: ProjectConfig,
  runtime: Pick<ReturnType<typeof createLocalRuntime>, 'startSupervised'>,
  { clock = monotonicClock, signal: operatorSignal, onReady }: Options = {},
) {
  const plan = createLifecyclePolicy(project.lifecycle, () => clock.now());
  const shutdown = new AbortController();
  const ready = new AbortController();
  const signal = operatorSignal ? AbortSignal.any([operatorSignal, shutdown.signal]) : shutdown.signal;

  function remainingTime(): number {
    const deadline = plan.nextDeadline();
    if (deadline.remainingMs <= 0) shutdown.abort(new Error(deadline.reason));
    return deadline.remainingMs;
  }

  async function monitorDeadline() {
    while (!signal.aborted) {
      const remaining = remainingTime();
      if (signal.aborted) return;
      // Readiness can bring the next deadline forward. Activity can only move it later.
      const timerSignal = ready.signal.aborted ? signal : AbortSignal.any([signal, ready.signal]);
      try {
        await clock.sleep(Math.min(Math.ceil(remaining), 2_147_483_647), timerSignal);
      } catch (error) {
        if (!timerSignal.aborted) throw error;
      }
    }
  }

  async function run(): Promise<string> {
    let timerFailure: unknown;
    const timer = monitorDeadline().catch((error: unknown) => {
      timerFailure = error;
      shutdown.abort(new Error('lifecycle timer failed'));
    });
    let container: SupervisedContainer | undefined;
    let reason: string;
    const failures: string[] = [];
    try {
      signal.throwIfAborted();
      container = await runtime.startSupervised(project, signal);
      plan.markReady();
      remainingTime();
      signal.throwIfAborted();
      ready.abort();
      onReady?.();
      const exitCode = await container.wait(signal);
      remainingTime();
      signal.throwIfAborted();
      reason = exitCode === undefined ? 'container removed externally' : `container exited (code ${exitCode})`;
    } catch (error) {
      reason = signal.aborted ? message(signal.reason) : container ? 'supervision failed' : 'startup failed';
      if (!signal.aborted || error !== signal.reason) failures.push(message(error));
    } finally {
      shutdown.abort();
    }

    try {
      await container?.stop();
    } catch (error) {
      failures.push(`cleanup failed: ${message(error)}`);
    }
    await timer;
    if (timerFailure !== undefined) failures.push(message(timerFailure));
    if (failures.length) throw new Error(`${reason}: ${failures.join('. ')}`);
    return reason;
  }

  return {
    done: run(),
    recordActivity: () => !signal.aborted && plan.recordActivity(),
  };
}
