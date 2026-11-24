import { createServer } from 'node:http';

const port = Number(process.env.PORT ?? 4329);
const host = process.env.HOST || '0.0.0.0';

createServer((request, response) => {
  if (request.method !== 'GET') {
    response.writeHead(405, { allow: 'GET' }).end();
  } else if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('ready\n');
  } else if (request.url === '/' || request.url === '/app' || request.url === '/app/') {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Hello from PHM.\n');
  } else {
    response.writeHead(404).end();
  }
}).listen(port, host, () => console.log('Hello server is listening.'));
