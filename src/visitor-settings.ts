export type BrowserCache = { maxAgeSeconds: number; paths: string[] };
export const displayNamePattern = /^[\p{L}\p{N}][\p{L}\p{N} ._&'()-]{0,79}$/u;
export const cacheableAssetPath = /^\/app(?:\/[A-Za-z0-9_-][A-Za-z0-9._~-]*)*\/[A-Za-z0-9_-][A-Za-z0-9._~-]*\.(?:css|m?js|woff2?|ttf|otf)$/;

export function validBrowserCache(value: unknown): value is BrowserCache {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const { maxAgeSeconds, paths } = value as Partial<BrowserCache>;
  return Object.keys(value).length === 2
    && typeof maxAgeSeconds === 'number' && Number.isInteger(maxAgeSeconds)
    && maxAgeSeconds >= 1 && maxAgeSeconds <= 3600
    && Array.isArray(paths) && paths.length >= 1 && paths.length <= 32
    && new Set(paths).size === paths.length
    && Array.from(paths).every(path => typeof path === 'string' && path.length <= 240 && cacheableAssetPath.test(path));
}

export const projectLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function preferredVisitorLabels(aliases: unknown) {
  const labels = new Map<string, string>();
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) throw new Error('Invalid project aliases.');
  for (const [label, alias] of Object.entries(aliases)) {
    if (!projectLabelPattern.test(label) || !alias || typeof alias.project !== 'string'
        || !projectLabelPattern.test(alias.project)) throw new Error('Invalid project alias.');
    if (alias.preferred !== true) continue;
    if (labels.has(alias.project)) throw new Error('Choose one preferred visitor hostname per project.');
    labels.set(alias.project, label);
  }
  return labels;
}

export function visitorUrl(project: string, domain: string | undefined, labels: ReadonlyMap<string, string>) {
  if (domain && projectLabelPattern.test(project) && domain.split('.').every(label => projectLabelPattern.test(label))) {
    return 'https://' + (labels.get(project) ?? project) + '.' + domain + '/';
  }
}
