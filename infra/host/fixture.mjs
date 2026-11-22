import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';

const ip = process.env.PHM_PRIVATE_IP;
if (!isIPv4(ip ?? '') || ip === '0.0.0.0') throw new Error('PHM_PRIVATE_IP must be a specific interface address.');

createServer(async (request, response) => {
  const path = new URL(request.url, 'http://fixture.internal').pathname;
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  if (path === '/__ready') return response.end('ready');
  if (path !== '/app' && path !== '/app/check') {
    response.statusCode = 404;
    return response.end('Not found');
  }
  if (path === '/app' && ['GET', 'HEAD'].includes(request.method)) {
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    return response.end('PHM routing fixture');
  }
  if (path === '/app/check' && request.method === 'POST') {
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) return response.destroy();
    }
    response.setHeader('content-type', 'application/json');
    response.setHeader('set-cookie', [
      'phm_fixture=ok; Path=/app; Secure; HttpOnly; SameSite=Strict',
      'phm_check=ok; Path=/app; Secure; HttpOnly; SameSite=Strict',
    ]);
    return response.end(JSON.stringify({
      bytes, method: request.method, authorization: Boolean(request.headers.authorization),
      cookie: /(?:^|;\s*)phm_fixture=ok(?:;|$)/.test(request.headers.cookie ?? ''),
    }));
  }
  response.statusCode = 405;
  response.end('Method not allowed');
}).listen(8080, ip);
