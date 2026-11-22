import { createHash, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';

type Headers = Record<string, string | undefined>;
export type GatewayEvent = {
  requestContext: { domainName: string; http: { method: string } };
  rawPath: string;
  rawQueryString?: string;
  headers?: Headers;
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
};

const bodyLimit = 1024 * 1024;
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
  const connection = new Set(headers.connection?.toLowerCase().split(',').map((name) => name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined
    && !excluded.has(name) && !connection.has(name) && !name.startsWith('x-forwarded-')));
}

export async function forward(event: GatewayEvent, hostname: string, port: number, onFailure?: (reason: string) => void) {
  const path = event.rawPath;
  if (path !== '/__ready' && !/^\/app(?:\/[a-zA-Z0-9._~-]+)*\/?$/.test(path)) return json(404, { error: 'not found' });
  if (path.split('/').some((segment) => segment === '..' || segment === '.')) return json(404, { error: 'not found' });
  const body = Buffer.from(event.body ?? '', event.isBase64Encoded ? 'base64' : 'utf8');
  if (body.length > bodyLimit) return json(413, { error: 'request too large' });
  const headers = filterHeaders(event.headers ?? {});
  headers.host = event.requestContext.domainName;
  headers['x-forwarded-proto'] = 'https';
  if (event.cookies?.length) headers.cookie = event.cookies.join('; ');
  if (body.length) headers['content-length'] = String(body.length);
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  try {
    return await new Promise<{
      statusCode: number;
      headers: Record<string, string | undefined>;
      body: string;
      cookies?: string[];
      isBase64Encoded: boolean;
    }>((resolve, reject) => {
      const upstream = request({
        hostname, port, path: path + query, method: event.requestContext.http.method, headers,
        agent: false, signal: AbortSignal.timeout(2500),
      }, (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('error', reject);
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
          resolve({
            statusCode: response.statusCode ?? 502, cookies, body: Buffer.concat(chunks).toString('base64'),
            headers: { ...filterHeaders(values), 'cache-control': 'no-store' }, isBase64Encoded: true,
          });
        });
      });
      upstream.on('error', reject);
      upstream.end(body);
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    onFailure?.(code === 'ABORT_ERR' || code === 'ETIMEDOUT' ? 'timeout'
      : code === 'ECONNREFUSED' ? 'connection_refused' : 'connection_error');
    return { ...json(503, { error: 'application temporarily unavailable' }), headers: {
      ...json(503, null).headers, 'retry-after': '5',
    } };
  }
}
