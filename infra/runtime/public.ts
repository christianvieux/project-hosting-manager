import type { Lease } from './lease.ts';
import { projectLabel, type ManagedTarget, type Release } from './releases.ts';
import type { ActivationResult } from './shared-host.ts';
import { appPath, json, type GatewayEvent } from './routing.ts';

import { projectLabelPattern as projectPattern } from '../../src/visitor-settings.ts';
const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
<rect width="24" height="24" rx="6" fill="#3554cf"/>
<path d="M6 7h12v10H6zM9 11l2 2-2 2m4 0h2" fill="none" stroke="white" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
const iconUrl = 'data:image/svg+xml,' + encodeURIComponent(icon);

export function projectFromHost(host: string | undefined, domain: string | undefined) {
  if (!host || !domain || !host.endsWith('.' + domain)) return;
  const id = host.slice(0, -domain.length - 1);
  return projectPattern.test(id) ? id : undefined;
}

export function visitorLaunch(event: GatewayEvent, origin = 'https://' + event.requestContext.domainName) {
  return event.requestContext.http.method === 'POST'
    && event.rawPath === '/__phm/launch'
    && event.headers?.origin === origin
    && event.headers?.['sec-fetch-site'] === 'same-origin'
    && event.headers?.['x-phm-launch'] === '1';
}

export function projectStatus(project: string, target: ManagedTarget | undefined, lease: Lease | undefined, live: boolean, at = Date.now()) {
  if (!target?.public) return { project, state: 'not_published' };
  const { contractSha256, archiveSha256 } = target.release;
  const matching = lease?.release?.project === project
    && lease.release.contractSha256 === contractSha256 && lease.release.archiveSha256 === archiveSha256;
  const failure = lease?.failure?.project === project && lease.failure.contractSha256 === contractSha256 ? lease.failure : undefined;
  if (lease && lease.phase !== 'idle') {
    if (!matching) return { project, state: 'busy' };
    if (lease.phase === 'stopping') return failure
      ? { project, state: 'unavailable', reason: failure.timeout ? 'startup_timeout' : 'startup_failed', releasing: true }
      : { project, state: 'stopping' };
    const timing = lease.startedAt === undefined ? {} : { startedAt: lease.startedAt, asOf: at };
    if (live) return lease.lastActivity === undefined
      ? { project, state: 'starting', stage: lease.progress ?? 'compute', ...timing }
      : { project, state: 'online', ...timing, readyAt: lease.readyAt };
    if (lease.progress === 'failed') return { project, state: 'unavailable', reason: 'startup_failed', releasing: true, ...timing };
    if (lease.lastActivity !== undefined) return { project, state: 'stopping' };
    return { project, state: 'unavailable', reason: 'startup_timeout', releasing: true, ...timing };
  }
  if (failure) return { project, state: 'unavailable', reason: failure.timeout ? 'startup_timeout' : 'startup_failed' };
  return { project, state: 'sleeping' };
}

function destination(value: string) {
  const path = value.split('?', 1)[0]!;
  return path.length <= 512 && appPath(path) && /^[!-~]+$/.test(value) && !value.includes('#')
    ? value : undefined;
}

function withQuery(path: string, query?: string) {
  return destination(query ? path + '?' + query : path);
}

function launcherPath(target: string) {
  return target === '/app' ? '/' : '/?return=' + encodeURIComponent(target);
}

export function unavailableApplication(event: GatewayEvent, status: ReturnType<typeof projectStatus>) {
  if (status.state === 'not_published') return json(404, status);
  if (event.requestContext.http.method === 'GET' && event.headers?.['sec-fetch-mode'] === 'navigate'
      && event.headers?.['sec-fetch-dest'] === 'document') {
    const target = withQuery(event.rawPath, event.rawQueryString);
    if (target) return redirect(launcherPath(target));
  }
  return json(503, { ...status, launcher: '/' });
}

export function createVisitor(page: string, readStatus: (project: string, target: ManagedTarget) => Promise<ReturnType<typeof projectStatus>>,
  readTarget: (project: string) => Promise<ManagedTarget | undefined>,
  activate: (release: Release) => Promise<ActivationResult>,
  reportError: (error: unknown) => void, previewOrigin?: string) {
  const template = page.replace('<!-- icon -->', iconUrl);
  return async (event: GatewayEvent, project: string) => {
    const { http: { method } } = event.requestContext;
    const path = event.rawPath;
    const view = method === 'GET' && (path === '/' || path === '/__phm/project' || path === '/favicon.ico');
    const launch = visitorLaunch(event, previewOrigin);
    if ((!view && !launch) || !projectPattern.test(project)) {
      return json(path === '/__phm/launch' ? 403 : 404, { error: 'not available' });
    }
    try {
      const entry = await readTarget(project);
      if (!entry?.public) {
        return json(path === '/__phm/project' ? 200 : 404, { project, state: 'not_published' });
      }
      if (path === '/favicon.ico') {
        return { statusCode: 200, body: icon, headers: {
          'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=3600',
          'x-content-type-options': 'nosniff',
        } };
      }
      if (launch) {
        const result = await activate(entry.release);
        return json(result === 'accepted' ? 202 : 409, { project, state: result === 'accepted' ? 'starting' : result,
          ...(result === 'accepted' && { stage: 'compute' }) });
      }
      const status = await readStatus(project, entry);
      if (path !== '/') return json(200, status);
      const requested = new URLSearchParams(event.rawQueryString).get('return');
      const target = (requested === null ? withQuery('/app', event.rawQueryString) : destination(requested)) ?? '/app';
      if (status.state === 'online') return redirect(target);
      const name = (entry.displayName ?? projectLabel(project)).replaceAll('&', '&amp;');
      return { statusCode: 200, body: template.replaceAll('<!-- project -->', name)
        .replace('{"state":"checking"}', () => JSON.stringify({ ...status, destination: target }).replaceAll('<', '\\u003c')),
      headers: {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
      } };
    } catch (error) {
      reportError(error);
      return json(503, { project, state: 'unavailable' });
    }
  };
}

export const redirect = (location: string) => ({ statusCode: 302, headers: { location, 'cache-control': 'no-store' }, body: '' });

export function aliasEntry(event: GatewayEvent, domain: string, alias: { project: string; paths?: Record<string, string> }) {
  const { rawPath, rawQueryString, requestContext: { http: { method } } } = event;
  const application = appPath(rawPath);
  const path = application ? rawPath : alias.paths?.[rawPath] ?? (rawPath === '/' ? '/app' : undefined);
  if (!(method === 'GET' || (application && method === 'HEAD')) || !path || !appPath(path) || !projectPattern.test(alias.project)) {
    return json(404, { error: 'not available' });
  }
  const target = withQuery(path, rawQueryString);
  if (application && !target) return json(404, { error: 'not available' });
  // The canonical origin owns cookies and decides whether a request needs the launcher.
  return redirect('https://' + alias.project + '.' + domain + (application ? target : launcherPath(target ?? '/app')));
}
