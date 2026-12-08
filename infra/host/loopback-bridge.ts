import { connect, createServer } from 'node:net';

// This process enters the container's network namespace only. Its Unix
// listener lives in the host's private runtime directory.
const [socket, port] = process.argv.slice(2);
const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, incoming => {
  const upstream = connect({ host: '127.0.0.1', port: Number(port), allowHalfOpen: true });
  const abort = () => {
    incoming.destroy();
    upstream.destroy();
  };
  incoming.on('error', abort);
  upstream.on('error', abort);
  incoming.setTimeout(5000, abort);
  upstream.setTimeout(5000, abort);
  // Each pipe ends its destination after queued writes have drained.
  // Destroying a peer on a clean close can discard the end of a response.
  incoming.pipe(upstream).pipe(incoming);
  incoming.resume();
});
server.maxConnections = 32;
server.listen(socket);
