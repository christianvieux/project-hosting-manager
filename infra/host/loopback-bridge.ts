import { connect, createServer } from 'node:net';

// This process enters the container's network namespace only. Its Unix
// listener lives in the host's private runtime directory.
const [socket, port] = process.argv.slice(2);
const server = createServer({ pauseOnConnect: true }, incoming => {
  const upstream = connect({ host: '127.0.0.1', port: Number(port) });
  incoming.on('error', () => upstream.destroy());
  upstream.on('error', () => incoming.destroy());
  incoming.on('close', () => upstream.destroy());
  upstream.on('close', () => incoming.destroy());
  incoming.setTimeout(5000, () => incoming.destroy());
  upstream.setTimeout(5000, () => upstream.destroy());
  incoming.pipe(upstream).pipe(incoming);
  incoming.resume();
});
server.maxConnections = 32;
server.listen(socket);
