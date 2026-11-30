import { spawn } from 'node:child_process';
import { chmod, writeFile } from 'node:fs/promises';
import { createConnection, isIPv4, Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { NetworkPolicy } from '../../src/catalog.ts';
import type { DockerCommand } from '../../src/docker.ts';
import { openContainerNetwork } from './container-network.ts';
import { networkResolver } from './network-policy.ts';

const name = (project?: string) => 'phm-managed-network' + (project ? '-' + project : '');
const label = 'io.phm.runtime=network';
const relay = fileURLToPath(new URL('./network-relay.ts', import.meta.url));

export async function writeOutboundResolver(work: string) {
  const path = join(work, 'resolv.conf');
  await writeFile(path, 'nameserver 127.0.0.53\noptions timeout:2 attempts:2\n', { flag: 'wx', mode: 0o600 });
  // The managed service has a private umask. The container needs to read this bind mount as UID 1000.
  await chmod(path, 0o444);
  return path;
}

export async function cleanupOutbound(docker: DockerCommand, project?: string) {
  const id = (await docker(['container', 'ls', '-aq', '--no-trunc', '--filter', 'name=^/' + name(project) + '$',
    '--filter', 'label=' + label])).trim();
  if (id) await docker(['container', 'rm', '--force', id]);
}

async function publicHostAddress(signal: AbortSignal) {
  const metadata = 'http://169.254.169.254/latest/';
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
  const token = await fetch(metadata + 'api/token', {
    method: 'PUT', headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '60' }, redirect: 'error', signal: deadline,
  });
  if (!token.ok) throw new Error('Could not identify the production host address.');
  const response = await fetch(metadata + 'meta-data/public-ipv4', {
    headers: { 'x-aws-ec2-metadata-token': await token.text() }, redirect: 'error', signal: deadline,
  });
  if (response.status === 404) return;
  const address = await response.text();
  if (!response.ok || !isIPv4(address)) throw new Error('Could not identify the production host address.');
  return address;
}

export async function prepareOutbound(docker: DockerCommand, image: string, work: string,
  policy: Extract<NetworkPolicy, { mode: 'outbound' }>, signal: AbortSignal, hostAddress = publicHostAddress, project?: string) {
  const own = new Set(Object.values(networkInterfaces()).flatMap(addresses => addresses?.map(info => info.address) ?? []));
  const publicIp = await hostAddress(signal);
  if (publicIp) own.add(publicIp);
  const resolver = networkResolver(policy, undefined, own);
  const initial = await resolver.resolve();
  const id = (await docker(['container', 'run', '--detach', '--rm', '--name', name(project), '--label', label, '--network', 'none',
    '--pull', 'never', '--read-only', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', '16', '--memory', '48m', '--cpus', '0.1', '--no-healthcheck', '--log-driver', 'none',
    '--mount', 'type=bind,source=' + process.execPath + ',target=/phm-node,readonly',
    '--env', 'NODE_OPTIONS=', '--env', 'NODE_PATH=', '--entrypoint', '/phm-node', image,
    '-e', 'setInterval(() => {}, 60000)'], signal)).trim();
  const namespace = await openContainerNetwork(docker, id, signal);
  const child = spawn('/usr/bin/nsenter', ['--net=/proc/self/fd/4', '--', process.execPath, relay],
    { shell: false, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc', namespace.fd] });
  await namespace.close();
  const lifecycle = new AbortController();
  let alive = true;
  const connections = new Set<Socket>();
  const closed = new Promise<void>(resolve => child.once('close', () => {
    alive = false;
    lifecycle.abort();
    resolve();
  }));
  child.on('error', () => { alive = false; lifecycle.abort(); });
  child.on('message', (message: { alias?: string; port?: number }, incoming) => {
    if (!(incoming instanceof Socket)) return;
    incoming.on('error', () => incoming.destroy());
    const port = message.port ?? 0;
    const addresses = resolver.addresses(message.alias ?? '', port);
    if (!alive || !addresses.length || connections.size >= 128) return incoming.destroy();
    const upstream = createConnection({ host: addresses[Math.floor(Math.random() * addresses.length)], port,
      family: 4, timeout: 6000 });
    connections.add(incoming);
    const close = () => { incoming.destroy(); upstream.destroy(); };
    incoming.once('close', () => { connections.delete(incoming); upstream.destroy(); });
    upstream.once('error', close);
    upstream.once('close', () => incoming.destroy());
    upstream.once('timeout', close);
    upstream.once('connect', () => {
      upstream.setTimeout(0);
      incoming.pipe(upstream).pipe(incoming);
      incoming.resume();
    });
  });
  const operation = AbortSignal.any([signal, lifecycle.signal]);
  function install(snapshot: Awaited<typeof initial>) {
    const deadline = AbortSignal.any([operation, AbortSignal.timeout(5000)]);
    return new Promise<void>((resolve, reject) => {
      deadline.throwIfAborted();
      function cleanup() {
        child.off('message', acknowledge);
        deadline.removeEventListener('abort', abort);
      }
      function acknowledge(message: { ready?: boolean }) {
        if (message?.ready !== true) return;
        cleanup();
        resolve();
      }
      function abort() {
        cleanup();
        reject(deadline.reason);
      }
      child.on('message', acknowledge);
      deadline.addEventListener('abort', abort, { once: true });
      child.send(snapshot, error => {
        if (error) lifecycle.abort(error);
      });
    });
  }
  let refreshing: Promise<void> | undefined;
  async function stop() {
    alive = false;
    lifecycle.abort();
    resolver.close();
    child.kill('SIGKILL');
    for (const socket of connections) socket.destroy();
    await closed;
    await refreshing;
  }
  try {
    const resolv = await writeOutboundResolver(work);
    await install(initial);
    refreshing = (async () => {
      while (!operation.aborted) {
        await pause(15_000, undefined, { signal: operation });
        await install(await resolver.resolve());
      }
    })().catch(() => {
      alive = false;
      resolver.close();
      child.kill('SIGKILL');
      for (const socket of connections) socket.destroy();
    });
    return { network: ['--network', 'container:' + id],
      mount: 'type=bind,source=' + resolv + ',target=/etc/resolv.conf,readonly', alive: () => alive, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
