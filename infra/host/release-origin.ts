import { createServer, type RequestListener } from 'node:http';
import { isIPv4 } from 'node:net';
import { activationIdentity, releaseIdentity, type Release } from '../runtime/releases.ts';
import { appHostHeader, bodyLimit, forward, releaseHeader } from '../runtime/routing.ts';

export function releaseOrigin(release: Release, publicHost: string, backend: number | string,
  activation?: string, ready?: () => Promise<boolean>, logs?: () => Promise<string | undefined>) {
  const releaseId = releaseIdentity(release.project, release.archiveSha256);
  const identity = activation === undefined ? releaseId : activationIdentity(releaseId, activation);
  const host = URL.parse(`https://${publicHost}`);
  const validBackend = typeof backend === 'number'
    ? Number.isInteger(backend) && backend >= 1024 && backend <= 65535
    : backend.startsWith('/') && !backend.includes('\0');
  if (host?.origin !== `https://${publicHost}` || !validBackend) {
    throw new Error('Invalid managed origin settings.');
  }
  const handle: RequestListener = async (req, res) => {
    if (req.headers[releaseHeader] !== identity || req.headers.host !== publicHost
        || !req.method || !req.url) {
      res.writeHead(503, { 'cache-control': 'no-store', connection: 'close' }).end('Application unavailable');
      return;
    }
    const visitorHost = req.headers[appHostHeader];
    if (visitorHost !== undefined && (typeof visitorHost !== 'string'
        || !/^(?=.{4,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(visitorHost)
        || !visitorHost.startsWith(release.project + '.'))) {
      res.writeHead(503, { 'cache-control': 'no-store', connection: 'close' }).end('Application unavailable');
      return;
    }
    res.setHeader(releaseHeader, identity);
    const [rawPath, query = ''] = req.url.split(/\?(.*)/s, 2);
    if (rawPath === '/__logs') {
      const detail = req.method === 'GET' && visitorHost === undefined ? await logs?.().catch(() => undefined) : undefined;
      res.writeHead(detail === undefined ? 409 : 200, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
        .end(detail);
      return;
    }
    if (rawPath === '/__ready' && ready) {
      const healthy = await ready().catch(() => false);
      res.writeHead(healthy ? 200 : 503, { 'cache-control': 'no-store' }).end();
      return;
    }
    let bytes = 0;
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > bodyLimit) {
          res.writeHead(413, { connection: 'close' }).end('Request too large');
          return;
        }
        chunks.push(chunk);
      }
      const response = await forward({
        requestContext: { domainName: visitorHost ?? publicHost, http: { method: req.method } },
        rawPath, rawQueryString: query,
        headers: Object.fromEntries(Object.entries(req.headers).map(([name, value]) =>
          [name, Array.isArray(value) ? value.join(', ') : value])),
        body: Buffer.concat(chunks).toString('base64'),
        isBase64Encoded: true,
      }, '127.0.0.1', typeof backend === 'number' ? backend : 0, undefined, undefined,
      typeof backend === 'string' ? backend : undefined, true);
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined) res.setHeader(name, value);
      }
      if (response.cookies?.length) res.setHeader('set-cookie', response.cookies);
      res.statusCode = response.statusCode;
      res.end(Buffer.from(response.body, response.isBase64Encoded ? 'base64' : 'utf8'));
    } catch {
      res.writeHead(503, { connection: 'close' }).end('Application unavailable');
    }
  };
  return { identity, handle };
}

const serverOptions = { requestTimeout: 5_000, headersTimeout: 2_000 };

export function createReleaseOrigin(...args: Parameters<typeof releaseOrigin>) {
  return createServer(serverOptions, releaseOrigin(...args).handle);
}

export function createSharedOrigin() {
  const routes = new Map<string, RequestListener>();
  return {
    server: createServer(serverOptions, (req, res) => {
      const key = req.headers[releaseHeader];
      const route = typeof key === 'string' ? routes.get(key) : undefined;
      if (route) route(req, res);
      else res.writeHead(503, { 'cache-control': 'no-store', connection: 'close' }).end('Application unavailable');
    }),
    register(...args: Parameters<typeof releaseOrigin>) {
      const { identity, handle } = releaseOrigin(...args);
      if (routes.has(identity)) throw new Error('Managed origin identity is already registered.');
      routes.set(identity, handle);
      return () => { routes.delete(identity); };
    },
  };
}

if (import.meta.main) {
  const [listen, listenPort, backend, host, project, archiveSha256, activation, ...extra] = process.argv.slice(2);
  const port = Number(listenPort);
  if (extra.length || !isIPv4(listen ?? '') || listen === '0.0.0.0' || !Number.isInteger(port)
      || port < 1024 || port > 65535 || port === Number(backend) || !host || !project || !archiveSha256) {
    throw new Error('Usage: release-origin.ts <listen-ip> <listen-port> <loopback-port> <public-host> <project> <archive-sha256>');
  }
  createReleaseOrigin({ project, archiveSha256 }, host, backend?.startsWith('/') ? backend : Number(backend), activation)
    .listen(port, listen);
}
