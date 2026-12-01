import { createHash, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';

import { cacheableAssetPath, type BrowserCache } from '../../src/visitor-settings.ts';

const staticAgeHeader = 'x-phm-static-max-age';

type Headers = Record<string, string | undefined>;
type GatewayResponse = {
  statusCode: number;
  body: string;
  headers: Headers;
  cookies?: string[];
  isBase64Encoded?: boolean;
};
export type GatewayEvent = {
  requestContext: { domainName: string; http: { method: string } };
  rawPath: string;
  rawQueryString?: string;
  headers?: Headers;
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
};

export const bodyLimit = 1024 * 1024;
export const releaseHeader = 'x-phm-release';
export const appHostHeader = 'x-phm-app-host';
export type OriginScope = { identity: string; cookies: readonly string[]; originHost?: string; appHost?: string; browserCache?: BrowserCache };
const excluded = new Set([
  'connection', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'expect',
  'host', 'content-length', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection',
  'x-phm-activation', 'forwarded', 'x-http-method-override',
]);

export function json(statusCode: number, value: unknown) {
  return {
    statusCode, body: JSON.stringify(value),
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  };
}

export function authorized(event: GatewayEvent, host: string, expectedHash: string): boolean {
  const token = event.headers?.['x-phm-activation'] ?? '';
  if (event.requestContext.http.method !== 'POST' || event.requestContext.domainName !== host
      || event.headers?.origin !== `https://${host}` || !/^[a-f0-9]{64}$/.test(token)
      || !/^[a-f0-9]{64}$/.test(expectedHash)) return false;
  return timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(expectedHash, 'hex'));
}

function filterHeaders(headers: Headers) {
  const normalized = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  const connection = new Set(normalized.connection?.toLowerCase().split(',').map((name) => name.trim()));
  return Object.fromEntries(Object.entries(normalized).filter(([name, value]) => value !== undefined
    && !excluded.has(name) && !connection.has(name) && !name.startsWith('x-forwarded-') && !name.startsWith('x-phm-')));
}

export function appPath(path: string): boolean {
  return /^\/app(?:\/[a-zA-Z0-9._~-]+)*\/?$/.test(path)
    && !path.split('/').some((segment) => segment === '..' || segment === '.');
}

function cookieName(pair: string): string {
  const separator = pair.indexOf('=');
  return separator > 0 ? pair.slice(0, separator).trim() : '';
}

function scopedCookies(cookies: string[] | undefined, names: readonly string[]): string[] | undefined {
  return cookies?.filter((cookie) => {
    const [pair, ...attributes] = cookie.split(';').map((part) => part.trim());
    if (!names.includes(cookieName(pair))) return false;
    const fields = new Map(attributes.map((attribute) => {
      const separator = attribute.indexOf('=');
      return separator === -1 ? [attribute.toLowerCase(), null]
        : [attribute.slice(0, separator).trim().toLowerCase(), attribute.slice(separator + 1)];
    }));
    return fields.size === attributes.length && !fields.has('domain') && fields.get('path') === (cookieName(pair).startsWith('__Host-') ? '/' : '/app')
      && fields.get('secure') === null && fields.get('httponly') === null
      && /^(lax|strict)$/i.test(fields.get('samesite') ?? '');
  });
}

function publicAge(policy: string | undefined) {
  const age = /^public,\s*max-age=([0-9]{1,9})$/i.exec(policy ?? '');
  return age ? Number(age[1]) : 0;
}

function cacheCandidate(event: GatewayEvent, requestHeaders: Headers, responseHeaders: Headers,
  status: number | undefined, hasCookies: boolean) {
  return ['GET', 'HEAD'].includes(event.requestContext.http.method) && !event.rawQueryString
    && requestHeaders.authorization === undefined && requestHeaders.cookie === undefined && !event.cookies?.length
    && requestHeaders.range === undefined && status === 200 && !hasCookies
    && !/(?:^|,)\s*(?:cookie|authorization|\*)\s*(?:,|$)/i.test(responseHeaders.vary ?? '');
}

const staticTypes: Record<string, RegExp> = {
  css: /^text\/css$/i,
  js: /^(?:text|application)\/(?:java|ecma)script$/i,
  mjs: /^(?:text|application)\/(?:java|ecma)script$/i,
  woff: /^font\/woff$/i, woff2: /^font\/woff2$/i,
  ttf: /^font\/ttf$/i, otf: /^font\/otf$/i,
};

export async function forward(
  event: GatewayEvent, hostname: string, port: number, onFailure?: (reason: string) => void, scope?: OriginScope,
  socketPath?: string, privateOrigin = false,
): Promise<GatewayResponse> {
  const path = event.rawPath;
  if (path !== '/__ready' && !(path === '/__logs' && scope) && !appPath(path)) return json(404, { error: 'not found' });
  const body = Buffer.from(event.body ?? '', event.isBase64Encoded ? 'base64' : 'utf8');
  if (body.length > bodyLimit) return json(413, { error: 'request too large' });
  const headers = filterHeaders(event.headers ?? {});
  const incomingHeaders = Object.fromEntries(Object.entries(event.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  headers.host = scope?.originHost ?? event.requestContext.domainName;
  headers['x-forwarded-proto'] = 'https';
  if (event.cookies?.length) headers.cookie = event.cookies.join('; ');
  if (scope) {
    headers[releaseHeader] = scope.identity;
    if (scope.appHost) headers[appHostHeader] = scope.appHost;
    delete headers.authorization;
    const pairs = headers.cookie?.split(';').map((part) => part.trim()).filter((pair) => scope.cookies.includes(cookieName(pair)));
    if (pairs?.length) headers.cookie = pairs.join('; ');
    else delete headers.cookie;
  }
  if (body.length) headers['content-length'] = String(body.length);
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  try {
    return await new Promise<GatewayResponse>((resolve, reject) => {
      const upstream = request({
        ...(socketPath ? { socketPath } : { hostname, port }), path: path + query, method: event.requestContext.http.method, headers,
        agent: false, signal: AbortSignal.timeout(2500),
      }, (response) => {
        response.on('error', reject);
        const location = response.headers.location;
        if (scope && (response.headers[releaseHeader] !== scope.identity
            || (location && !appPath(location.split(/[?#]/, 1)[0])))) {
          const error = new Error('Unexpected managed origin response.');
          Object.assign(error, { code: 'PHM_ORIGIN_MISMATCH' });
          response.destroy(error);
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > bodyLimit) response.destroy(new Error('upstream response too large'));
          else chunks.push(chunk);
        });
        response.on('end', () => {
          const { 'set-cookie': cookies, ...rest } = response.headers;
          const values = Object.fromEntries(Object.entries(rest).map(([name, value]) => (
            [name, Array.isArray(value) ? value.join(', ') : value]
          )));
          const responseHeaders = filterHeaders(values);
          if (scope) {
            delete responseHeaders['service-worker-allowed'];
            if (scope.originHost) {
              for (const key of Object.keys(responseHeaders)) {
                if (key.startsWith('access-control-') || key === 'refresh') delete responseHeaders[key];
              }
            }
            const key = 'content-security-policy';
            const policy = responseHeaders[key];
            responseHeaders[key] = policy ? `${policy}, worker-src 'none'` : "worker-src 'none'";
          }
          let age = 0;
          if ((privateOrigin || scope?.originHost) && cacheCandidate(event, incomingHeaders, responseHeaders,
            response.statusCode, Boolean(cookies?.length))) {
            const mime = responseHeaders['content-type']?.split(';', 1)[0].trim() ?? '';
            const originAge = publicAge(responseHeaders['cache-control']);
            if (/\.(?:jpe?g|png|webp|avif|gif)$/.test(path) && /^image\/(?:jpeg|png|webp|avif|gif)$/i.test(mime)) {
              age = Math.min(originAge, 3600);
            } else if (cacheableAssetPath.test(path) && staticTypes[path.split('.').at(-1)!]?.test(mime)) {
              if (privateOrigin && originAge) responseHeaders[staticAgeHeader] = String(originAge);
              const internalAge = response.headers[staticAgeHeader];
              if (scope?.browserCache?.paths.includes(path) && typeof internalAge === 'string' && /^[0-9]{1,9}$/.test(internalAge)) {
                age = Math.min(scope.browserCache.maxAgeSeconds, Number(internalAge));
              }
            }
          }
          const cacheControl = age ? (privateOrigin ? 'public' : 'private') + ', max-age=' + age : 'no-store';
          resolve({
            statusCode: response.statusCode ?? 502,
            cookies: scope ? scopedCookies(cookies, scope.cookies) : cookies,
            body: Buffer.concat(chunks).toString('base64'),
            headers: { ...responseHeaders, 'cache-control': cacheControl }, isBase64Encoded: true,
          });
        });
      });
      upstream.on('error', reject);
      upstream.end(body);
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    onFailure?.(code === 'ABORT_ERR' || code === 'ETIMEDOUT' ? 'timeout'
      : code === 'ECONNREFUSED' ? 'connection_refused'
      : code === 'PHM_ORIGIN_MISMATCH' ? 'origin_mismatch' : 'connection_error');
    return { ...json(503, { error: 'application temporarily unavailable' }), headers: {
      ...json(503, null).headers, 'retry-after': '5',
    } };
  }
}
