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
