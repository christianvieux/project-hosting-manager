import type { ProjectConfig } from './config.ts';

export function createLifecyclePolicy(limits: ProjectConfig['lifecycle'], now: () => number) {
  const maximumDeadline = now() + limits.maxRuntimeMinutes * 60_000;
  const idleDuration = limits.idleTimeoutMinutes * 60_000;
  let idleDeadline: number | undefined;

  function nextDeadline(at: number) {
    if (idleDeadline !== undefined && idleDeadline < maximumDeadline) {
      return { reason: 'idle timeout' as const, remainingMs: idleDeadline - at };
    }
    return { reason: 'maximum runtime' as const, remainingMs: maximumDeadline - at };
  }

  return {
    markReady(): void {
      const at = now();
      if (idleDeadline === undefined && at < maximumDeadline) idleDeadline = at + idleDuration;
    },
    recordActivity(): boolean {
      const at = now();
      if (idleDeadline === undefined || nextDeadline(at).remainingMs <= 0) return false;
      idleDeadline = at + idleDuration;
      return true;
    },
    nextDeadline: () => nextDeadline(now()),
  };
}
