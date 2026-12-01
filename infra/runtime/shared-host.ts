import { randomUUID } from 'node:crypto';
import { bootLimit, isLive, type Lease, type LeaseStore } from './lease.ts';
import { legacyProject, type Release } from './releases.ts';

export type Capacity = { memoryMiB: number; cpuMillis: number; storageMiB: number };
export type Session = Lease & { restart?: Release };
export type SharedHost = {
  schema: 2;
  version: string;
  phase: Lease['phase'];
  day: number;
  starts: number;
  computeAfter?: number;
  maintenance?: true;
  capacity: Capacity;
  apps: Record<string, Session>;
};

export type HostRow = Lease | SharedHost;
export interface HostStore {
  read(): Promise<HostRow | undefined>;
  replace(previous: HostRow | undefined, next: HostRow): Promise<boolean>;
}

export const shared = (row: HostRow | undefined): row is SharedHost => !!row && 'schema' in row && row.schema === 2;
export const defaultCapacity: Capacity = { memoryMiB: 640, cpuMillis: 1900, storageMiB: 3072 };
export const persistentMiB = 256;
const keys = ['memoryMiB', 'cpuMillis', 'storageMiB'] as const;
const minute = 60_000;
const commandGrace = 30_000;
const cleanupGrace = 2 * minute;
const retries = 5;

export function reservation(release?: Release): Capacity {
  // Older published releases have no resource metadata. Reserve the full
  // supported application and relay limits until they are republished.
  const info = release?.resources;
  const relay = info?.outbound !== false;
  return {
    memoryMiB: (info?.memoryMiB ?? 256) + 24 + (relay ? 72 : 0),
    cpuMillis: 550 + (relay ? 125 : 0),
    storageMiB: 768 + (info?.persistent === false ? 0 : persistentMiB),
  };
}

function held(session: Session): Capacity {
  const amount = reservation(session.release);
  const replacement = session.restart && reservation(session.restart);
  if (replacement) for (const key of keys) amount[key] = Math.max(amount[key], replacement[key]);
  return amount;
}

export function availableCapacity(row: SharedHost, omit?: string): Capacity {
  const free = { ...row.capacity };
  for (const [id, session] of Object.entries(row.apps)) {
    if (id === omit || session.phase === 'idle') continue;
    const amount = held(session);
    for (const key of keys) free[key] -= amount[key];
  }
  return free;
}

export function canReserve(row: SharedHost, release: Release, replacing = false) {
  const free = availableCapacity(row, replacing ? release.project : undefined);
  const amount = reservation(release);
  if (replacing) {
    const existing = projectLease(row, release.project);
    if (existing) {
      const current = reservation(existing.release);
      for (const key of keys) amount[key] = Math.max(amount[key], current[key]);
    }
  }
  return keys.every(key => amount[key] <= free[key]);
}

export function sessions(row: HostRow | undefined): Record<string, Session> {
  if (shared(row)) return row.apps;
  return row?.phase !== 'idle' && row ? { [row.release?.project ?? legacyProject]: row } : {};
}

export function projectLease(row: HostRow | undefined, project?: string): Lease | undefined {
  if (!shared(row)) return row;
  if (project) return Object.hasOwn(row.apps, project) ? row.apps[project] : undefined;
  // Keep the existing operator /app URL. It follows the earliest live
  // session. Each public hostname always selects its own application.
  return Object.values(row.apps).filter(app => app.phase !== 'idle')
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
    .find(app => isLive(app, Date.now()));
}

export function appStore(store: HostStore, project: string | undefined): LeaseStore {
  return {
    async read() { return projectLease(await store.read(), project); },
    async replace(previous, next) {
      for (let attempt = 0; attempt < retries; attempt++) {
        const row = await store.read();
        if (!shared(row)) return store.replace(previous, next);
        if (!project || projectLease(row, project)?.version !== previous?.version) return false;
        if (await store.replace(row, update(row, { apps: { ...row.apps, [project]: next } }))) return true;
      }
      return false;
    },
  };
}

function update(row: SharedHost, change: Partial<SharedHost>): SharedHost {
  return { ...row, ...change, version: randomUUID() };
}

function active(release: Release, at: number, day: number, starts: number): Session {
  const activation = randomUUID();
  return { version: activation, activation, startedAt: at, phase: 'active', release, day, starts };
}

function stopping(session: Session, at: number, restart?: Release): Session {
  const failure = session.release?.contractSha256 && (session.progress === 'failed' || !session.readyAt && !isLive(session, at))
    ? { project: session.release.project, contractSha256: session.release.contractSha256,
      ...(session.progress !== 'failed' && { timeout: true as const }) } : undefined;
  return { ...session, version: randomUUID(), phase: 'stopping', releaseAfter: at + cleanupGrace, failure, restart };
}

function released(session: Session): Session | undefined {
  if (session.failure) return { phase: 'idle', version: randomUUID(), day: session.day, starts: session.starts, failure: session.failure };
}

function replaceApp(row: SharedHost, id: string, session: Session | undefined) {
  const apps = { ...row.apps };
  if (session) apps[id] = session;
  else delete apps[id];
  const inactive = Object.keys(apps).filter(key => apps[key].phase === 'idle');
  for (const key of inactive.slice(0, Math.max(0, inactive.length - 32))) delete apps[key];
  return update(row, { apps });
}

export async function acknowledgeCleanup(store: HostStore, project: string, activation: string, now = Date.now, failed = false) {
  for (let attempt = 0; attempt < retries; attempt++) {
    const row = await store.read();
    if (!shared(row)) return;
    const app = projectLease(row, project) as Session | undefined;
    if (!app || app.activation !== activation || app.phase === 'idle') return;
    const ended = app.phase === 'stopping' ? app : stopping(failed ? { ...app, progress: 'failed' } : app, now());
    const at = now();
    const day = Math.floor(at / (24 * 60 * minute));
    const starts = (row.day === day ? row.starts : 0) + 1;
    const restart = !row.maintenance && row.phase !== 'stopping' && ended.restart;
    const next = replaceApp(row, project, restart ? active(restart, at, day, starts) : released(ended));
    if (restart) Object.assign(next, { day, starts });
    if (await store.replace(row, next)) return;
  }
  throw new Error('Could not confirm application cleanup.');
}

type Compute = { state(): Promise<string>; start(): Promise<void>; stop(): Promise<void> };
export type ActivationResult = 'accepted' | 'busy' | 'capacity' | 'maintenance';

export async function setMaintenance(store: HostStore, enabled: boolean) {
  for (let attempt = 0; attempt < retries; attempt++) {
    const row = await store.read();
    if (Boolean(row?.maintenance) === enabled) return;
    const next: HostRow = row
      ? { ...row, version: randomUUID() }
      : { phase: 'idle', version: randomUUID(), day: 0, starts: 0 };
    if (enabled) {
      next.maintenance = true;
      // Cancel queued restarts in the same write that closes admission.
      if (shared(next)) next.apps = Object.fromEntries(Object.entries(next.apps).map(([id, app]) =>
        [id, app.restart ? { ...app, restart: undefined, version: randomUUID() } : app]));
    } else {
      delete next.maintenance;
    }
    if (await store.replace(row, next)) return;
  }
  throw new Error('Could not confirm maintenance mode.');
}

export function createSharedController(store: HostStore, compute: Compute, capacity = defaultCapacity, now = Date.now) {
  async function activate(release: Release, restart = false): Promise<ActivationResult> {
    for (let attempt = 0; attempt < retries; attempt++) {
      const previous = await store.read();
      if (previous?.maintenance) return 'maintenance';
      if (previous && !shared(previous) && previous.phase !== 'idle' || previous?.phase === 'stopping') return 'busy';
      const row = shared(previous) ? previous.phase === 'idle' ? { ...previous, capacity } : previous : {
        schema: 2 as const, phase: 'idle' as const, version: '', apps: {}, capacity,
        day: previous?.day ?? 0, starts: previous?.starts ?? 0,
      };
      const existing = Object.hasOwn(row.apps, release.project) ? row.apps[release.project] : undefined;
      if (existing?.phase === 'stopping') return 'busy';
      if (existing?.phase === 'active' && !restart) {
        return isLive(existing, now()) && existing.release?.contractSha256 === release.contractSha256
          && existing.release?.archiveSha256 === release.archiveSha256 ? 'accepted' : 'busy';
      }
      if (!canReserve(row, release, restart)) return 'capacity';
      const at = now();
      if (existing?.phase === 'active') {
        if (await store.replace(previous, replaceApp(row, release.project, stopping(existing, at, release)))) return 'accepted';
        continue;
      }
      const startingHost = row.phase === 'idle';
      if (startingHost && await compute.state() !== 'stopped') return 'busy';
      const day = Math.floor(at / (24 * 60 * minute));
      const starts = (row.day === day ? row.starts : 0) + 1;
      const next = replaceApp(row, release.project, active(release, at, day, starts));
      Object.assign(next, { phase: 'active', day, starts, ...(startingHost && { computeAfter: at + commandGrace }) });
      if (!await store.replace(previous, next)) continue;
      if (startingHost) await compute.start();
      return 'accepted';
    }
    return 'busy';
  }

  async function shutdown(project?: string) {
    for (let attempt = 0; attempt < retries; attempt++) {
      const row = await store.read();
      if (!shared(row)) return;
      const apps = { ...row.apps };
      let changed = false;
      for (const [id, app] of Object.entries(apps)) {
        if ((project && project !== id) || app.phase === 'idle' || app.phase === 'stopping' && !app.restart) continue;
        apps[id] = app.phase === 'stopping'
          ? { ...app, restart: undefined, version: randomUUID() } : stopping(app, now());
        changed = true;
      }
      if (!changed || await store.replace(row, update(row, { apps }))) return;
    }
    throw new Error('Could not confirm application shutdown.');
  }

  async function sweep({ guest = false }: { guest?: boolean } = {}) {
    const row = await store.read();
    if (!shared(row)) return;
    const at = now();
    const apps = { ...row.apps };
    const state = await compute.state();
    let changed = false;
    for (const [id, app] of Object.entries(apps)) {
      if (app.phase === 'active' && (!isLive(app, at) || state === 'stopped' && app.readyAt !== undefined)) {
        apps[id] = stopping(app, at);
        changed = true;
      }
    }
    if (changed && !await store.replace(row, update(row, { apps }))) return;
    // Read the updated record before deciding whether to stop EC2. The same
    // version check prevents a shutdown from racing a new reservation.
    if (changed) return;
    const live = Object.values(apps).filter(app => isLive(app, at));
    if (live.length) {
      if (!guest && state === 'stopped' && at >= (row.computeAfter ?? 0)
          && live.some(app => at - app.startedAt! < bootLimit)
          && await store.replace(row, update(row, { computeAfter: at + commandGrace }))) await compute.start();
      return;
    }
    if (at < (row.computeAfter ?? 0)) return;
    const cleaning = Object.values(apps).filter(app => app.phase === 'stopping');
    if (state !== 'stopped' && cleaning.some(app => at < (app.releaseAfter ?? 0))) return;
    if (state === 'stopped') {
      if (row.phase === 'idle') return;
      for (const app of cleaning) {
        const id = app.release!.project;
        const failure = released(app);
        if (failure) apps[id] = failure;
        else delete apps[id];
      }
      await store.replace(row, update(row, { phase: 'idle', apps, computeAfter: undefined }));
      return;
    }
    if (state === 'running' || state === 'pending') {
      const fenced = await store.replace(row, update(row, { phase: 'stopping', computeAfter: at + commandGrace }));
      if (fenced && state === 'running') await compute.stop();
    }
  }

  return { activate, shutdown, sweep };
}
