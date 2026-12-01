import { readFileSync } from 'node:fs';
import { DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { EC2Client, DescribeInstancesCommand, StartInstancesCommand, StopInstancesCommand } from '@aws-sdk/client-ec2';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { createController, isLive, isSameActivation, recordReadyOrActivity } from './lease.mjs';
import { activationIdentity, catalogKey, chooseRelease, leasedRelease, legacyProject, loadReleaseCatalog, managedOriginPort, projectLabel } from './releases.mjs';
import { appPath, authorized, forward, json } from './routing.mjs';
import { aliasEntry, createVisitor, launcherPath, projectFromHost, projectStatus, redirect } from './public.mjs';
import { preferredVisitorLabels, projectLabelPattern as projectPattern, visitorUrl } from './visitor-settings.mjs';
import { appStore, canReserve, createSharedController, defaultCapacity, projectLease, setMaintenance, shared } from './shared-host.mjs';

const { TABLE, INSTANCE, PROJECT_HOST, ACTIVATE_HASH, PRIVATE_IP, PROXY_FUNCTION, PHM_MANAGED_CATALOG, PHM_PROJECT_DOMAIN, PHM_PORTFOLIO_ORIGIN } = process.env;
const ddb = new DynamoDBClient({ maxAttempts: 1 });
const ec2 = new EC2Client({ maxAttempts: 1 });
const lambda = new LambdaClient({ maxAttempts: 1 });
const send = (client, command) => client.send(command, { abortSignal: AbortSignal.timeout(3500) });
const audit = (entry) => console.info(JSON.stringify(entry));
const reportError = (event, error) => {
  const name = /^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(error?.name ?? '') ? error.name : 'UnknownError';
  console.error(JSON.stringify({ event, error: name }));
};
const key = { pk: { S: 'host' } };
const store = {
  async read() {
    const result = await send(ddb, new GetItemCommand({ TableName: TABLE, Key: key, ConsistentRead: true }));
    return result.Item ? JSON.parse(result.Item.lease.S) : undefined;
  },
  async replace(previous, next) {
    try {
      await send(ddb, new PutItemCommand({
        TableName: TABLE,
        Item: { ...key, version: { S: next.version }, lease: { S: JSON.stringify(next) } },
        ...(previous ? {
          ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' },
          ExpressionAttributeValues: { ':v': { S: previous.version } },
        } : { ConditionExpression: 'attribute_not_exists(pk)' }),
      }));
      return true;
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  },
};
const compute = {
  async state() {
    const result = await send(ec2, new DescribeInstancesCommand({ InstanceIds: [INSTANCE] }));
    return result.Reservations?.[0]?.Instances?.[0]?.State?.Name ?? 'unknown';
  },
  async start() {
    await send(ec2, new StartInstancesCommand({ InstanceIds: [INSTANCE] }));
  },
  async stop() {
    await send(ec2, new StopInstancesCommand({ InstanceIds: [INSTANCE] }));
  },
};
const sharedEnabled = process.env.PHM_SHARED_HOST === '1';
const memoryMiB = Number(process.env.PHM_HOST_MEMORY_MIB ?? defaultCapacity.memoryMiB);
if (!Number.isInteger(memoryMiB) || memoryMiB < 352 || memoryMiB > 8192) throw new Error('Invalid PHM host memory budget.');
const host = createSharedController(store, compute, { ...defaultCapacity, memoryMiB });
const legacyBusy = Symbol('shared host is busy');
const controller = createController({
  async read() {
    const row = await store.read();
    if (shared(row) && row.phase !== 'idle') throw legacyBusy;
    return row;
  },
  replace: store.replace,
}, compute, Date.now, audit);
async function activate(release) {
  try {
    return sharedEnabled && release?.contractSha256 ? await host.activate(release) : await controller.activate(release);
  } catch (error) {
    if (error === legacyBusy) return 'busy';
    throw error;
  }
}
function bundledReleaseCatalog() {
  try {
    return readFileSync(new URL('./release-catalog.json', import.meta.url), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}
const releases = loadReleaseCatalog(process.env.PHM_RELEASE_CATALOG ?? bundledReleaseCatalog());
async function currentCatalog() {
  if (PHM_MANAGED_CATALOG !== '1') return releases;
  const result = await send(ddb, new GetItemCommand({
    TableName: TABLE, Key: { pk: { S: catalogKey } }, ConsistentRead: true,
  }));
  return loadReleaseCatalog(result.Item?.catalog.S, true);
}
const launcher = readFileSync(new URL('./launcher.html', import.meta.url), 'utf8');

const visitorPage = readFileSync(new URL('./visitor.html', import.meta.url), 'utf8');
const aliasConfig = JSON.parse(process.env.PHM_PROJECT_ALIASES ?? '{}');
const aliases = new Map(Object.entries(aliasConfig));
const preferredLabels = preferredVisitorLabels(aliasConfig);
const publicUrl = (id, entry) => entry?.public ? visitorUrl(id, PHM_PROJECT_DOMAIN, preferredLabels) : undefined;
const projectHost = event => projectFromHost(event.requestContext?.domainName, PHM_PROJECT_DOMAIN);
const describeProject = (id, entry, row) => {
  const now = Date.now();
  const lease = projectLease(row, id);
  const status = projectStatus(id, entry, lease, isLive(lease, now), now);
  if (row?.maintenance && ['sleeping', 'unavailable'].includes(status.state) && !status.releasing) {
    return { project: id, state: 'maintenance' };
  }
  if (status.state === 'sleeping' && entry?.public && shared(row)) {
    if (row.phase === 'stopping') return { project: id, state: 'stopping' };
    if (!canReserve(row, entry.release)) return { project: id, state: 'capacity' };
  }
  return status;
};
const visitor = createVisitor(visitorPage, async (project, entry) => describeProject(project, entry, await store.read()),
  async project => (await currentCatalog()).get(project), activate,
  error => reportError('visitor_control_failed', error));

async function portfolioStatus(event, project) {
  const cors = event.headers?.origin === PHM_PORTFOLIO_ORIGIN && PHM_PORTFOLIO_ORIGIN
    ? { 'access-control-allow-origin': PHM_PORTFOLIO_ORIGIN } : {};
  let response;
  try {
    const ids = project ? [project] : (new URLSearchParams(event.rawQueryString).get('ids') ?? '').split(',');
    if (ids.length > 20 || !ids.every(id => projectPattern.test(id)) || new Set(ids).size !== ids.length) {
      response = json(400, { error: 'Supply 1 to 20 distinct project IDs.' });
    } else {
      const catalog = await currentCatalog();
      const row = ids.some(id => catalog.get(id)?.public) ? await store.read() : undefined;
      const statuses = ids.map(id => {
        const entry = catalog.get(id);
        return { ...describeProject(id, entry, row), url: publicUrl(id, entry) };
      });
      response = json(200, project ? statuses[0] : { projects: statuses });
    }
  } catch (error) {
    reportError('project_status_failed', error);
    response = json(503, { project, state: 'unavailable' });
  }
  return { ...response, headers: { ...response.headers, vary: 'Origin', ...cors } };
}

export async function control(event) {
  const project = projectHost(event);
  if (aliases.has(project)) return aliasEntry(event, PHM_PROJECT_DOMAIN, aliases.get(project));
  if (project) return visitor(event, project);
  if (event.requestContext.domainName !== PROJECT_HOST) return json(404, { error: 'unknown project' });
  const publicStatus = /^\/__phm\/projects\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/.exec(event.rawPath);
  if (PHM_PROJECT_DOMAIN && (publicStatus || event.rawPath === '/__phm/projects') && event.requestContext.http.method === 'GET') {
    return portfolioStatus(event, publicStatus?.[1]);
  }
  if (event.requestContext.http.method === 'GET' && event.rawPath === '/') {
    let catalog;
    try { catalog = await currentCatalog(); }
    catch (error) { reportError('catalog_failed', error); }
    const choices = catalog?.size ? [legacyProject, ...[...catalog.keys()].sort()].map(id => {
      const entry = catalog.get(id);
      const url = publicUrl(id, entry);
      return `<option value="${id}"${url ? ` data-visitor-url="${url}"` : ''}>${(entry?.displayName ?? projectLabel(id)).replaceAll('&', '&amp;')}</option>`;
    }).join('') : '';
    return {
      statusCode: 200, body: launcher.replace('<!-- application selector -->',
        choices ? `<label>Application <select id="project">${choices}</select></label>` : ''),
      headers: {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
      },
    };
  }
  if (!authorized(event, PROJECT_HOST, ACTIVATE_HASH)) return json(403, { code: 'ACTIVATION_DENIED', error: 'activation denied' });
  try {
    if (event.rawPath === '/__phm/maintenance') {
      const mode = event.headers?.['x-phm-maintenance'];
      if (!['pause', 'resume'].includes(mode)) return json(400, { error: 'choose pause or resume' });
      await setMaintenance(store, mode === 'pause');
      return json(200, { maintenance: mode === 'pause' });
    }
    if (event.rawPath === '/__phm/stop') {
      const project = event.headers?.['x-phm-project'];
      const row = await store.read();
      if (shared(row)) await host.shutdown(project);
      else if (!project || project === (row?.release?.project ?? legacyProject)) {
        await controller.shutdown();
      }
      return json(202, { state: 'stopping' });
    }
    if (event.rawPath === '/__phm/start') {
      const project = event.headers?.['x-phm-project'];
      const target = chooseRelease(project === undefined || project === legacyProject ? releases : await currentCatalog(), project);
      if (!target) return json(404, { code: 'APPLICATION_UNAVAILABLE', error: 'application unavailable' });
      const restart = event.headers?.['x-phm-restart'] === '1';
      if (restart && (!sharedEnabled || !target.release?.contractSha256)) {
        return json(409, { state: 'busy' });
      }
      const result = restart ? await host.activate(target.release, true) : await activate(target.release);
      return json(result === 'accepted' ? 202 : 409, { state: result });
    }
    return json(404, { error: 'not found' });
  } catch (error) {
    reportError('control_failed', error);
    return json(503, { code: 'STATE_UNCERTAIN', error: 'state uncertain; check status before retrying' });
  }
}

export async function sweep() {
  try {
    if (shared(await store.read())) return await host.sweep();
    await controller.sweep(async (version) => {
      await send(lambda, new InvokeCommand({
        FunctionName: PROXY_FUNCTION,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify({ readinessVersion: version })),
      }));
    });
  } catch (error) {
    if (error === legacyBusy) return;
    reportError('sweep_failed', error);
    throw error;
  }
}

const waiting = (lease) => !isLive(lease, Date.now())
  ? lease?.phase === 'stopping' ? 'stopping' : 'offline'
  : lease.lastActivity === undefined ? 'starting' : 'unavailable';
const readyStatus = (release) => json(200, { state: 'ready', ...(release && { project: projectLabel(release.project) }) });

export async function proxy(event) {
  // API Gateway always supplies a requestContext. Its HTTP body is never an internal event.
  const scheduled = !event.requestContext && typeof event.readinessVersion === 'string';
  const project = scheduled ? undefined : projectHost(event);
  if (!scheduled && !project && event.requestContext?.domainName !== PROJECT_HOST) return json(404, { error: 'unknown project' });
  if (project && event.rawPath === '/__phm/status') return json(404, { error: 'not found' });
  const status = !scheduled && event.rawPath === '/__phm/status' && event.requestContext.http.method === 'GET';
  const logs = !scheduled && event.rawPath === '/__phm/logs';
  if (logs && (!sharedEnabled || project || !authorized(event, PROJECT_HOST, ACTIVATE_HASH))) {
    return json(403, { code: 'ACTIVATION_DENIED', error: 'activation denied' });
  }
  const logProject = logs ? event.headers?.['x-phm-project'] : undefined;
  if (logs && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(logProject ?? '')) {
    return json(404, { error: 'application unavailable' });
  }
  try {
    const [row, catalog] = await Promise.all([store.read(), project ? currentCatalog() : undefined]);
    const selected = project ?? logProject ?? (status && new URLSearchParams(event.rawQueryString).get('project') || undefined);
    const lease = projectLease(row, selected);
    if (logs && (!shared(row) || !isLive(lease, Date.now()) || lease.lastActivity === undefined)) {
      return json(409, { error: 'application output unavailable' });
    }
    const entry = project && catalog?.get(project);
    if (project) {
      const result = describeProject(project, entry || undefined, row);
      const readOnly = ['GET', 'HEAD'].includes(event.requestContext.http.method);
      if (!readOnly && event.headers?.origin !== 'https://' + event.requestContext.domainName) {
        return json(403, { error: 'same-origin request required' });
      }
      if (result.state !== 'online') {
        if (result.state === 'not_published') return json(404, result);
        if (event.requestContext.http.method === 'GET' && appPath(event.rawPath)
            && event.headers?.['sec-fetch-mode'] === 'navigate' && event.headers?.['sec-fetch-dest'] === 'document') {
          return redirect(launcherPath(event.rawPath, event.rawQueryString));
        }
        return json(503, { ...result, launcher: '/' });
      }
    }
    if (scheduled && (!isLive(lease, Date.now()) || lease.version !== event.readinessVersion
        || lease.lastActivity !== undefined)) return;
    if (!isLive(lease, Date.now())) {
      return status ? json(200, { state: waiting(lease) })
        : json(503, { error: 'offline', launcher: '/' });
    }
    const target = leasedRelease(releases, lease.release);
    if (!target) {
      return scheduled ? undefined
        : status ? json(200, { state: 'unavailable' }) : json(503, { error: 'application unavailable' });
    }
    const origin = target.origin && {
      ...target.origin, identity: activationIdentity(target.origin.identity, lease.activation),
      ...(project && { originHost: PROJECT_HOST, appHost: event.requestContext.domainName, browserCache: entry?.browserCache }),
    };
    const port = target.release?.contractSha256 ? managedOriginPort : 8080;
    const sessionProject = project ?? lease.release?.project;
    const app = shared(row) ? appStore(store, sessionProject) : store;
    if (logs) {
      const result = await forward({
        requestContext: { domainName: PROJECT_HOST, http: { method: 'GET' } }, rawPath: '/__logs',
      }, PRIVATE_IP, port, undefined, origin);
      return isSameActivation(await app.read(), lease, Date.now())
        ? result : json(409, { error: 'application output unavailable' });
    }
    if (scheduled || status) {
      let reason = 'unexpected_http_status';
      const response = await forward({
        requestContext: { domainName: PROJECT_HOST, http: { method: 'GET' } }, rawPath: '/__ready',
      }, PRIVATE_IP, port, (failure) => { reason = failure; }, origin);
      if (response.statusCode !== 200) {
        if (scheduled) audit({ event: 'readiness_failed', status: response.statusCode, reason });
        return scheduled ? undefined : json(200, { state: waiting(lease) });
      }
      if (!await recordReadyOrActivity(app, lease, Date.now(), false)) {
        if (scheduled) {
          audit({ event: 'readiness_write_skipped', reason: 'lease_changed_or_expired' });
          return;
        }
        const current = await app.read();
        const ready = isSameActivation(current, lease, Date.now()) && current?.lastActivity !== undefined;
        return ready ? readyStatus(target.release) : json(200, { state: waiting(current) });
      }
      if (target.origin && !isSameActivation(await app.read(), lease, Date.now())) {
        return scheduled ? undefined : json(200, { state: 'unavailable' });
      }
      if (lease.lastActivity === undefined) audit({ event: 'readiness_recorded', source: scheduled ? 'sweep' : 'status' });
      return scheduled ? undefined : readyStatus(target.release);
    }
    if (lease.lastActivity === undefined) return json(503, { state: 'starting', launcher: '/' });
    const response = await forward(event, PRIVATE_IP, port,
      reason => audit({ event: 'app_origin_failure', reason, ...(project && { project }), requestId: event.requestContext.requestId }),
      origin);
    if (target.origin && !isSameActivation(await app.read(), lease, Date.now())) {
      return json(503, { error: 'application unavailable' });
    }
    if (response.statusCode >= 200 && response.statusCode < 400) {
      await recordReadyOrActivity(app, lease, Date.now(), true);
    }
    return response;
  } catch (error) {
    reportError(scheduled ? 'readiness_probe_failed' : 'proxy_failed', error);
    if (scheduled) throw error;
    return json(503, { error: 'state temporarily unavailable' });
  }
}
