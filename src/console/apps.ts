import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, rm } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { approve, catalogDirectory, idPattern, parseContract, privateFile, readContract, requireApproval, revokeApproval, saveContract,
  shaPattern, validateContract, type Contract } from '../catalog.ts';
import { loadProjects } from '../config.ts';
import { dataDirectory, projectDirectory } from '../paths.ts';
import { portable } from '../portable.ts';
import { validSecret } from '../secrets.ts';
import { readArchiveMetadata } from '../../infra/host/verify-release.ts';
import { checkExpandedArchive, verifyProductionArchive } from '../../infra/host/production-archive.ts';
import { atomicFile, ConsoleError, input, message, object, workspacePath } from './files.ts';
import { environmentReport, quoteFolioDriver } from './environment.ts';

const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};
const recordMissing = (error: Error) => {
  if (!error.message.startsWith('Application contract not found: ')) throw error;
};

export function applicationId(value: unknown): string {
  input(typeof value === 'string' && idPattern.test(value), 'Enter a valid lowercase application ID.');
  return value;
}

export function contractInput(value: unknown) {
  try {
    return validateContract(value);
  } catch (error) {
    const field = (error as Error).message.match(/^Invalid contract field: ([a-zA-Z0-9_.]+)$/)?.[1] ?? 'contract';
    throw new ConsoleError(422, 'Check the required fields and restrictions for ' + field + '.', field);
  }
}

function member(directory: string) {
  const path = relative(dataDirectory(), directory);
  input(path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep),
    'The Console requires catalog and legacy registry directories inside the selected PHM workspace.');
  return path.split(sep).join('/');
}

async function contractFolder() {
  return workspacePath(member(catalogDirectory()));
}

export async function legacyApps() {
  const directory = await workspacePath(member(projectDirectory()));
  const files = await readdir(directory).catch(missing);
  if (!files) return [];
  for (const file of files.filter(file => file.endsWith('.json'))) await workspacePath(member(directory) + '/' + file);
  return loadProjects(directory);
}

export async function localInventory() {
  const catalog = (await readdir(await contractFolder()).catch(missing) ?? [])
    .filter(file => file.endsWith('.json')).sort();
  const apps = await Promise.all(catalog.map(async file => {
    const id = file.slice(0, -5);
    try {
      const record = await current(applicationId(id));
      const { contract, fingerprint } = record;
      return { id, mode: contract.runtime.mode, fingerprint, approved: await approved(record),
        release: contract.release?.archiveSha256, url: localUrl(contract) };
    } catch (error) {
      return { id: idPattern.test(id) ? id : 'Invalid catalog filename', error: message(error) };
    }
  }));
  const legacy = await legacyApps().then(projects => ({
    apps: projects.filter(project => !apps.some(app => app.id === project.id))
      .map(({ id, localApplication, deployment }) => ({ id, onboarding: Boolean(localApplication), access: deployment.public })),
  })).catch(error => ({ error: message(error) }));
  return { apps, legacy };
}

export function localUrl(contract: Contract) {
  return 'http://127.0.0.1:' + contract.services[0].port + contract.routing.path;
}

export async function current(id: string, fingerprint?: unknown) {
  await workspacePath(member(catalogDirectory()) + '/' + applicationId(id) + '.json');
  const record = await readContract(id).catch(recordMissing);
  if (!record) throw new ConsoleError(404, 'Application is missing from the local catalog.');
  if (fingerprint !== undefined && fingerprint !== record.fingerprint) {
    throw new ConsoleError(409, 'The contract changed. Reopen the registered version before continuing.');
  }
  return record;
}

type RecordEntry = Awaited<ReturnType<typeof current>>;
const historyPath = (id: string, fingerprint: string) => workspacePath('state/console/history/' + id + '/' + fingerprint + '.json');
const contractPath = (id: string) => workspacePath(member(catalogDirectory()) + '/' + applicationId(id) + '.json');

async function historyFiles(id: string) {
  const items = await readdir(await workspacePath('state/console/history/' + id), { withFileTypes: true }).catch(missing) ?? [];
  return items.filter(file => file.isFile() && /^[a-f0-9]{64}\.json$/.test(file.name)).map(file => file.name.slice(0, 64));
}

async function removalBlock(id: string) {
  if ((await legacyApps()).some(app => app.id === id)) {
    return 'This ID also exists in the compatibility registry. Removing it through Console or unregister is unsupported.';
  }
}

async function approved(record: RecordEntry) {
  await workspacePath('state/approvals/' + record.fingerprint);
  return requireApproval(record).then(() => true, () => false);
}

async function retain(record: RecordEntry) {
  if (await approved(record)) await atomicFile(
    await historyPath(record.contract.id, record.fingerprint), record.bytes);
}

export async function inspect(id: string) {
  const record = await current(id);
  const history = await historyFiles(id);
  return { contract: record.contract, fingerprint: record.fingerprint, approved: await approved(record),
    history: history.filter(hash => hash !== record.fingerprint).sort(),
    removalBlock: await removalBlock(id).catch(() => 'Inspect the compatibility registry before removing this application.'),
    localSettings: await localSettings(record.contract) };
}

export async function inspectEnvironment(id: string, parameterState?: Parameters<typeof environmentReport>[3]) {
  const { contract } = await current(id);
  return environmentReport(contract, await localSettings(contract), process.env, parameterState);
}

export async function unregister(id: string, fingerprint: string | undefined, assertUnpublished: (id: string) => Promise<void>) {
  const blocked = await removalBlock(id);
  if (blocked) throw new ConsoleError(409, blocked);
  const record = await current(id, fingerprint);
  const previous = await Promise.all((await historyFiles(id)).map(async hash => {
    const path = await historyPath(id, hash);
    const bytes = await privateFile(path, 64 * 1024);
    const contract = parseContract(bytes);
    if (hash !== digest(bytes) || contract.id !== id) throw new ConsoleError(409, 'The saved contract history is inconsistent.');
    return { hash, path, contract };
  }));
  const { assertRemovableRuntime } = await import('./runtime.ts');
  await assertRemovableRuntime(record.contract, previous.map(item => item.contract));
  await assertUnpublished(id);
  const path = await contractPath(id);
  await current(id, record.fingerprint);
  // A partial failure only revokes approval. Keep the registration until
  // every known approval and history file has been removed.
  for (const hash of new Set([record.fingerprint, ...previous.map(item => item.hash)])) await revokeApproval(hash);
  for (const item of previous) await rm(item.path, { force: true });
  await rm(path);
}

export function draftContract(body: Record<string, unknown>) {
  if (body.raw === undefined) return { contract: contractInput(body.contract) };
  input(typeof body.raw === 'string' && Buffer.byteLength(body.raw) <= 64 * 1024, 'Enter JSON up to 64 KiB.');
  let raw: unknown;
  try { raw = JSON.parse(body.raw); } catch { throw new ConsoleError(422, 'Enter well-formed contract JSON.', 'contract'); }
  return { contract: contractInput(raw), bytes: Buffer.from(body.raw) };
}

export async function register(contract: Contract, expected: unknown, raw?: Buffer) {
  const { id } = contract;
  const previous = await current(id).catch((error: unknown) => {
    if (!(error instanceof ConsoleError && error.status === 404)) throw error;
  });
  if (previous && previous.fingerprint !== expected) {
    throw new ConsoleError(409, 'This ID is already registered or was changed. Open the current contract before editing.');
  }
  if (!previous && expected !== undefined) throw new ConsoleError(409, 'Registered contract is missing. Reopen the catalog.');
  if (!previous && (await legacyApps()).some(app => app.id === id)) {
    throw new ConsoleError(409, 'A compatibility registry application already uses this ID.');
  }
  if (previous) await retain(previous);
  const bytes = raw ?? Buffer.from(JSON.stringify(contract, null, 2) + '\n');
  input(bytes.length <= 64 * 1024, 'Contract exceeds 64 KiB.');
  // Preserve byte identity when the normalized contract is unchanged.
  if (previous && !raw && JSON.stringify(previous.contract) === JSON.stringify(contract)) return id;
  return saveContract(bytes, Boolean(previous));
}

export async function review(record: RecordEntry) {
  const { contract } = record;
  if (contract.runtime.driver) await workspacePath(contract.runtime.driver.entry);
  await workspacePath('state/approvals/' + record.fingerprint);
  await approve(record);
  await retain(record);
}

async function approvedVersion(id: string, hash: string) {
  const bytes = await privateFile(await historyPath(id, hash), 64 * 1024).catch(() => {
    throw new ConsoleError(404, 'The selected approved version is unavailable.');
  });
  const contract = contractInput(JSON.parse(bytes.toString()));
  input(hash === digest(bytes) && contract.id === id, 'Previous release bytes do not match this application and fingerprint.');
  await workspacePath('state/approvals/' + hash);
  const record = { contract, bytes, fingerprint: hash };
  await requireApproval(record);
  return record;
}

export async function inspectHistory(id: string, hash: string) {
  const { contract, fingerprint } = await approvedVersion(id, hash);
  return { contract, fingerprint };
}

export async function restore(record: RecordEntry, hash: unknown) {
  input(typeof hash === 'string' && shaPattern.test(hash), 'Select a previous approved fingerprint.');
  const { bytes } = await approvedVersion(record.contract.id, hash);
  await retain(record);
  return saveContract(bytes, true);
}

export async function localSettings(contract: Contract): Promise<NodeJS.ProcessEnv> {
  const file = await workspacePath('state/console/environment/' + contract.id + '.json');
  const source = await readFile(file, 'utf8').catch(missing);
  const values = source === undefined ? {} : object(JSON.parse(source));
  return Object.fromEntries(contract.environment.required
    .filter(name => typeof values[name] === 'string')
    .map(name => [name, values[name] as string]));
}

export async function saveSettings(contract: Contract, value: unknown) {
  const values = object(value);
  input(Object.entries(values).every(([key, value]) => contract.environment.required.includes(key)
    && typeof value === 'string' && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)),
  'Enter ordinary values of up to 512 characters for declared environment names.');
  await atomicFile(await workspacePath('state/console/environment/' + contract.id + '.json'), JSON.stringify(values, null, 2) + '\n');
}

export async function saveLocalSecret(contract: Contract, name: unknown, value: unknown, replace: boolean) {
  input(contract.environment.secrets.some(secret => secret.local && name === secret.name),
    'Choose a declared local secret reference.');
  input(validSecret(value) && value.replace(/\r?\n$/, '').length > 0, 'Enter a secret of up to 4096 UTF-8 bytes.');
  const path = await workspacePath('secrets/' + contract.id + '/' + name);
  if (!replace && await lstat(path).catch(missing)) throw new ConsoleError(409, 'A local secret already exists. Confirm rotation first.');
  // The browser never retrieves this file.
  await atomicFile(path, value);
}

export async function entryHash(path: unknown) {
  input(typeof path === 'string' && path.startsWith('packaging/') && /\.(?:mjs|cjs|js)$/.test(path),
    'Place the reviewed JavaScript entry under workspace/packaging/ and enter its relative path.');
  return digest(await privateFile(await workspacePath(path), 4 * 1024 * 1024));
}

export async function archivePath(value: unknown) {
  input(typeof value === 'string' && /^artifacts\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.tar\.gz$/.test(value),
    'Select a .tar.gz file under workspace/artifacts/ using its workspace-relative path.');
  const path = await workspacePath(value);
  const info = await lstat(path).catch(missing);
  input(info && info.isFile() && info.size > 0 && info.size <= 512 * 1024 ** 2, 'Select an existing owner-controlled archive up to 512 MiB.');
  return { path, bytes: info.size };
}

export async function archiveMetadata(value: unknown, candidate: unknown) {
  const { path, bytes } = await archivePath(value);
  const raw = object(candidate);
  const services = raw.services;
  input(Array.isArray(services) && services.length === 1, 'Production archives require one Docker service.');
  const previous = raw.release === undefined ? {} : object(raw.release);
  const production = previous.production === undefined ? {} : object(previous.production);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal: AbortSignal.timeout(30_000) })) hash.update(chunk);
  const archiveSha256 = hash.digest('hex');
  await checkExpandedArchive(path);
  const index = await readArchiveMetadata(path, 'index.json');
  const image = index?.manifests?.[0]?.digest;
  input(typeof image === 'string' && /^sha256:[a-f0-9]{64}$/.test(image), 'Archive requires a single pinned OCI manifest.');
  const manifest = await readArchiveMetadata(path, 'blobs/sha256/' + image.slice(7), image);
  const service = object(services[0]);
  const configId = manifest?.config?.digest;
  input(typeof configId === 'string' && /^sha256:[a-f0-9]{64}$/.test(configId), 'Archive requires a pinned image configuration.');
  // Keep a reviewed image ID when it already matches the archived single-platform image.
  const localImage = service.image === image || service.image === configId ? service.image : image;
  const contract = contractInput({ ...raw,
    services: [{ ...service, image: localImage }],
    release: { ...previous, archiveSha256, bytes,
      production: { ...production, manifestSha256: image.slice(7), settings: production.settings ?? {} } },
  });
  await verifyProductionArchive(path, contract);
  return { services: contract.services, release: contract.release };
}

export function localLogRestriction(contract: Contract) {
  if (quoteFolioDriver(contract)) return;
  if (contract.runtime.mode === 'docker' && contract.runtime.driver) {
    return 'This reviewed Docker driver handles its own logs. Use its local operator diagnostics to view them.';
  }
  if (contract.environment.secrets.length || contract.environment.required.length) {
    return 'This runtime can contain private configuration. A local operator can inspect its logs using the approved terminal workflow.';
  }
}

export async function runLocal(record: RecordEntry, operation: Parameters<typeof portable>[1]) {
  const { contract } = record;
  await workspacePath('state/' + contract.id);
  await workspacePath('state/approvals/' + record.fingerprint);
  await workspacePath('logs/' + contract.id + '.log');
  if (contract.runtime.driver) await workspacePath(contract.runtime.driver.entry);
  for (const { name, local } of contract.environment.secrets) {
    if (local) await workspacePath('secrets/' + contract.id + '/' + name);
  }
  const restriction = operation === 'logs' && localLogRestriction(contract);
  if (restriction) throw new ConsoleError(403, restriction);
  if (operation === 'logs' && quoteFolioDriver(contract)) {
    const { quoteFolioLogs } = await import('./runtime.ts');
    return quoteFolioLogs(record);
  }
  return portable(record, operation, { settings: await localSettings(contract), consoleLogs: true });
}

export function showLogs(text: string) {
  return text.slice(-24_000)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[redacted]')
    .replace(/\b(?:[A-Za-z0-9+/=]{40,}|[a-fA-F0-9]{64})\b/g, '[redacted]');
}
