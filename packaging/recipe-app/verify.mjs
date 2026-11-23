import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../../src/command.ts';
import source from './source.json' with { type: 'json' };

const [image, ...extra] = process.argv.slice(2);
if (!/^sha256:[a-f0-9]{64}$/.test(image ?? '') || extra.length) {
  throw new Error('Usage: node packaging/recipe-app/verify.mjs <reviewed-image-id>');
}
const mongoImage = 'mongo@sha256:479e85ced54ffb8a40dade1dcde2da2a9ae858515b9415e9cc54bfb8f0575d01';
const docker = (args, ms = 20_000) => runCommand('docker', args, process.env, AbortSignal.timeout(ms));
const info = JSON.parse(await docker(['image', 'inspect', '--format', '{{json .}}', image]));
assert.equal(info.Id, image);
assert.equal(info.Config.Labels?.['org.opencontainers.image.revision'], source.commit);
assert.equal(info.Config.User, '1000:1000');
assert.ok(!Object.keys(info.Config.Volumes ?? {}).length, 'image has no implicit volume mounts');

const workspace = fileURLToPath(new URL('../../.phm/', import.meta.url));
await mkdir(workspace, { recursive: true, mode: 0o700 });
const work = await mkdtemp(join(workspace, 'recipe-test-'));
const config = join(work, 'recipe.json');
const network = `phm-recipe-test-${randomUUID()}`;
const db = `${network}-db`;
const app = `${network}-app`;
const volume = `${network}-data`;
const secureOptions = [
  '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  '--log-driver', 'local', '--log-opt', 'max-size=1m', '--log-opt', 'max-file=1', '--log-opt', 'compress=false',
  '--pids-limit', '96',
];

async function waitFor(args, label) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await docker(args, 3_000);
      return;
    } catch {
      await pause(500);
    }
  }
  throw new Error(`${label} never became ready.`);
}

const startDb = () => docker([
  'run', '-d', '--name', db, '--network', network, '--network-alias', 'database',
  '--platform', 'linux/amd64', '--user', '999:999', '--memory', '512m', '--cpus', '1',
  ...secureOptions, '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m',
  '--tmpfs', '/data/configdb:rw,noexec,nosuid,nodev,size=16m',
  '--mount', `type=volume,src=${volume},dst=/data/db`,
  '--entrypoint', 'mongod', '--pull', 'never', mongoImage, '--bind_ip_all', '--wiredTigerCacheSizeGB', '0.25',
]);
const startApp = () => docker([
  'run', '-d', '--name', app, '--network', network, '--init', '--memory', '160m',
  '--cpus', '0.5', ...secureOptions, '--env', 'NODE_ENV=production',
  '--mount', `type=bind,src=${config},dst=/run/phm/recipe.json,readonly`, '--pull', 'never', image,
]);
const ready = () => waitFor([
  'exec', app, 'node', '-e',
  "fetch('http://127.0.0.1:8080/__ready', { signal: AbortSignal.timeout(1000) }).then(r => { if (!r.ok) process.exitCode = 1 })",
], 'Recipe');

async function peakMemory(name) {
  const bytes = await docker(['exec', name, 'cat', '/sys/fs/cgroup/memory.peak']).catch(() => '');
  if (/^\d+$/.test(bytes.trim())) return `${Math.ceil(Number(bytes) / 1024 ** 2)} MiB`;
  return 'unavailable';
}

const route = stripTypeScriptTypes(await readFile(new URL('../../infra/runtime/routing.ts', import.meta.url), 'utf8'));
const routeUrl = 'data:text/javascript;base64,' + Buffer.from(route).toString('base64');
const smoke = (await readFile(new URL('./smoke.mjs', import.meta.url), 'utf8')).replace('phm-routing', routeUrl);
function runSmoke(call) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', '-i', app, 'node', '--input-type=module', '-'], {
      shell: false,
      signal: AbortSignal.timeout(60_000),
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'));
      else reject(new Error('Recipe HTTP checks failed. ' + Buffer.concat(stderr).toString('utf8').split('\n')[0]));
    });
    child.stdin.end(`${smoke}\ntry { console.log(JSON.stringify(await ${call})); }\n`
      + "catch (error) { console.error(error.message.split('\\n')[0]); process.exitCode = 1; }\n");
  });
}

async function stop(name) {
  await docker(['stop', '--time', '12', name]);
  assert.equal((await docker(['inspect', '--format', '{{.State.ExitCode}}', name])).trim(), '0');
  await docker(['rm', name]);
}

const cleanup = [
  ['container', app, ['rm', '-f', app]],
  ['container', db, ['rm', '-f', db]],
  ['network', network, ['network', 'rm', network]],
  ['volume', volume, ['volume', 'rm', volume]],
];
try {
  await assert.rejects(docker(['run', '--rm', '--network', 'none', '--pull', 'never', image]),
    /Recipe startup failed\./);
  await writeFile(config, JSON.stringify({
    publicOrigin: 'http://127.0.0.1:8080',
    mongoUri: 'mongodb://database:27017/phm_recipe_test',
    sessionSecret: randomBytes(32).toString('hex'),
  }), { mode: 0o600 });
  await chmod(config, 0o444);
  await docker(['network', 'create', '--internal', '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', network]);
  await docker(['volume', 'create', volume]);
  await startDb();
  await waitFor(['exec', db, 'mongosh', '--quiet', '--eval', 'quit(db.adminCommand({ ping: 1 }).ok === 1 ? 0 : 1)'], 'MongoDB');
  await startApp();
  await ready();
  const saved = JSON.parse(await runSmoke('create()'));
  console.log('Verified Recipe assets, authorization, request limits, and database writes through PHM routing.');
  console.log(`Fixture peak memory, including test processes: Recipe ${await peakMemory(app)}, MongoDB ${await peakMemory(db)}.`);
  await stop(app);
  await stop(db);
  await startDb();
  await waitFor(['exec', db, 'mongosh', '--quiet', '--eval', 'quit(db.adminCommand({ ping: 1 }).ok === 1 ? 0 : 1)'], 'MongoDB');
  await startApp();
  await ready();
  await runSmoke(`restart(${JSON.stringify(saved)})`);
  await stop(app);
  await stop(db);
  console.log('Verified restart persistence, session invalidation, login, deletion, and clean shutdown.');
} catch (error) {
  const state = await docker(['inspect', '--format', '{{.State.Status}}', app]).catch(() => '');
  if (state) console.error('Recipe container state: ' + state.trim());
  throw error;
} finally {
  const failures = [];
  for (const [kind, name, args] of cleanup) {
    try {
      await docker(args);
    } catch (error) {
      if (!/No such (?:container|network|volume)|not found/i.test(error.message)) failures.push(`${kind} ${name}`);
    }
  }
  await rm(work, { recursive: true, force: true });
  if (failures.length) throw new Error('Recipe acceptance cleanup failed for ' + failures.join(', '));
}
