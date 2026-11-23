import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';

const listen = process.env.PHM_PRIVATE_IP;
const listenPort = Number(process.env.PHM_COMPANY_PROXY_PORT ?? '8080');
if (!isIPv4(listen) || listen === '0.0.0.0' || !Number.isInteger(listenPort)) throw new Error('Invalid listener.');
const allowed = /^\/app(?:\/(?:[A-Za-z0-9_-]+)(?:\.[A-Za-z0-9_-]+)*)*\/?$/;
const max = 1024 * 1024;

createServer(async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  const route = req.url?.split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end('Method not allowed');
    return;
  }
  if (route !== '/__ready' && !allowed.test(route ?? '')) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const originPath = route === '/__ready' ? '/' : route.slice(4) || '/';
    const origin = await fetch('http://127.0.0.1:3000' + originPath, {
      signal: AbortSignal.timeout(1800), redirect: 'manual', method: req.method,
    });
    if (origin.status >= 300 && origin.status < 400) throw new Error('Unexpected redirect.');
    if (route === '/__ready') {
      await origin.body?.cancel();
      res.writeHead(origin.status === 200 ? 200 : 503).end(origin.status === 200 ? 'ready' : 'unavailable');
      return;
    }
    const contentType = origin.headers.get('content-type') ?? 'text/plain; charset=utf-8';
    const chunks = [];
    let bytes = 0;
    for await (const chunk of origin.body ?? []) {
      bytes += chunk.byteLength;
      if (bytes > max) throw new Error('Response too large.');
      chunks.push(chunk);
    }
    let body = Buffer.concat(chunks);
    if (/^text\/html\b/i.test(contentType)) {
      body = body.toString('utf8').replace(/\b(href|src)=(["'])(\/(?!\/)[^"'<>]*)\2/g,
        (_, name, quote, path) => name + '=' + quote + '/app' + (path === '/' ? '' : path) + quote);
    }
    res.writeHead(origin.status, { 'content-type': contentType }).end(body);
  } catch {
    res.writeHead(503).end('Application temporarily unavailable');
  }
}).listen(listenPort, listen);
