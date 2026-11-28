import type { Lease } from './lease.ts';
import type { ManagedTarget } from './releases.ts';
import type { GatewayEvent } from './routing.ts';

const projectPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function projectFromHost(host: string | undefined, domain: string | undefined) {
  if (!host || !domain || !host.endsWith('.' + domain)) return;
  const id = host.slice(0, -domain.length - 1);
  return projectPattern.test(id) ? id : undefined;
}

export function visitorLaunch(event: GatewayEvent) {
  return event.requestContext.http.method === 'POST'
    && event.rawPath === '/__phm/launch'
    && event.headers?.origin === 'https://' + event.requestContext.domainName
    && event.headers?.['sec-fetch-site'] === 'same-origin'
    && event.headers?.['x-phm-launch'] === '1';
}

export function projectStatus(project: string, target: ManagedTarget | undefined, lease: Lease | undefined, live: boolean) {
  if (!target?.public) return { project, state: 'not_published' };
  const { contractSha256, archiveSha256 } = target.release;
  const matching = lease?.release?.project === project
    && lease.release.contractSha256 === contractSha256 && lease.release.archiveSha256 === archiveSha256;
  if (lease && lease.phase !== 'idle') {
    if (!matching) return { project, state: 'busy' };
    if (lease.phase === 'stopping') return { project, state: 'stopping' };
    if (live) return lease.lastActivity === undefined
      ? { project, state: 'starting', stage: lease.progress ?? 'compute' } : { project, state: 'online' };
    if (lease.progress === 'failed') return { project, state: 'unavailable', reason: 'startup_failed', releasing: true };
    if (lease.lastActivity !== undefined) return { project, state: 'stopping' };
    return { project, state: 'unavailable', reason: 'startup_failed', releasing: true };
  }
  if (lease?.failure?.project === project && lease.failure.contractSha256 === contractSha256) {
    return { project, state: 'unavailable', reason: 'startup_failed' };
  }
  return { project, state: 'sleeping' };
}
