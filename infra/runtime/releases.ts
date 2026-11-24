export const legacyProject = 'company-website';
const namePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const digestPattern = /^[a-f0-9]{64}$/;
const cookiePattern = /^[A-Za-z0-9_.-]{1,80}$/;

export type Release = { project: string; archiveSha256: string };
export const activationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function activationIdentity(identity: string, activation: string | undefined): string {
  if (!activation || !activationPattern.test(activation)) throw new Error('Invalid managed activation identity.');
  return `${identity}:${activation}`;
}
type ManagedTarget = { release: Release; origin: { identity: string; cookies: readonly string[] } };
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

export function loadReleaseCatalog(config: string | undefined): ReadonlyMap<string, ManagedTarget> {
  const catalog: unknown = config === undefined ? {} : JSON.parse(config);
  if (!object(catalog)) throw new Error('Invalid PHM release catalog.');
  const releases = new Map<string, ManagedTarget>();
  const assignedCookies = new Set<string>();
  for (const [project, value] of Object.entries(catalog)) {
    if (!object(value) || Object.keys(value).length !== 2 || typeof value.archiveSha256 !== 'string'
        || !Array.isArray(value.cookies) || value.cookies.length > 8
        || !value.cookies.every((cookie: unknown) => typeof cookie === 'string' && cookiePattern.test(cookie))
        || new Set(value.cookies).size !== value.cookies.length
        || value.cookies.some((cookie: string) => assignedCookies.has(cookie))) {
      throw new Error('Invalid managed release configuration.');
    }
    const archiveSha256 = value.archiveSha256;
    for (const cookie of value.cookies) assignedCookies.add(cookie);
    releases.set(project, {
      release: { project, archiveSha256 },
      origin: { identity: releaseIdentity(project, archiveSha256), cookies: [...value.cookies] },
    });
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
  if (!object(selection) || Object.keys(selection).length !== 2 || typeof selection.project !== 'string') {
    return undefined;
  }
  const target = catalog.get(selection.project);
  return target && target.release.archiveSha256 === selection.archiveSha256 ? target : undefined;
}
