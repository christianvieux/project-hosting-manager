import { createConnection, createServer, type Socket } from 'node:net';

export function createMongoRelay(host: string, port: number) {
  const sockets = new Set<Socket>();
  const server = createServer(client => {
    const peer = createConnection({ host, port, family: 4 });
    sockets.add(client);
    const finish = () => { peer.destroy(); client.destroy(); };
    client.on('error', finish).on('close', () => {
      sockets.delete(client);
      finish();
    }).setTimeout(30_000, finish);
    peer.on('error', finish).on('close', finish).setTimeout(30_000, finish);
    client.pipe(peer).pipe(client);
  });
  server.maxConnections = 16;
  return {
    server,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
