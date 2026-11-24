import { readFileSync } from 'node:fs';
import { DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { EC2Client, DescribeInstancesCommand, StartInstancesCommand, StopInstancesCommand } from '@aws-sdk/client-ec2';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { createController, isLive, isSameActivation, recordReadyOrActivity } from './lease.mjs';
import { activationIdentity, catalogKey, chooseRelease, leasedRelease, legacyProject, loadReleaseCatalog, managedOriginPort } from './releases.mjs';
import { authorized, forward, json } from './routing.mjs';
import { projectFromHost, projectStatus, visitorLaunch } from './public.mjs';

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
const controller = createController(store, compute, Date.now, audit);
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
const label = (id) => id.split(/-+/).map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');
const launcher = readFileSync(new URL('./launcher.html', import.meta.url), 'utf8');

const visitorPage = readFileSync(new URL('./visitor.html', import.meta.url), 'utf8');
const projectHost = event => projectFromHost(event.requestContext?.domainName, PHM_PROJECT_DOMAIN);
const describeProject = (id, entry, lease) => projectStatus(id, entry, lease, isLive(lease, Date.now()));
const redirect = location => ({ statusCode: 302, headers: { location, 'cache-control': 'no-store' }, body: '' });

async function portfolioStatus(event, project) {
  const cors = event.headers?.origin === PHM_PORTFOLIO_ORIGIN && PHM_PORTFOLIO_ORIGIN
    ? { 'access-control-allow-origin': PHM_PORTFOLIO_ORIGIN } : {};
  let response;
  try {
    const catalog = await currentCatalog();
    const entry = catalog.get(project);
    response = json(200, describeProject(project, entry, entry?.public ? await store.read() : undefined));
  } catch (error) {
    reportError('project_status_failed', error);
    response = json(503, { project, state: 'unavailable' });
  }
  return { ...response, headers: { ...response.headers, vary: 'Origin', ...cors } };
}

async function visitor(event, project) {
  const { http: { method } } = event.requestContext;
  const path = event.rawPath;
  const view = method === 'GET' && (path === '/' || path === '/__phm/project');
  const launch = visitorLaunch(event);
  if (!view && !launch) return json(path === '/__phm/launch' ? 403 : 404, { error: 'not available' });
  try {
    const entry = (await currentCatalog()).get(project);
    if (!entry?.public) {
      return json(path === '/__phm/project' ? 200 : 404, { project, state: 'not_published' });
    }
    if (launch) {
      const result = await controller.activate(entry.release);
      if (result === 'daily limit') return json(429, { project, state: 'unavailable', reason: 'daily_limit' });
      return json(result === 'accepted' ? 202 : 409,
        { project, state: result === 'accepted' ? 'starting' : 'busy' });
    }
    const status = describeProject(project, entry, await store.read());
    if (path !== '/') return json(200, status);
    if (status.state === 'online') return redirect('/app');
    return { statusCode: 200, body: visitorPage.replaceAll('<!-- project -->', label(project)),
      headers: {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
      } };
  } catch (error) {
    reportError('visitor_control_failed', error);
    return json(503, { project, state: 'unavailable' });
  }
}

export async function control(event) {
  const project = projectHost(event);
  if (project) return visitor(event, project);
  if (event.requestContext.domainName !== PROJECT_HOST) return json(404, { error: 'unknown project' });
  const publicStatus = /^\/__phm\/projects\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/.exec(event.rawPath);
  if (PHM_PROJECT_DOMAIN && publicStatus && event.requestContext.http.method === 'GET') {
    return portfolioStatus(event, publicStatus[1]);
  }
  if (event.requestContext.http.method === 'GET' && event.rawPath === '/') {
    let catalog;
    try { catalog = await currentCatalog(); }
    catch (error) { reportError('catalog_failed', error); }
    const choices = catalog?.size ? [legacyProject, ...[...catalog.keys()].sort()].map(id =>
      `<option value="${id}">${label(id)}</option>`).join('') : '';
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
    if (event.rawPath === '/__phm/stop') {
      await controller.shutdown();
      return json(202, { state: 'stopping' });
    }
    if (event.rawPath === '/__phm/start') {
      const project = event.headers?.['x-phm-project'];
      const target = chooseRelease(project === undefined || project === legacyProject ? releases : await currentCatalog(), project);
      if (!target) return json(404, { code: 'APPLICATION_UNAVAILABLE', error: 'application unavailable' });
      const result = await controller.activate(target.release);
      if (result === 'daily limit') {
        return json(429, { code: 'DAILY_START_LIMIT', error: 'Daily startup limit reached. Try again after midnight UTC.' });
      }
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
    await controller.sweep(async (version) => {
      await send(lambda, new InvokeCommand({
        FunctionName: PROXY_FUNCTION,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify({ readinessVersion: version })),
      }));
    });
  } catch (error) {
    reportError('sweep_failed', error);
    throw error;
  }
}

const waiting = (lease) => !isLive(lease, Date.now())
  ? lease?.phase === 'stopping' ? 'stopping' : 'offline'
  : lease.lastActivity === undefined ? 'starting' : 'unavailable';
const readyStatus = (release) => json(200, { state: 'ready', ...(release && { project: label(release.project) }) });

export async function proxy(event) {
  // API Gateway always supplies a requestContext. Its HTTP body is never an internal event.
  const scheduled = !event.requestContext && typeof event.readinessVersion === 'string';
  const project = scheduled ? undefined : projectHost(event);
  if (!scheduled && !project && event.requestContext?.domainName !== PROJECT_HOST) return json(404, { error: 'unknown project' });
  if (project && event.rawPath === '/__phm/status') return json(404, { error: 'not found' });
  const status = !scheduled && event.rawPath === '/__phm/status' && event.requestContext.http.method === 'GET';
  try {
    const lease = await store.read();
    if (project) {
      const entry = (await currentCatalog()).get(project);
      const result = describeProject(project, entry, lease);
      const readOnly = ['GET', 'HEAD'].includes(event.requestContext.http.method);
      if (!readOnly && event.headers?.origin !== 'https://' + event.requestContext.domainName) {
        return json(403, { error: 'same-origin request required' });
      }
      if (result.state !== 'online') {
        if (result.state === 'not_published') return json(404, result);
        return readOnly ? redirect('/') : json(503, result);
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
      ...(project && { originHost: PROJECT_HOST }),
    };
    const port = target.release?.contractSha256 ? managedOriginPort : 8080;
    if (scheduled || status) {
      let reason = 'unexpected_http_status';
      const response = await forward({
        requestContext: { domainName: PROJECT_HOST, http: { method: 'GET' } }, rawPath: '/__ready',
      }, PRIVATE_IP, port, (failure) => { reason = failure; }, origin);
      if (response.statusCode !== 200) {
        if (scheduled) audit({ event: 'readiness_failed', status: response.statusCode, reason });
        return scheduled ? undefined : json(200, { state: waiting(lease) });
      }
      if (!await recordReadyOrActivity(store, lease, Date.now(), false)) {
        if (scheduled) {
          audit({ event: 'readiness_write_skipped', reason: 'lease_changed_or_expired' });
          return;
        }
        const current = await store.read();
        const ready = isSameActivation(current, lease, Date.now()) && current?.lastActivity !== undefined;
        return ready ? readyStatus(target.release) : json(200, { state: waiting(current) });
      }
      if (target.origin && !isSameActivation(await store.read(), lease, Date.now())) {
        return scheduled ? undefined : json(200, { state: 'unavailable' });
      }
      if (lease.lastActivity === undefined) audit({ event: 'readiness_recorded', source: scheduled ? 'sweep' : 'status' });
      return scheduled ? undefined : readyStatus(target.release);
    }
    if (lease.lastActivity === undefined) return json(503, { state: 'starting', launcher: '/' });
    const response = await forward(event, PRIVATE_IP, port, undefined, origin);
    if (target.origin && !isSameActivation(await store.read(), lease, Date.now())) {
      return json(503, { error: 'application unavailable' });
    }
    if (response.statusCode >= 200 && response.statusCode < 400) {
      await recordReadyOrActivity(store, lease, Date.now(), true);
    }
    return response;
  } catch (error) {
    reportError(scheduled ? 'readiness_probe_failed' : 'proxy_failed', error);
    if (scheduled) throw error;
    return json(503, { error: 'state temporarily unavailable' });
  }
}
