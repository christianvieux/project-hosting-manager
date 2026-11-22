import type { ProjectConfig } from './config.ts';

export function lifecycleDeadline(
  limits: ProjectConfig['lifecycle'],
  startedAt: number,
  lastActivity: number | undefined,
  at: number,
) {
  const maximumDeadline = startedAt + limits.maxRuntimeMinutes * 60_000;
  const idleDeadline = lastActivity === undefined ? Infinity : lastActivity + limits.idleTimeoutMinutes * 60_000;
  if (idleDeadline < maximumDeadline) return { reason: 'idle timeout' as const, remainingMs: idleDeadline - at };
  return { reason: 'maximum runtime' as const, remainingMs: maximumDeadline - at };
}

export function createLifecyclePolicy(limits: ProjectConfig['lifecycle'], now: () => number) {
  const startedAt = now();
  let lastActivity: number | undefined;

  function nextDeadline(at: number) {
    return lifecycleDeadline(limits, startedAt, lastActivity, at);
  }

  return {
    markReady(): void {
      const at = now();
      if (lastActivity === undefined && nextDeadline(at).remainingMs > 0) lastActivity = at;
    },
    recordActivity(): boolean {
      const at = now();
      if (lastActivity === undefined || nextDeadline(at).remainingMs <= 0) return false;
      lastActivity = at;
      return true;
    },
    nextDeadline: () => nextDeadline(now()),
  };
}
