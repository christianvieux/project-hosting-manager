import { randomUUID } from 'node:crypto';
import { lifecycleDeadline } from '../../src/lifecycle.ts';
import type { Release } from './releases.ts';

const minute = 60_000;
export const bootLimit = 5 * minute;
const limits = { idleTimeoutMinutes: 20, maxRuntimeMinutes: 60 };
const stopGrace = minute;
export const leaseLimits = (lease: Lease) => ({
  idleTimeoutMinutes: lease.release?.idleTimeoutMinutes ?? limits.idleTimeoutMinutes,
  maxRuntimeMinutes: lease.release?.maxRuntimeMinutes ?? limits.maxRuntimeMinutes,
});

export const startupStages = ['contract', 'artifact', 'image', 'configuration', 'startup', 'readiness'] as const;
export type StartupStage = typeof startupStages[number] | 'failed';

export type Lease = {
  version: string;
  phase: 'idle' | 'active' | 'stopping';
  day: number;
  starts: number;
  maintenance?: true;
  startedAt?: number;
  lastActivity?: number;
  readyAt?: number;
  releaseAfter?: number;
  failure?: { project: string; contractSha256: string; timeout?: true };
  release?: Release;
  activation?: string;
  progress?: StartupStage;
};

export interface LeaseStore {
  read(): Promise<Lease | undefined>;
  replace(previous: Lease | undefined, next: Lease): Promise<boolean>;
}

type Compute = {
  state(): Promise<string>;
  start(): Promise<void>;
  stop(): Promise<void>;
};

export function isLive(lease: Lease | undefined, now: number): lease is Lease & { startedAt: number } {
  return lease?.phase === 'active' && lease.startedAt !== undefined
    && lifecycleDeadline(leaseLimits(lease), lease.startedAt, lease.lastActivity, now).remainingMs > 0
    && lease.progress !== 'failed' && (lease.lastActivity !== undefined || now < lease.startedAt + bootLimit);
}

type LifecycleEvent = { event: string; reason?: string; starts?: number; day?: number; elapsedMs?: number };

export function createController(
  store: LeaseStore,
  compute: Compute,
  now = Date.now,
  observe: (event: LifecycleEvent) => void = () => {},
) {
  async function stop(previous: Lease | undefined, state: string, reason: string) {
    if (previous?.phase === 'stopping' && state !== 'running') return;
    if ((!previous || previous.phase === 'idle') && state === 'stopped') return;
    // Renew the fence before submitting a stop, even on a retry for a late-running instance.
    const release = previous?.release;
    const failure = (reason === 'startup_timeout' || reason === 'application_failed') && release?.contractSha256
      ? { project: release.project, contractSha256: release.contractSha256,
        ...(reason === 'startup_timeout' && { timeout: true as const }) } : previous?.failure;
    const locked = await store.replace(previous, {
      phase: 'stopping', version: randomUUID(), day: previous?.day ?? 0,
      starts: previous?.starts ?? 0, releaseAfter: now() + stopGrace,
      ...(previous?.maintenance && { maintenance: true }),
      ...(release && { release }), ...(failure && { failure }),
    });
    if (!locked) return;
    observe({ event: 'lease_stopping', reason });
    if (state === 'running') {
      await compute.stop();
      observe({ event: 'stop_submitted', reason });
    }
  }

  return {
    async activate(release?: Release): Promise<'accepted' | 'busy' | 'maintenance'> {
      const previous = await store.read();
      if (previous?.maintenance) return 'maintenance';
      if ((previous && previous.phase !== 'idle') || await compute.state() !== 'stopped') return 'busy';
      const at = now();
      const day = Math.floor(at / (24 * 60 * minute));
      const starts = previous?.day === day ? previous.starts : 0;
      const version = randomUUID();
      const accepted = await store.replace(previous, {
        phase: 'active', version, day, starts: starts + 1, startedAt: at,
        ...(release && { release: { ...release }, activation: version }),
        ...(previous?.failure && previous.failure.project !== release?.project && { failure: previous.failure }),
      });
      if (!accepted) return 'busy';
      observe({ event: 'activation_reserved', starts: starts + 1, day });
      // Keep the lease on an ambiguous EC2 reply. The sweep reconciles the instance.
      await compute.start();
      observe({ event: 'start_submitted', elapsedMs: now() - at });
      return 'accepted';
    },
    async shutdown(): Promise<void> {
      const previous = await store.read();
      await stop(previous, await compute.state(), 'requested');
    },
    async sweep(probe?: (version: string) => Promise<void>): Promise<void> {
      const previous = await store.read();
      const at = now();
      if (isLive(previous, at)) {
        if (previous.lastActivity === undefined) await probe?.(previous.version);
        else if (await compute.state() === 'stopped') await stop(previous, 'stopped', 'host_stopped');
        return;
      }
      const state = await compute.state();
      if (state === 'stopped') {
        if (!previous || previous.phase === 'idle') return;
        if (previous.phase === 'stopping') {
          if (now() >= (previous.releaseAfter ?? 0)) {
            const released = await store.replace(previous, {
              phase: 'idle', version: randomUUID(), day: previous.day, starts: previous.starts,
              ...(previous.maintenance && { maintenance: true }),
              ...(previous.failure && { failure: previous.failure }),
            });
            if (released) observe({ event: 'lease_idle', starts: previous.starts, day: previous.day });
          }
          return;
        }
      }
      let reason = previous?.phase === 'stopping' ? 'stop_retry' : 'unleased_host';
      if (previous?.phase === 'active' && previous.startedAt !== undefined) {
        reason = previous.progress === 'failed' ? 'application_failed' : previous.lastActivity === undefined ? 'startup_timeout'
          : lifecycleDeadline(leaseLimits(previous), previous.startedAt, previous.lastActivity, at).reason.replaceAll(' ', '_');
      }
      await stop(previous, state, reason);
    },
  };
}

export async function recordReadyOrActivity(store: LeaseStore, lease: Lease, now: number, activity: boolean) {
  if (!isLive(lease, now)) return false;
  if (lease.lastActivity === undefined || (activity && now - lease.lastActivity >= minute)) {
    return store.replace(lease, { ...lease, version: randomUUID(), lastActivity: now,
      ...(lease.lastActivity === undefined && { readyAt: now }) });
  }
  return true;
}

export function isSameActivation(current: Lease | undefined, earlier: Lease, now: number): boolean {
  return isLive(current, now) && current.startedAt === earlier.startedAt
    && current.activation === earlier.activation
    && current.release?.project === earlier.release?.project
    && current.release?.archiveSha256 === earlier.release?.archiveSha256
    && current.release?.contractSha256 === earlier.release?.contractSha256;
}

export function managedStartupUpdate(current: Lease | undefined, activation: Lease, now: number,
  progress: StartupStage | 'ready'): Lease | undefined {
  if (!isLive(current, now) || !isSameActivation(current, activation, now)) return;
  if (progress === 'ready') {
    if (current.lastActivity === undefined) return { ...current, version: randomUUID(), lastActivity: now, readyAt: now, progress: 'readiness' };
    return;
  }
  const previousStage = startupStages.findIndex(stage => stage === current.progress);
  if (progress !== 'failed' && (current.lastActivity !== undefined || startupStages.indexOf(progress) <= previousStage)) return;
  return { ...current, version: randomUUID(), progress };
}
