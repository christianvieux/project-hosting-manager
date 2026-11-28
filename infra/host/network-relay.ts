// Runs in the container's loopback-only namespace. Host connections are opened
// by the parent after receiving a socket handle and its approved listener identity.
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer, type Server } from 'node:net';
import { dnsAnswer } from './network-dns.ts';
import type { NetworkSnapshot } from './network-policy.ts';

if (!process.send) throw new Error('The managed relay requires a host parent.');
const send = process.send.bind(process);
const resolverIp = '127.0.0.53';
let snapshot: NetworkSnapshot = { peers: [], discovery: [], text: [] };
const listeners = new Map<string, Server>();
const udp = createSocket('udp4');
udp.on('message', (query, source) => {
  const answer = dnsAnswer(query, snapshot, 512);
  if (answer) udp.send(answer, source.port, source.address);
});
udp.on('error', () => process.exit(1));
udp.bind(53, resolverIp);
const dns = createServer(socket => {
  let query = Buffer.alloc(0);
  socket.setTimeout(2000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.on('data', data => {
    if (query.length + data.length > 4098) return socket.destroy();
    query = Buffer.concat([query, data]);
    if (query.length < 2 || query.length < query.readUInt16BE(0) + 2) return;
    const answer = dnsAnswer(query.subarray(2, query.readUInt16BE(0) + 2), snapshot, 8192);
    if (!answer) return socket.destroy();
    const prefix = Buffer.alloc(2);
    prefix.writeUInt16BE(answer.length);
    socket.end(Buffer.concat([prefix, answer]));
  });
});
dns.maxConnections = 32;
dns.listen(53, resolverIp);
await Promise.all([once(udp, 'listening'), once(dns, 'listening')]);
dns.on('error', () => process.exit(1));

process.on('disconnect', () => process.exit(0));
process.on('message', async (next: NetworkSnapshot) => {
  try {
    const wanted = new Set(next.peers.map(({ alias, port }) => alias + ':' + port));
    for (const [key, listener] of listeners) {
      if (wanted.has(key)) continue;
      listener.close();
      listeners.delete(key);
    }
    for (const { alias, port } of next.peers) {
      const key = alias + ':' + port;
      if (listeners.has(key)) continue;
      const listener = createServer({ pauseOnConnect: true }, socket => {
        if (!process.connected) return socket.destroy();
        socket.on('error', () => socket.destroy());
        send({ alias, port }, socket, { keepOpen: false }, error => {
          if (error) socket.destroy();
        });
      });
      listener.maxConnections = 24;
      listener.listen(port, alias);
      await once(listener, 'listening');
      listener.on('error', () => process.exit(1));
      listeners.set(key, listener);
    }
    snapshot = next;
    send({ ready: true });
  } catch {
    process.exit(1);
  }
});
