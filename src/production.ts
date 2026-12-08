import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDirectory } from './paths.ts';
import { preferredVisitorLabels, visitorUrl } from './visitor-settings.ts';
import { awsEnvironment } from './artifacts.ts';
import { CommandError, OperationError, runCommand } from './command.ts';
import { idPattern, shaPattern } from './catalog.ts';
import { readRuntimeRow } from './publication.ts';
import { lifecycleDeadline } from './lifecycle.ts';
import { bootLimit, isLive, leaseLimits, type Lease } from '../infra/runtime/lease.ts';
import { catalogKey, legacyProject, loadReleaseCatalog } from '../infra/runtime/releases.ts';
import { availableCapacity, shared, type HostRow } from '../infra/runtime/shared-host.ts';
export type ProductionSettings = {
  profile: string; table: string; instance: string; launcher: string; projectDomain: string;
};

export function launcherOrigin(value: string) {
  const url = URL.parse(value);
  if (!url || !/^https:\/\/[a-z0-9.-]+\/?$/.test(value)
      || !/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(url.hostname)) {
    throw new OperationError(400, 'Enter the launcher HTTPS origin with a valid DNS name.');
  }
  return url.origin;
}

export async function checkedAws(args: string[]) {
  try {
    const output = await runCommand('aws', [...args, '--output', 'json', '--no-cli-pager', '--no-cli-auto-prompt',
      '--cli-connect-timeout', '5', '--cli-read-timeout', '8'], { ...awsEnvironment(), AWS_MAX_ATTEMPTS: '1' }, AbortSignal.timeout(15_000));
    return JSON.parse(output);
  } catch (error) {
    const detail = error instanceof CommandError ? error.detail : '';
    if (/expired|re.?login|sso session|aws sso login|invalidclienttokenid|invalid_grant/i.test(detail)) {
      throw new OperationError(503, 'AWS session expired or is invalid. Sign in to the selected AWS CLI profile and retry.');
    }
    if (/accessdenied|not authorized|unauthorizedoperation|forbidden/i.test(detail)) {
      throw new OperationError(403, 'The AWS profile lacks permission for this operation. Ask the PHM operator for scoped access.');
    }
    if (/config profile|unable to locate credentials/i.test(detail)) {
      throw new OperationError(503, 'AWS CLI could not load credentials for the selected profile.');
    }
    if (error instanceof Error && /ENOENT/.test(error.message)) throw new OperationError(503, 'Install AWS CLI v2 and select a profile.');
    throw new OperationError(503, 'AWS could not be reached or returned an unexpected response. Check the network, profile, region, and resource names.');
  }
}

function viewLease(lease: Lease, now: number) {
  if (!['idle', 'active', 'stopping'].includes(lease.phase) || !Number.isSafeInteger(lease.day)
      || !Number.isSafeInteger(lease.starts) || lease.starts < 0) throw new Error('Invalid lease.');
  const timestamps = [lease.startedAt, lease.lastActivity, lease.releaseAfter];
  if (timestamps.some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) {
    throw new Error('Invalid lease timestamps.');
  }
  const deadline = lease.startedAt === undefined ? undefined
    : Math.min(now + lifecycleDeadline(leaseLimits(lease), lease.startedAt, lease.lastActivity, now).remainingMs,
      lease.lastActivity === undefined ? lease.startedAt + bootLimit : Infinity);
  return {
    phase: lease.phase,
    project: lease.phase === 'idle' ? undefined : lease.release && idPattern.test(lease.release.project)
      ? lease.release.project : legacyProject,
    fingerprint: lease.release?.contractSha256 && shaPattern.test(lease.release.contractSha256)
      ? lease.release.contractSha256 : undefined,
    startedAt: lease.startedAt, lastActivity: lease.lastActivity,
    deadline: lease.releaseAfter ?? deadline, ready: isLive(lease, now) && lease.lastActivity !== undefined,
    stage: lease.phase === 'active' && (lease.lastActivity === undefined || lease.progress === 'failed')
      ? lease.progress ?? 'compute' : undefined,
    failure: lease.failure?.project && idPattern.test(lease.failure.project) ? lease.failure.project : undefined,
  };
}

export function viewHost(raw: string | undefined, now: number) {
  if (raw === undefined) return { phase: 'idle', ready: false, maintenance: false };
  const row: HostRow = JSON.parse(raw);
  if (!shared(row)) return { ...viewLease(row, now), maintenance: row.maintenance === true };
  const applications = Object.entries(row.apps).map(([id, app]) => {
    if (!idPattern.test(id)) throw new Error('Invalid application session.');
    return { ...viewLease(app, now), project: id, restart: Boolean(app.restart) };
  }).sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || a.project.localeCompare(b.project));
  return { phase: row.phase, maintenance: row.maintenance === true, ready: applications.some(app => app.ready), applications,
    capacity: { total: row.capacity, available: availableCapacity(row) }, starts: row.starts };
}

export function production(settings: ProductionSettings, trustedLauncher: string, run = checkedAws, request = fetch,
  activationFile = process.env.PHM_ACTIVATION_TOKEN_FILE) {
  let creditCheck: { checkedAt: number; result: Promise<{ balance: number; at: number } | undefined> } | undefined;
  async function activationToken() {
    if (!activationFile || !trustedLauncher) throw new OperationError(400,
      'Pair the launcher HTTPS origin and private activation token file in AWS Settings, or set both launch environment overrides. Restart the Console.');
    const unsafe = 'The activation token path must point to an owner-only regular file. Check the path and permissions in AWS Settings.';
    const file = await open(activationFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(() => { throw new OperationError(400, unsafe); });
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > 66) {
        throw new OperationError(400, unsafe);
      }
      const bytes = Buffer.alloc(67);
      const { bytesRead } = await file.read(bytes);
      const token = bytes.subarray(0, bytesRead).toString('utf8').trim();
      if (bytesRead > 66 || !/^[a-f0-9]{64}$/.test(token)) throw new OperationError(400, 'The configured activation token file is invalid.');
      return token;
    } finally { await file.close(); }
  }
  const invoke = (args: string[]) => run([...args, '--profile', settings.profile]);
  const identity = async () => {
    if (!settings.profile) throw new OperationError(400, 'Select an AWS CLI profile in Settings and restart the Console.');
    const result = await invoke(['sts', 'get-caller-identity']);
    if (!result?.Account || !result.Arn) throw new OperationError(503, 'AWS identity could not be confirmed.');
    return 'Authenticated';
  };
  async function read<T>(operation: () => Promise<T>) {
    try { return { value: await operation() }; }
    catch (error) {
      return { error: error instanceof OperationError ? error.message : 'AWS returned invalid PHM data. Check the installed controller and table.' };
    }
  }
  const catalogEntries = async () => {
    const { item } = await readRuntimeRow(catalogKey, invoke);
    const entries = loadReleaseCatalog(item?.catalog.S, true);
    let labels = new Map<string, string>();
    if (settings.projectDomain && [...entries.values()].some(entry => entry.public)) {
      // The Console and Terraform use the same installation input without another cloud request.
      const file = join(dataDirectory(), 'public-projects.tfvars.json');
      const config = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '{}';
        throw error;
      });
      labels = preferredVisitorLabels(JSON.parse(config).project_aliases ?? {});
    }
    return [...entries].map(([id, target]) => ({
      ...target.release, id, displayName: target.displayName, public: target.public === true,
      url: target.public ? visitorUrl(id, settings.projectDomain, labels) : undefined,
    }));
  };
  async function catalogAccess() {
    await identity();
    if (!settings.table) throw new OperationError(400, 'Set the lease table in AWS Settings and restart the Console.');
    return catalogEntries();
  }

  async function assertUnpublished(id: string) {
    const catalog = await catalogAccess();
    if (catalog.some(entry => entry.id === id)) {
      throw new OperationError(409, 'Unpublish this application in AWS before removing its local registration.');
    }
    const { item } = await readRuntimeRow('host', invoke);
    const host = viewHost(item?.lease.S, Date.now());
    const active = 'applications' in host ? host.applications?.some(app => app.project === id && app.phase !== 'idle')
      : 'project' in host && host.project === id;
    if (active) {
      throw new OperationError(409, 'Stop the production session and wait for its lease to clear before removal.');
    }
  }

  function creditBalance(now: number) {
    if (creditCheck && now - creditCheck.checkedAt < 60_000) return creditCheck.result;
    const result = invoke(['cloudwatch', 'get-metric-statistics', '--namespace', 'AWS/EC2', '--metric-name', 'CPUCreditBalance',
      '--dimensions', 'Name=InstanceId,Value=' + settings.instance, '--statistics', 'Average', '--period', '300',
      '--start-time', new Date(now - 15 * 60_000).toISOString(), '--end-time', new Date(now).toISOString()])
      .then(value => {
        const points: { balance: number; at: number }[] = Array.isArray(value?.Datapoints)
          ? value.Datapoints.flatMap((point: { Average?: number; Timestamp?: string }) => {
            const at = Date.parse(point?.Timestamp ?? '');
            const balance = point?.Average;
            return typeof balance === 'number' && Number.isFinite(balance) && balance >= 0 && Number.isFinite(at)
              ? [{ balance, at }] : [];
          }) : [];
        return points.sort((a, b) => b.at - a.at)[0];
      }).catch(() => undefined);
    creditCheck = { checkedAt: now, result };
    return result;
  }

  async function status() {
    const checkedAt = Date.now();
    const unavailable = (message: string) => ({ unavailable: message });
    if (!settings.profile) return { checkedAt,
      connection: unavailable('Select an AWS CLI profile in Settings and restart the Console.'), configured: false };
    const connection = await read(identity);
    if (!connection.value) return { checkedAt, connection, configured: false };
    const setting = (label: string) => unavailable('Set the ' + label + ' in Settings and restart the Console.');
    const [catalog, lease, host, controlAccess] = await Promise.all([
      settings.table ? read(catalogEntries) : setting('lease table'),
      settings.table ? read(async () => {
        const { item } = await readRuntimeRow('host', invoke);
        return viewHost(item?.lease.S, Date.now());
      }) : setting('lease table'),
      settings.instance ? read(async () => {
        const value = await invoke(['ec2', 'describe-instances', '--instance-ids', settings.instance]);
        const state = value?.Reservations?.[0]?.Instances?.[0]?.State?.Name;
        if (!['pending', 'running', 'shutting-down', 'terminated', 'stopping', 'stopped'].includes(state)) throw new Error();
        return state as string;
      }) : setting('EC2 instance ID'),
      read(async () => { await activationToken(); return true; }),
    ]);
    const credits = 'value' in host && host.value === 'running' ? await creditBalance(checkedAt) : undefined;
    return { checkedAt, connection, catalog, lease, host, credits, configured: Boolean(controlAccess.value),
      controlError: controlAccess.error, launcher: settings.launcher };
  }
  async function control(operation: 'start' | 'stop' | 'restart' | 'logs' | 'pause' | 'resume', id?: string) {
    await identity();
    const maintenance = operation === 'pause' || operation === 'resume';
    if (!maintenance && operation !== 'stop' && !id || id !== undefined && !idPattern.test(id)) {
      throw new OperationError(400, 'Choose a valid application ID.');
    }
    const token = await activationToken();
    const origin = launcherOrigin(trustedLauncher);
    if (operation === 'restart' || operation === 'stop' && id || operation === 'logs') {
      const { item } = await readRuntimeRow('host', invoke);
      if (!shared(item ? JSON.parse(item.lease.S) : undefined)) {
        throw new OperationError(409, 'Application-scoped operations require the shared production runtime.');
      }
    }
    const response = await request(origin + '/__phm/' + (maintenance ? 'maintenance' : operation === 'restart' ? 'start' : operation), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { origin, 'x-phm-activation': token, ...(id && { 'x-phm-project': id }),
        ...(operation === 'restart' && { 'x-phm-restart': '1' }), ...(maintenance && { 'x-phm-maintenance': operation }) },
    }).catch(() => { throw new OperationError(503, 'The launcher response was unconfirmed. Refresh production status before retrying.'); });
    if (operation === 'logs' && response.ok) return (await response.text()).slice(-8192);
    if (maintenance && response.status === 200) {
      const result = await response.json().catch(() => undefined);
      if (result?.maintenance === (operation === 'pause')) return operation === 'pause'
        ? 'Maintenance enabled. New activations are paused and queued restarts were canceled.'
        : 'Maintenance ended. New activations are allowed.';
      throw new OperationError(503, 'The maintenance response was unconfirmed. Check production status.');
    }
    const outcome = response.status === 409 ? await response.json().catch(() => undefined) : undefined;
    if (response.status !== 409) await response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new OperationError(429,
      'The launcher is throttling requests. Wait briefly and check production status before retrying.');
    if (operation === 'logs' && response.status === 409) throw new OperationError(409,
      'Application output is unavailable. Check the recorded startup stage or the managed host journal.');
    if (response.status === 202) return operation === 'start' ? 'Activation accepted. Refresh production to check readiness.'
      : operation === 'restart' ? 'Restart accepted. The selected release starts after cleanup.'
        : id ? 'Application shutdown accepted.' : 'Shutdown requested for all production sessions.';
    if (response.status === 409 && outcome?.state === 'maintenance') throw new OperationError(409,
      'Production activations are paused. Resume activations from AWS Applications when maintenance is complete.');
    if (response.status === 409) throw new OperationError(409, outcome?.state === 'capacity'
      ? 'The shared host has insufficient capacity for this release.' : 'The application or shared host is busy. Check production status.');
    if (response.status === 403) throw new OperationError(403, 'The launcher denied the activation token. Check the configured file and launcher.');
    if (response.status === 404) throw new OperationError(404, 'The launcher could not find this published application.');
    throw new OperationError(503, 'The launcher response was unconfirmed. Refresh production status before retrying.');
  }
  return { status, identity, catalogAccess, assertUnpublished, control };
}
