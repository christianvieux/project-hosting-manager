import { lstat, readFile } from 'node:fs/promises';
import { awsEnvironment } from './artifacts.ts';
import { CommandError, OperationError, runCommand } from './command.ts';
import { idPattern, shaPattern } from './catalog.ts';
import { readRuntimeRow } from './publication.ts';
import { lifecycleDeadline } from './lifecycle.ts';
import { bootLimit, dailyStarts, isLive, leaseLimits, type Lease } from '../infra/runtime/lease.ts';
import { catalogKey, legacyProject, loadReleaseCatalog } from '../infra/runtime/releases.ts';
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

function viewLease(raw: string | undefined, now: number) {
  if (raw === undefined) return { phase: 'idle', used: 0, remaining: dailyStarts, ready: false };
  const lease: Lease = JSON.parse(raw);
  if (!['idle', 'active', 'stopping'].includes(lease.phase) || !Number.isSafeInteger(lease.day)
      || !Number.isSafeInteger(lease.starts) || lease.starts < 0) throw new Error('Invalid lease.');
  const timestamps = [lease.startedAt, lease.lastActivity, lease.releaseAfter];
  if (timestamps.some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) {
    throw new Error('Invalid lease timestamps.');
  }
  const used = lease.day === Math.floor(now / 86_400_000) ? lease.starts : 0;
  const deadline = lease.startedAt === undefined ? undefined
    : Math.min(now + lifecycleDeadline(leaseLimits(lease), lease.startedAt, lease.lastActivity, now).remainingMs,
      lease.lastActivity === undefined ? lease.startedAt + bootLimit : Infinity);
  return {
    phase: lease.phase, used, remaining: Math.max(0, dailyStarts - used),
    project: lease.phase === 'idle' ? undefined : lease.release && idPattern.test(lease.release.project)
      ? lease.release.project : legacyProject,
    fingerprint: lease.release?.contractSha256 && shaPattern.test(lease.release.contractSha256)
      ? lease.release.contractSha256 : undefined,
    startedAt: lease.startedAt, lastActivity: lease.lastActivity,
    deadline: lease.releaseAfter ?? deadline, ready: isLive(lease, now) && lease.lastActivity !== undefined,
    failure: lease.failure?.project && idPattern.test(lease.failure.project) ? lease.failure.project : undefined,
  };
}

async function dailyLimit(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString()).code === 'DAILY_START_LIMIT';
      length += value.length;
      if (length > 8192) return false;
      chunks.push(Buffer.from(value));
    }
  } catch { return false; }
  finally { await reader.cancel().catch(() => {}); }
}

export function production(settings: ProductionSettings, trustedLauncher: string, run = checkedAws, request = fetch) {
  const activationFile = process.env.PHM_ACTIVATION_TOKEN_FILE;
  async function activationToken() {
    if (!activationFile || !trustedLauncher) throw new OperationError(400,
      'Configure PHM_LAUNCHER_URL and an owner-only PHM_ACTIVATION_TOKEN_FILE in the terminal, then restart.');
    const info = await lstat(activationFile).catch(() => undefined);
    if (!info?.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > 66) {
      throw new OperationError(400, 'The configured activation token file must be an owner-only regular file.');
    }
    const token = (await readFile(activationFile, 'utf8')).trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new OperationError(400, 'The configured activation token file is invalid.');
    return token;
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
    return [...loadReleaseCatalog(item?.catalog.S, true)].map(([id, target]) => ({
      ...target.release, id, public: target.public === true,
      url: target.public && settings.projectDomain ? `https://${id}.${settings.projectDomain}/` : undefined,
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
    if (viewLease(item?.lease.S, Date.now()).project === id) {
      throw new OperationError(409, 'Stop the production session and wait for its lease to clear before removal.');
    }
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
        return viewLease(item?.lease.S, Date.now());
      }) : setting('lease table'),
      settings.instance ? read(async () => {
        const value = await invoke(['ec2', 'describe-instances', '--instance-ids', settings.instance]);
        const state = value?.Reservations?.[0]?.Instances?.[0]?.State?.Name;
        if (!['pending', 'running', 'shutting-down', 'terminated', 'stopping', 'stopped'].includes(state)) throw new Error();
        return state as string;
      }) : setting('EC2 instance ID'),
      read(async () => { await activationToken(); return true; }),
    ]);
    return { checkedAt, connection, catalog, lease, host, configured: Boolean(controlAccess.value),
      controlError: controlAccess.error, launcher: settings.launcher };
  }
  async function control(operation: 'start' | 'stop', id?: string) {
    await identity();
    if (operation === 'start' && (!id || !idPattern.test(id))) throw new OperationError(400, 'Choose a valid application ID.');
    const token = await activationToken();
    const origin = launcherOrigin(trustedLauncher);
    const response = await request(origin + '/__phm/' + operation, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { origin, 'x-phm-activation': token, ...(id && { 'x-phm-project': id }) },
    }).catch(() => { throw new OperationError(503, 'The launcher response was unconfirmed. Refresh production status before retrying.'); });
    if (response.status === 429) {
      const message = await dailyLimit(response)
        ? 'The daily startup limit was reached. The allowance resets at midnight UTC.'
        : 'The launcher is throttling requests. Wait briefly and check production status before retrying.';
      throw new OperationError(429, message);
    }
    await response.body?.cancel().catch(() => {});
    if (response.status === 202) return operation === 'start' ? 'Activation accepted. Refresh production to check readiness.'
      : 'Shutdown accepted. Refresh production to confirm the host stopped.';
    if (response.status === 409) throw new OperationError(409, 'The production host is busy. Check the active lease.');
    if (response.status === 403) throw new OperationError(403, 'The launcher denied the activation token. Check the configured file and launcher.');
    if (response.status === 404) throw new OperationError(404, 'The launcher could not find this published application.');
    throw new OperationError(503, 'The launcher response was unconfirmed. Refresh production status before retrying.');
  }
  return { status, identity, catalogAccess, assertUnpublished, control };
}
