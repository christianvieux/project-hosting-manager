import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { displayNamePattern, validBrowserCache, type BrowserCache } from './visitor-settings.ts';
import { dataDirectory, storageDirectory } from './paths.ts';

export const idPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const shaPattern = /^[a-f0-9]{64}$/;
const envPattern = /^[A-Z_][A-Z0-9_]{0,95}$/;
const relativePath = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

type Source = { url: string; commit: string };
export type NetworkPolicy = { mode: 'isolated' } | {
  mode: 'outbound'; destinations: { host: string; port: number; srv?: string }[];
};
type Runnable = { entry: string; sha256: string; args: string[] };
type Service = {
  id: string; image?: string; port?: number; containerPort?: number; args?: string[]; memoryMiB: number; health?: { path: string; status: number };
};
export type Contract = {
  version: 1;
  id: string;
  displayName?: string;
  sources: Source[];
  services: Service[];
  runtime: { mode: 'docker' | 'native'; driver?: Runnable };
  environment: { required: string[]; secrets: { name: string; parameter: string; local: boolean }[] };
  lifecycle: { idleTimeoutMinutes: number; maxRuntimeMinutes: number; stopSeconds: number };
  routing: { path: string; cookies: string[]; browserCache?: BrowserCache };
  release?: { archiveSha256: string; bytes: number; production?: { manifestSha256: string; settings: Record<string, string>; network?: NetworkPolicy; storage?: { persistent: true } } };
};

function invalid(field: string): never { throw new Error('Invalid contract field: ' + field); }
function record(value: unknown, keys: string[], field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype
      || Object.keys(value).some(key => !keys.includes(key))) invalid(field);
  return value as Record<string, unknown>;
}
function match(value: unknown, pattern: RegExp, field: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) invalid(field);
  return value;
}
function size(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) invalid(field);
  return value;
}
function list<T>(value: unknown, max: number, parse: (value: unknown, index: number) => T, field: string): T[] {
  if (!Array.isArray(value) || value.length > max) invalid(field);
  return value.map(parse);
}
function distinct<T>(values: T[], field: string): T[] {
  if (new Set(values).size !== values.length) invalid(field);
  return values;
}

export function validateContract(input: unknown): Contract {
  const value = record(input, ['version', 'id', 'displayName', 'sources', 'services', 'runtime', 'environment', 'lifecycle', 'routing', 'release'], 'contract');
  if (value.version !== 1) invalid('version');
  const id = match(value.id, idPattern, 'id');
  const sources = list(value.sources, 8, (input, index) => {
    const field = 'sources.' + index;
    const source = record(input, ['url', 'commit'], field);
    const url = match(source.url, /^https:\/\/[^\s@?#\\]+\/[^\s@?#\\]+$/, field + '.url');
    const parsed = URL.parse(url);
    if (!parsed || parsed.username || parsed.password) invalid(field + '.url');
    return { url, commit: match(source.commit, /^[a-f0-9]{40}$/, field + '.commit') };
  }, 'sources');
  const runtime = record(value.runtime, ['mode', 'driver'], 'runtime');
  if (runtime.mode !== 'native' && runtime.mode !== 'docker') invalid('runtime.mode');
  const driver = runtime.driver === undefined ? undefined : record(runtime.driver, ['entry', 'sha256', 'args'], 'runtime.driver');
  if (runtime.mode === 'native' && !driver) invalid('runtime.driver');
  const entry = driver && {
    entry: match(driver.entry, relativePath, 'runtime.driver.entry'),
    sha256: match(driver.sha256, shaPattern, 'runtime.driver.sha256'),
    args: list(driver.args, 16, arg => match(arg, /^[^\x00-\x1f\x7f]{0,512}$/u, 'runtime.driver.args'), 'runtime.driver.args'),
  };
  const services = list(value.services, 8, (input, index) => {
    const field = 'services.' + index;
    const service = record(input, ['id', 'image', 'port', 'containerPort', 'args', 'memoryMiB', 'health'], field);
    const health = service.health === undefined ? undefined : record(service.health, ['path', 'status'], field + '.health');
    return {
      id: match(service.id, idPattern, field + '.id'),
      memoryMiB: size(service.memoryMiB, 16, 896, field + '.memoryMiB'),
      ...(service.args !== undefined && { args: list(service.args, 24, arg => match(arg, /^[^\x00-\x1f\x7f]{1,512}$/u, field + '.args'), field + '.args') }),
      ...(service.image !== undefined && { image: match(service.image, /^(?:[a-z0-9./_-]+@)?sha256:[a-f0-9]{64}$/, field + '.image') }),
      ...(service.containerPort !== undefined && { containerPort: size(service.containerPort, 1024, 65535, field + '.containerPort') }),
      ...(service.port !== undefined && { port: size(service.port, 1024, 65535, field + '.port') }),
      ...(health && { health: { path: match(health.path, /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/, field + '.health.path'), status: size(health.status, 200, 599, field + '.health.status') } }),
    };
  }, 'services');
  if (!services.length) invalid('services');
  if (!services[0].port) invalid('services.0.port');
  if (!services[0].health) invalid('services.0.health');
  if (!sources.length && !entry) invalid('sources');
  distinct(services.map(s => s.id), 'services');
  if (runtime.mode === 'native' && services.length !== 1) invalid('services');
  const missingImage = runtime.mode === 'docker' ? services.findIndex(service => !service.image) : -1;
  if (missingImage >= 0) invalid('services.' + missingImage + '.image');
  distinct(services.flatMap(s => s.port === undefined ? [] : [s.port]), 'services');

  const env = record(value.environment, ['required', 'secrets'], 'environment');
  const variable = (name: unknown, field: string) => {
    const key = match(name, envPattern, field);
    if (/^(?:AWS_|PHM_|NODE_|LD_|DYLD_|DOCKER_|NPM_)/.test(key) || ['PATH', 'HOME', 'PORT', 'HOST', 'ENV', 'IFS', 'SHELL', 'BASH_ENV'].includes(key)) invalid(field);
    return key;
  };
  const required = list(env.required, 16, (name, index) => variable(name, 'environment.required.' + index), 'environment.required');
  const secrets = list(env.secrets, 16, (input, index) => {
    const field = 'environment.secrets.' + index;
    const secret = record(input, ['name', 'parameter', 'local'], field);
    const name = variable(secret.name, field + '.name');
    const parameter = '/phm/apps/' + id + '/' + name;
    if (secret.parameter !== parameter) invalid(field + '.parameter');
    if (secret.local !== undefined && typeof secret.local !== 'boolean') invalid(field + '.local');
    return { name, parameter, local: secret.local === true };
  }, 'environment.secrets');
  distinct([...required, ...secrets.map(s => s.name)], 'environment');
  const lifecycle = record(value.lifecycle, ['idleTimeoutMinutes', 'maxRuntimeMinutes', 'stopSeconds'], 'lifecycle');
  const max = size(lifecycle.maxRuntimeMinutes, 1, 60, 'lifecycle.maxRuntimeMinutes');
  const routing = record(value.routing, ['path', 'cookies', 'browserCache'], 'routing');
  const browserCache = routing.browserCache;
  if (browserCache !== undefined && !validBrowserCache(browserCache)) invalid('routing.browserCache');
  const release = value.release === undefined ? undefined : record(value.release, ['archiveSha256', 'bytes', 'production'], 'release');
  if (release && runtime.mode !== 'docker') invalid('release');
  const production = release?.production === undefined ? undefined : record(release.production, ['manifestSha256', 'settings', 'network', 'storage'], 'release.production');
  const settings = production && record(production.settings, required, 'release.production.settings');
  if (settings && (entry || services.length !== 1 || services[0].memoryMiB > 256
      || !/^sha256:[a-f0-9]{64}$/.test(services[0].image!) || routing.path !== '/app'
      || secrets.some(secret => required.includes(secret.name + '_FILE')))) {
    invalid('release.production');
  }
  const networkField = 'release.production.network';
  const network = production?.network === undefined ? undefined
    : record(production.network, ['mode', 'destinations'], networkField);
  let networkPolicy: NetworkPolicy | undefined;
  if (network?.mode === 'isolated' && network.destinations === undefined) networkPolicy = { mode: 'isolated' };
  else if (network?.mode === 'outbound') {
    const destinations = list(network.destinations, 8, (input, index) => {
      const field = networkField + '.destinations.' + index;
      const destination = record(input, ['host', 'port', 'srv'], field);
      const host = match(destination.host,
        /^(?=.{4,220}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/, field + '.host');
      const port = size(destination.port, 1, 65535, field + '.port');
      const srv = destination.srv === undefined ? undefined : match(destination.srv, /^[a-z][a-z0-9-]{0,30}$/, field + '.srv');
      if (port === 53 || port === (services[0].containerPort ?? services[0].port)) invalid(field + '.port');
      return { host, port, ...(srv && { srv }) };
    }, networkField + '.destinations');
    if (!destinations.length) invalid(networkField + '.destinations');
    distinct(destinations.map(({ host }) => host), networkField + '.destinations');
    networkPolicy = { mode: 'outbound', destinations };
  } else if (network) invalid(networkField + '.mode');
  const storageField = 'release.production.storage';
  const storage = production?.storage === undefined ? undefined : record(production.storage, ['persistent'], storageField);
  if (storage && storage.persistent !== true) invalid(storageField + '.persistent');
  return {
    version: 1, id,
    ...(value.displayName !== undefined && { displayName: match(value.displayName, displayNamePattern, 'displayName') }),
    sources, services, runtime: { mode: runtime.mode, ...(entry && { driver: entry }) },
    environment: { required, secrets },
    lifecycle: { maxRuntimeMinutes: max, idleTimeoutMinutes: size(lifecycle.idleTimeoutMinutes, 1, Math.min(max, 20), 'lifecycle.idleTimeoutMinutes'),
      stopSeconds: size(lifecycle.stopSeconds, 1, 30, 'lifecycle.stopSeconds') },
    routing: { ...(browserCache && { browserCache }), path: match(routing.path, /^\/(?:app)?$/, 'routing.path'),
      cookies: distinct(list(routing.cookies, 8, v => match(v, /^[A-Za-z0-9_.-]{1,80}$/, 'routing.cookies'), 'cookies'), 'routing.cookies') },
    ...(release && { release: { archiveSha256: match(release.archiveSha256, shaPattern, 'release.archiveSha256'),
      bytes: size(release.bytes, 1, 512 * 1024 * 1024, 'release.bytes'),
      ...(settings && { production: { manifestSha256: match(production?.manifestSha256, shaPattern, 'release.production.manifestSha256'),
        ...(networkPolicy && { network: networkPolicy }), ...(storage && { storage: { persistent: true } }),
        settings: Object.fromEntries(required.map(name =>
        [name, match(settings[name], /^[^\x00-\x1f\x7f]{1,512}$/u, 'release.production.settings.' + name)])) } }) } }),
  };
}

export function productionRelease(contract: Contract) {
  if (!contract.release?.production) throw new Error('The contract has no production Docker approval profile.');
  return { ...contract.release, production: contract.release.production };
}

export function releaseResources(contract: Contract) {
  const { production } = productionRelease(contract);
  return { memoryMiB: contract.services[0].memoryMiB, outbound: production.network?.mode === 'outbound',
    persistent: production.storage?.persistent === true };
}

export function catalogDirectory(): string {
  const path = process.env.PHM_CATALOG_DIR ?? join(dataDirectory(), 'catalog');
  return storageDirectory(path, 'PHM_CATALOG_DIR');
}

export async function privateFile(path: string, limit: number): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0 || info.size > limit) {
    throw new Error('Expected a bounded, owner-controlled regular file.');
  }
  return readFile(path);
}

export async function readContract(id: string) {
  match(id, idPattern, 'application ID');
  const path = join(catalogDirectory(), id + '.json');
  let bytes;
  try { bytes = await privateFile(path, 64 * 1024); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Application contract not found: ' + id);
    throw error;
  }
  const contract = parseContract(bytes);
  if (contract.id !== id) invalid('filename and ID');
  return { contract, bytes, fingerprint: hash(bytes) };
}

export async function registerContract(path: string, replace = false) {
  const bytes = await privateFile(path, 64 * 1024);
  return saveContract(bytes, replace);
}

export async function saveContract(bytes: Buffer, replace = false) {
  if (bytes.length > 64 * 1024) throw new Error('Contract exceeds 64 KiB.');
  const contract = parseContract(bytes);
  const directory = catalogDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(directory, '.register-'));
  try {
    const staged = join(work, 'contract');
    const destination = join(directory, contract.id + '.json');
    await writeFile(staged, bytes, { mode: 0o600 });
    const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    // A fresh registration needs a fresh review even if older CLI revisions
    // left an approval whose original contract bytes were never saved.
    if (!existing) await revokeApproval(hash(bytes));
    if (replace) await rename(staged, destination);
    else await link(staged, destination);
  } finally { await rm(work, { recursive: true, force: true }); }
  return contract.id;
}

export function parseContract(bytes: Buffer): Contract {
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('Invalid contract JSON.'); }
  return validateContract(value);
}

export async function localContracts() {
  const directory = catalogDirectory();
  const files = await readdir(directory).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' && !process.env.PHM_CATALOG_DIR) return [];
    if (e.code === 'ENOENT') throw new Error('Catalog directory not found: ' + directory);
    throw e;
  });
  return Promise.all(files.filter(name => name.endsWith('.json')).sort().map(name => readContract(name.slice(0, -5))));
}

export async function checkedEntry(contract: Contract) {
  const driver = contract.runtime.driver;
  if (!driver) throw new Error('The contract has no local entry point.');
  const base = await realpath(dataDirectory());
  const path = await realpath(join(base, driver.entry));
  const member = relative(base, path);
  if (member.startsWith('..' + sep) || isAbsolute(member)) invalid('entry within PHM_HOME');
  if (hash(await privateFile(path, 4 * 1024 * 1024)) !== driver.sha256) throw new Error('Entry point digest differs from its contract.');
  return path;
}

export async function approve(record: Awaited<ReturnType<typeof readContract>>) {
  if (record.contract.runtime.driver) await checkedEntry(record.contract);
  const directory = join(dataDirectory(), 'state', 'approvals');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, record.fingerprint), '', { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
}

export async function requireApproval(record: Awaited<ReturnType<typeof readContract>>) {
  await privateFile(join(dataDirectory(), 'state', 'approvals', record.fingerprint), 0)
    .catch(() => { throw new Error('Review the contract and run phm approve ' + record.contract.id + '.'); });
}

export async function revokeApproval(fingerprint: string) {
  match(fingerprint, shaPattern, 'fingerprint');
  let directory = dataDirectory();
  for (const segment of ['state', 'approvals']) {
    directory = join(directory, segment);
    const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) return;
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022)) {
      throw new Error('Expected an owner-controlled approval directory without symbolic links.');
    }
  }
  await rm(join(directory, fingerprint), { force: true });
}

export async function approvedEntry(record: Awaited<ReturnType<typeof readContract>>) {
  await requireApproval(record);
  return checkedEntry(record.contract);
}
