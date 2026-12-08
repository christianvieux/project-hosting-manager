import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('the managed loopback bridge drains the response after the upstream closes', { timeout: 8000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'phm-bridge-'));
  const path = join(directory, 'app.sock');
  const body = Buffer.alloc(261_000, 'x');
  const headers = Buffer.from('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ' + body.length + '\r\n\r\n');
  const response = Buffer.concat([headers, body]);
  const upstream = createServer(socket => socket.once('data', () => socket.end(response)));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const bridge = spawn(process.execPath, [
    fileURLToPath(new URL('../infra/host/loopback-bridge.ts', import.meta.url)), path, String(address.port),
  ], { stdio: 'ignore' });
  const closed = once(bridge, 'close');

  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await access(path).then(() => true, () => false)) break;
      await pause(20);
    }
    await access(path);
    for (const halfClose of [false, true]) {
      const client = connect({ path, allowHalfOpen: true });
      try {
        const chunks: Buffer[] = [];
        client.pause();
        client.on('data', chunk => chunks.push(chunk));
        const received = once(client, 'end', { signal: AbortSignal.timeout(3000) });
        // A delayed reader fills the Unix socket buffer before the TCP peer finishes.
        const request = 'GET /app/assets/main.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n';
        if (halfClose) client.end(request);
        else client.write(request);
        await pause(150);
        client.resume();
        await received;
        const actual = Buffer.concat(chunks);
        assert.equal(actual.length, response.length);
        assert.ok(actual.equals(response));
      } finally {
        client.destroy();
      }
    }
  } finally {
    bridge.kill();
    await closed;
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
