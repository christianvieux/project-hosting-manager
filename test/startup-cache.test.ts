import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { prepareVerifiedImage } from '../infra/host/image-cache.ts';
import { verifyProductionArchive } from '../infra/host/production-archive.ts';
import { managedStartupUpdate, type Lease } from '../infra/runtime/lease.ts';
import type { Contract } from '../src/catalog.ts';
import { probeContract, startContractContainer, waitForContract } from '../src/contract-docker.ts';
import { connectLocalDocker, type DockerCommand } from '../src/docker.ts';

const exec = promisify(execFile);
const contractSha = 'c'.repeat(64);
const digest = (id: number) => id.toString(16).padStart(64, '0');

test('managed readiness fences expired and replaced activations and preserves the idle clock', () => {
  const lease: Lease = { version: 'original', phase: 'active', day: 1, starts: 1, startedAt: 1000, activation: 'original',
    release: { project: 'demo', archiveSha256: digest(1), contractSha256: contractSha } };
  const image = managedStartupUpdate(lease, lease, 1500, 'image')!;
  assert.equal(image.progress, 'image');
  assert.equal(image.lastActivity, undefined);
  assert.equal(managedStartupUpdate(image, lease, 1700, 'artifact'), undefined);
  assert.equal(managedStartupUpdate({ ...image, activation: 'other' }, lease, 2000, 'ready'), undefined);
  assert.equal(managedStartupUpdate({ ...image, phase: 'stopping' }, lease, 2000, 'ready'), undefined);
  assert.equal(managedStartupUpdate({ ...image, release: { ...lease.release!, archiveSha256: digest(2) } },
    lease, 2000, 'ready'), undefined);
  assert.equal(managedStartupUpdate(image, lease, 301_000, 'ready'), undefined);
  const ready = managedStartupUpdate(image, lease, 2000, 'ready')!;
  assert.equal(ready.lastActivity, 2000);
  assert.notEqual(ready.version, image.version);
  assert.equal(managedStartupUpdate(ready, lease, 5000, 'ready'), undefined);
  assert.equal(managedStartupUpdate(ready, lease, 5000, 'readiness'), undefined);
  assert.equal(managedStartupUpdate(ready, lease, 5000, 'failed')?.progress, 'failed');
});

test('cache hits skip archive retrieval, eviction is scoped, rollback re-verifies and changed tags fail closed', async t => {
  const home = await mkdtemp(join(tmpdir(), 'phm-image-cache-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const tags = new Map([['unrelated', 'sha256:' + digest(100)]]);
  let loads = 0;
  const docker: DockerCommand = async (args) => {
    const [, action, , ref] = args;
    if (args[0] === 'info') return home;
    if (action === 'ls') return tags.get(args.at(-1)!.slice('reference='.length)) ?? '';
    if (action === 'inspect') return tags.get(args.at(-1)!) + ' 1234';
    if (action === 'load') { loads++; tags.set('source', 'sha256:' + ref); return ''; }
    if (action === 'tag') { tags.set(ref, args[2]); return ''; }
    assert.equal(action, 'rm');
    assert.match(args[2], /^phm-verified:/);
    tags.delete(args[2]);
    return '';
  };
  const marker = join(home, 'marker');
  const directory = join(home, 'receipts');
  async function prepare(id: number, contract = contractSha) {
    const archive = digest(id);
    const image = await prepareVerifiedImage({ docker, directory, archive, contract, signal: new AbortController().signal,
      observe() {}, retrieve: async () => ({ path: archive, tag: 'source', imageIds: ['sha256:' + archive], marker }) });
    tags.delete('source');
    await rm(marker, { force: true });
    return image;
  }
  for (const id of [1, 2, 3, 4]) await prepare(id);
  assert.equal((await readdir(directory)).length, 3);
  assert.equal(tags.has('phm-verified:' + digest(1)), false);
  assert.equal(tags.has('unrelated'), true);
  assert.equal(await prepare(4), 'sha256:' + digest(4));
  assert.equal(loads, 4);
  await prepare(1);
  assert.equal(loads, 5);
  await prepare(1, digest(7));
  assert.equal(loads, 6);
  tags.set('phm-verified:' + digest(1), 'sha256:' + digest(999));
  await assert.rejects(prepare(1, digest(7)), /cache tag has changed/);
  assert.equal(tags.get('phm-verified:' + digest(1)), 'sha256:' + digest(999));
});

test('real Docker repeats verified starts with a read-only secret and isolated SQLite persistence', {
  skip: process.env.PHM_DOCKER_CACHE_TEST !== '1', timeout: 180_000,
}, async t => {
  const docker = await connectLocalDocker();
  const project = 'cache-test-' + randomUUID().slice(0, 8);
  const home = await mkdtemp(join(tmpdir(), 'phm-cache-docker-'));
  const secrets = await mkdtemp('/dev/shm/phm-cache-test-');
  const state = join(home, 'data');
  const directory = join(home, 'receipts');
  const revision = 'a'.repeat(40);
  const source = { url: 'https://example.invalid/phm/cache-fixture', commit: revision };
  const tag = 'phm-managed/' + project + ':' + revision;
  const archive = join(home, 'app.tar.gz');
  const marker = join(home, 'marker');
  let retained = '';
  t.after(async () => {
    await docker(['container', 'rm', '-f', project]).catch(() => {});
    for (const ref of [tag, retained].filter(Boolean)) await docker(['image', 'rm', ref]).catch(() => {});
    await rm(home, { recursive: true, force: true });
    await rm(secrets, { recursive: true, force: true });
  });
  await mkdir(state, { mode: 0o700 });
  const secret = 'disposable-' + randomUUID();
  await writeFile(join(secrets, 'key'), secret, { mode: 0o400 });
  await chmod(secrets, 0o700);
  await writeFile(join(home, 'app.mjs'), `
    import { createServer } from 'node:http';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    const path = process.env.FIXTURE_KEY_FILE;
    let readOnly = false;
    try { writeFileSync(path, 'bad'); } catch (error) { readOnly = error.code === 'EROFS'; }
    const db = new DatabaseSync('/var/lib/phm-data/demo.db');
    db.exec('CREATE TABLE IF NOT EXISTS starts (id INTEGER); INSERT INTO starts VALUES (1)');
    createServer((req, res) => {
      if (req.url === '/health') return res.writeHead(204).end();
      res.end(JSON.stringify({ count: db.prepare('SELECT count(*) n FROM starts').get().n,
        secret: readFileSync(path, 'utf8').startsWith('disposable-'), readOnly }));
    }).listen(Number(process.env.PORT));
  `);
  const base = (await docker(['image', 'inspect', '--format', '{{index .RepoDigests 0}}', 'node:24-bookworm-slim'])).trim();
  await writeFile(join(home, 'Dockerfile'), [
    'FROM ' + base, `LABEL org.opencontainers.image.source="${source.url}" org.opencontainers.image.revision="${revision}"`,
    'COPY app.mjs /app.mjs', 'USER 1000:1000', 'CMD ["node", "/app.mjs"]', '',
  ].join('\n'));
  await docker(['build', '--pull=false', '--provenance=false', '--network=none', '--platform', 'linux/amd64', '-t', tag, home]);
  const image = (await docker(['image', 'inspect', '--format', '{{.Id}}', tag])).trim();
  await exec('docker', ['image', 'save', '--platform', 'linux/amd64', '--output', join(home, 'app.tar'), tag], { timeout: 120_000 });
  await exec('gzip', ['-n', join(home, 'app.tar')]);
  const index = JSON.parse((await exec('tar', ['-xOzf', archive, 'index.json'])).stdout);
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(archive)) hash.update(bytes);
  const archiveSha256 = hash.digest('hex');
  retained = 'phm-verified:' + archiveSha256;
  const contract: Contract = {
    version: 1, id: project, sources: [source], runtime: { mode: 'docker' },
    services: [{ id: 'web', port: 4100, containerPort: 4100, image, health: { path: '/health', status: 204 }, memoryMiB: 96 }],
    environment: { required: [], secrets: [{ name: 'FIXTURE_KEY', local: false, parameter: '/phm/apps/' + project + '/FIXTURE_KEY' }] },
    lifecycle: { idleTimeoutMinutes: 2, maxRuntimeMinutes: 4, stopSeconds: 2 }, routing: { path: '/app', cookies: [] },
    release: { archiveSha256, bytes: (await stat(archive)).size,
      production: { manifestSha256: index.manifests[0].digest.slice(7), settings: {} } },
  };
  await docker(['image', 'rm', tag]);
  for (const count of [1, 2]) {
    const start = performance.now();
    const events: string[] = [];
    const verified = await prepareVerifiedImage({ docker, directory, contract: contractSha, archive: archiveSha256,
      signal: new AbortController().signal, observe: (phase, hit) => events.push(phase + ':' + hit),
      retrieve: async () => ({ path: archive, ...await verifyProductionArchive(archive, contract), marker }) });
    const prepared = performance.now();
    assert.equal(verified, image);
    assert.deepEqual(events, count === 1 ? ['retrieve:false', 'load:false'] : ['load:true']);
    await startContractContainer(docker, contract, {
      name: project, label: 'io.phm.runtime=cache-test', image: verified,
      environment: ['FIXTURE_KEY_FILE=/run/test-secret/key'], network: ['--publish', '127.0.0.1::4100'], logs: false,
      mounts: ['type=bind,source=' + state + ',target=/var/lib/phm-data',
        'type=bind,source=' + secrets + ',target=/run/test-secret,readonly'],
    });
    const endpoint = (await docker(['container', 'port', project, '4100/tcp'])).trim();
    const port = Number(endpoint.split(':').at(-1));
    await waitForContract(() => probeContract({ ...contract, services: [{ ...contract.services[0], port }] }));
    const ready = performance.now();
    const response = await fetch('http://' + endpoint + '/app');
    assert.deepEqual(await response.json(), { count, secret: true, readOnly: true });
    const info = JSON.parse(await docker(['container', 'inspect', project]))[0];
    assert.equal(info.Config.User, '1000:1000');
    assert.equal(info.HostConfig.ReadonlyRootfs, true);
    assert.equal(info.HostConfig.LogConfig.Type, 'none');
    assert.doesNotMatch(JSON.stringify(info), new RegExp(secret));
    assert.doesNotMatch(await readFile(join(directory, archiveSha256), 'utf8'), new RegExp(secret));
    t.diagnostic(JSON.stringify({ activation: count, imageMs: Math.round(prepared - start), readyMs: Math.round(ready - start) }));
    await docker(['container', 'stop', '--time', '2', project]);
    if (count === 1) {
      await docker(['image', 'rm', tag]);
      await rm(marker);
      await rm(archive);
    }
  }
});
