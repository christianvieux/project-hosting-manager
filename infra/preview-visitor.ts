import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createController, isLive, managedStartupUpdate, startupStages, type Lease, type LeaseStore } from './runtime/lease.ts';
import { createVisitor, projectStatus, unavailableApplication } from './runtime/public.ts';
import { loadReleaseCatalog } from './runtime/releases.ts';
import { appPath, json, type GatewayEvent } from './runtime/routing.ts';
import { acknowledgeCleanup, appStore, createSharedController, defaultCapacity, projectLease, sessions,
  type HostRow, type HostStore } from './runtime/shared-host.ts';

const address = '127.0.0.1';
const port = Number(process.argv[2] ?? '4173');
if (!Number.isInteger(port) || port < 1024 || port > 65535 || process.argv.length > 3) {
  throw new Error('Usage: npm run preview:visitor -- [port from 1024 to 65535]');
}
const page = await readFile(new URL('./runtime/visitor.html', import.meta.url), 'utf8');
const projectIds = ['hello-web', 'sample-notes', 'sample-library'];
const catalog = loadReleaseCatalog(JSON.stringify(Object.fromEntries(projectIds.map(id => [id, {
  public: true, archiveSha256: 'a'.repeat(64), contractSha256: 'b'.repeat(64), cookies: [],
  idleTimeoutMinutes: 20, maxRuntimeMinutes: 60,
}]))), true);
const hosts = new Map([
  [address, { project: 'hello-web', scenario: 'start' }],
  ['localhost', { project: 'hello-web', scenario: 'start' }],
  ['hello.localhost', { project: 'hello-web', scenario: 'start' }],
  ['notes.localhost', { project: 'sample-notes', scenario: 'start' }],
  ['library.localhost', { project: 'sample-library', scenario: 'start' }],
  ['ready.localhost', { project: 'hello-web', scenario: 'ready' }],
  ['busy.localhost', { project: 'sample-notes', scenario: 'busy' }],
  ['stopping.localhost', { project: 'sample-library', scenario: 'stopping' }],
  ['failure.localhost', { project: 'sample-library', scenario: 'failure' }],
  ['timeout.localhost', { project: 'hello-web', scenario: 'timeout' }],
]);
let sharedRow: HostRow | undefined;
const sharedStore: HostStore = {
  async read() { return sharedRow; },
  async replace(previous, next) {
    if (previous?.version !== sharedRow?.version) return false;
    sharedRow = next;
    return true;
  },
};
let computeState = 'stopped';
const sharedPreview = createSharedController(sharedStore, {
  async state() { return computeState; },
  async start() { computeState = 'running'; },
  async stop() { computeState = 'stopped'; },
}, { ...defaultCapacity, memoryMiB: 1408 });
const staged = new Set<string>();
const sweep = setInterval(async () => {
  try {
    await sharedPreview.sweep();
    for (const [project, lease] of Object.entries(sessions(sharedRow))) {
      if (lease.phase === 'stopping' && lease.activation) await acknowledgeCleanup(sharedStore, project, lease.activation);
    }
  } catch (error) { console.error(error); }
}, 2500);
sweep.unref();

async function simulate(project: string, activation: Lease) {
  const store = appStore(sharedStore, project);
  for (const stage of [...startupStages, 'ready'] as const) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const previous = await store.read();
    const next = managedStartupUpdate(previous, activation, Date.now(), stage);
    if (next) await store.replace(previous, next);
  }
}

const responseFor = (status: () => ReturnType<typeof projectStatus>, visitor: ReturnType<typeof createVisitor>, project: string) =>
  async (event: GatewayEvent) => {
    if (appPath(event.rawPath) && event.requestContext.http.method === 'GET') {
      const current = status();
      if (current.state !== 'online') return unavailableApplication(event, current);
      return {
        statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        body: '<!doctype html><meta charset="utf-8"><title>PHM preview application</title>'
          + '<h1>Preview application is ready</h1><p>Project: ' + project + '</p>',
      };
    }
    return visitor(event, project);
  };

const apps = new Map(await Promise.all([...hosts].map(async ([hostname, { project, scenario }]) => {
  const entry = catalog.get(project)!;
  const host = hostname + ':' + port;
  if (scenario === 'start') {
    const status = () => {
      const lease = projectLease(sharedRow, project);
      return projectStatus(project, entry, lease, isLive(lease, Date.now()));
    };
    const visitor = createVisitor(page, async () => status(), async () => entry, async release => {
      const result = await sharedPreview.activate({ ...release,
        resources: { memoryMiB: 192, outbound: project !== 'sample-library', persistent: project === 'sample-library' } });
      const lease = projectLease(sharedRow, project);
      if (result === 'accepted' && lease?.activation && lease.readyAt === undefined && !staged.has(lease.activation)) {
        const activation = lease.activation;
        staged.add(activation);
        void simulate(project, lease).catch(console.error).finally(() => staged.delete(activation));
      }
      return result;
    }, console.error, 'http://' + host);
    return [host, responseFor(status, visitor, project)] as const;
  }
  let hostState = 'stopped';
  let lease: Lease | undefined;
  let failedOnce = false;
  let clockOffset = 0;
  const clock = () => Date.now() + clockOffset;
  const store: LeaseStore = {
    read: async () => lease,
    replace: async (previous, next) => {
      if (lease?.version !== previous?.version) return false;
      lease = next;
      return true;
    },
  };
  const controller = createController(store, {
    state: async () => hostState,
    start: async () => {
      hostState = 'running';
      const activation = lease!;
      const update = (stage: Parameters<typeof managedStartupUpdate>[3]) => {
        const next = managedStartupUpdate(lease, activation, clock(), stage);
        if (next) lease = next;
      };
      if (scenario === 'ready' || scenario === 'busy' || scenario === 'stopping') return update('ready');
      for (const [index, stage] of startupStages.entries()) setTimeout(() => update(stage), 1700 * (index + 1)).unref();
      setTimeout(async () => {
        if ((scenario === 'failure' || scenario === 'timeout') && !failedOnce) {
          failedOnce = true;
          if (scenario === 'failure') update('failed');
          else clockOffset += 5 * 60_000;
          await controller.sweep();
          setTimeout(() => {
            clockOffset += 60_000;
            void controller.sweep();
          }, 3000).unref();
        } else update('ready');
      }, 12_000).unref();
    },
    stop: async () => { hostState = 'stopped'; },
  }, clock);
  if (scenario === 'ready' || scenario === 'busy' || scenario === 'stopping') {
    const active = scenario === 'busy' ? catalog.get('hello-web')! : entry;
    await controller.activate(active.release);
    if (scenario === 'stopping') await controller.shutdown();
  }
  const status = () => projectStatus(project, entry, lease, isLive(lease, clock()), clock());
  const visitor = createVisitor(page, async () => status(), async () => entry, controller.activate,
    error => console.error(error), 'http://' + host);
  return [host, responseFor(status, visitor, project)] as const;
})));

createServer(async (request, response) => {
  const domainName = request.headers.host ?? '';
  const visit = apps.get(domainName);
  const method = request.method ?? '';
  const url = request.url ?? '';
  const rawPath = url.split('?', 1)[0]!;
  const rawQueryString = url.length > rawPath.length ? url.slice(rawPath.length + 1) : undefined;
  const result = visit ? await visit({
    requestContext: { domainName, http: { method } }, rawPath, rawQueryString,
    headers: { origin: request.headers.origin, 'sec-fetch-site': String(request.headers['sec-fetch-site'] ?? ''),
      'x-phm-launch': String(request.headers['x-phm-launch'] ?? ''),
      'sec-fetch-mode': String(request.headers['sec-fetch-mode'] ?? ''),
      'sec-fetch-dest': String(request.headers['sec-fetch-dest'] ?? '') },
  }) : json(404, { error: 'Use a local preview address.' });
  response.writeHead(result.statusCode, result.headers).end(result.body);
}).listen(port, address, () => {
  console.log('The three application hostnames share a simulated host. Other hostnames demonstrate individual lifecycle scenarios.');
  for (const hostname of hosts.keys()) {
    if (hostname !== 'localhost') console.log('http://' + hostname + ':' + port + '/');
  }
});
