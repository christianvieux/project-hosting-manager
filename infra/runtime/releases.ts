import { displayNamePattern, validBrowserCache, type BrowserCache } from '../../src/visitor-settings.ts';

export const legacyProject = 'company-website';
const namePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const digestPattern = /^[a-f0-9]{64}$/;
const cookiePattern = /^[A-Za-z0-9_.-]{1,80}$/;

export const catalogKey = 'catalog';
export const managedOriginPort = 8081;
export type ReleaseResources = { memoryMiB: number; outbound: boolean; persistent: boolean };
export type Release = { project: string; archiveSha256: string; contractSha256?: string; cookies?: string[];
  idleTimeoutMinutes?: number; maxRuntimeMinutes?: number; resources?: ReleaseResources };
export const activationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function activationIdentity(identity: string, activation: string | undefined): string {
  if (!activation || !activationPattern.test(activation)) throw new Error('Invalid managed activation identity.');
  return `${identity}:${activation}`;
}
export const projectLabel = (id: string) => id.split(/-+/).map(word => word[0].toUpperCase() + word.slice(1)).join(' ');

export type ManagedTarget = { public?: true; displayName?: string; browserCache?: BrowserCache; release: Release; origin: { identity: string; cookies: readonly string[] } };
type Target = ManagedTarget | { release?: undefined; origin?: undefined };

function object(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype;
}

export function releaseIdentity(project: string, archiveSha256: string): string {
  if (!namePattern.test(project) || project === legacyProject || !digestPattern.test(archiveSha256)) {
    throw new Error('Invalid managed release identity.');
  }
  return `${project}:${archiveSha256}`;
}

function target(release: Release, cookies: string[]): ManagedTarget {
  return { release, origin: { identity: releaseIdentity(release.project, release.archiveSha256), cookies } };
}

export function managedRelease(value: unknown): ManagedTarget | undefined {
  if (!object(value) || Object.keys(value).some(key => !['project', 'archiveSha256', 'contractSha256',
    'cookies', 'maxRuntimeMinutes', 'idleTimeoutMinutes', 'resources'].includes(key)) || typeof value.project !== 'string'
      || typeof value.archiveSha256 !== 'string' || typeof value.contractSha256 !== 'string'
      || !digestPattern.test(value.contractSha256) || !validCookies(value.cookies)
      || typeof value.maxRuntimeMinutes !== 'number' || !Number.isInteger(value.maxRuntimeMinutes)
      || value.maxRuntimeMinutes < 1 || value.maxRuntimeMinutes > 60
      || typeof value.idleTimeoutMinutes !== 'number' || !Number.isInteger(value.idleTimeoutMinutes)
      || value.idleTimeoutMinutes < 1 || value.idleTimeoutMinutes > Math.min(20, value.maxRuntimeMinutes)) return;
  const { project, archiveSha256, contractSha256, maxRuntimeMinutes, idleTimeoutMinutes, cookies, resources } = value;
  if (resources !== undefined && !validResources(resources)) return;
  return target({ project, archiveSha256, contractSha256, maxRuntimeMinutes, idleTimeoutMinutes, cookies,
    ...(resources && { resources }) }, cookies);
}

function validResources(value: unknown): value is ReleaseResources {
  return object(value) && Object.keys(value).length === 3
    && typeof value.memoryMiB === 'number' && Number.isInteger(value.memoryMiB)
    && value.memoryMiB >= 16 && value.memoryMiB <= 256
    && typeof value.outbound === 'boolean' && typeof value.persistent === 'boolean';
}
function validCookies(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 8 && new Set(value).size === value.length
    && value.every(cookie => typeof cookie === 'string' && cookiePattern.test(cookie));
}

export function loadReleaseCatalog(config: string | undefined, published = false): ReadonlyMap<string, ManagedTarget> {
  const catalog: unknown = config === undefined ? {} : JSON.parse(config);
  if (!object(catalog) || (published && Object.keys(catalog).length > 32)) throw new Error('Invalid PHM release catalog.');
  const releases = new Map<string, ManagedTarget>();
  const assignedCookies = new Set<string>();
  for (const [project, value] of Object.entries(catalog)) {
    if (!object(value) || Object.hasOwn(value, 'project')) throw new Error('Invalid managed release configuration.');
    const { public: access, displayName, browserCache, ...binding } = value;
    if (access !== undefined && (!published || access !== true)) throw new Error('Invalid public access flag.');
    if (displayName !== undefined && (!published || typeof displayName !== 'string' || !displayNamePattern.test(displayName))
        || browserCache !== undefined && (!access || !validBrowserCache(browserCache))) {
      throw new Error('Invalid managed visitor settings.');
    }
    const entry = published ? managedRelease({ ...binding, project }) :
      Object.keys(value).length === 2 && typeof value.archiveSha256 === 'string' && validCookies(value.cookies)
        && target({ project, archiveSha256: value.archiveSha256 }, value.cookies);
    if (!entry || (access && entry.origin.cookies.some(cookie => !/^__Host-[A-Za-z0-9_.-]+$/.test(cookie)))
        || entry.origin.cookies.some(cookie => assignedCookies.has(cookie))) {
      throw new Error('Invalid managed release configuration.');
    }
    for (const cookie of entry.origin.cookies) assignedCookies.add(cookie);
    releases.set(project, { ...entry, ...(access && { public: true }),
      ...(displayName !== undefined && { displayName }), ...(browserCache !== undefined && { browserCache }) });
  }
  return releases;
}

export function chooseRelease(
  catalog: ReadonlyMap<string, ManagedTarget>, project: unknown,
): Target | undefined {
  if (project === undefined || project === legacyProject) return {};
  return typeof project === 'string' ? catalog.get(project) : undefined;
}

export function leasedRelease(
  catalog: ReadonlyMap<string, ManagedTarget>, selection: unknown,
): Target | undefined {
  if (selection === undefined) return {};
  if (object(selection) && Object.hasOwn(selection, 'contractSha256')) return managedRelease(selection);
  if (!object(selection) || Object.keys(selection).length !== 2 || typeof selection.project !== 'string') {
    return undefined;
  }
  const target = catalog.get(selection.project);
  return target && target.release.archiveSha256 === selection.archiveSha256 ? target : undefined;
}
