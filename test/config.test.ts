import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadProjects, validateProjectConfig, type ProjectConfig } from '../src/config.ts';

const service: ProjectConfig['services'][number] = {
  id: 'web',
  repository: {
    url: 'https://example.com/apps/demo',
    commit: '75be87fefad659ef3c26ba78394571f0e009c363',
  },
  runtime: 'nodejs24',
  startup: ['node', 'src/server.mjs'],
  port: 8080,
  environment: { PORT: '8080' },
  health: {
    method: 'GET',
    path: '/health/ready',
    expectedStatus: 200,
    intervalSeconds: 30,
    timeoutSeconds: 2,
    failureThreshold: 3,
  },
  volumes: [{ id: 'data', mountPath: '/app/data' }],
};

const project: ProjectConfig = {
  id: 'demo',
  services: [service],
  lifecycle: { idleTimeoutMinutes: 15, maxRuntimeMinutes: 45 },
  deployment: { public: 'review-required', reason: 'Awaiting review.' },
};

async function temporaryRegistry(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'phm-projects-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('validates a project with multiple services, repositories, and volumes', () => {
  const input = {
    ...project,
    services: [
      { ...service, volumes: [...service.volumes, { id: 'cache', mountPath: '/app/cache' }] },
      {
        ...service,
        id: 'worker',
        repository: { ...service.repository, url: 'https://example.com/apps/worker' },
        startup: ['node', 'worker.js', '--label', 'west & east'],
        volumes: [],
      },
    ],
  };
  assert.deepEqual(validateProjectConfig(input), input);
});

test('loads the pinned company website with its public deployment block', async () => {
  const projects = await loadProjects();
  const company = projects.find(({ id }) => id === 'company-website');
  assert.ok(company);
  assert.equal(company.deployment.public, 'blocked');
  assert.match(company.deployment.reason, /1 critical, 5 high, and 1 moderate/);
  assert.deepEqual(company.lifecycle, { idleTimeoutMinutes: 20, maxRuntimeMinutes: 60 });
  assert.equal(company.services.length, 1);
  assert.deepEqual(company.services[0], {
    id: 'web',
    repository: {
      url: 'https://github.com/christianvieux/company-web-site-lab',
      commit: '0af787fefad659ef3c26ba78394571f0e009c363',
    },
    runtime: 'nodejs24',
    startup: ['node', 'server.js'],
    port: 3000,
    environment: { NODE_ENV: 'production', PORT: '3000' },
    health: { ...service.health, path: '/' },
    volumes: [],
  });
});

test('rejects duplicate project IDs across JSON files', async (t) => {
  const directory = await temporaryRegistry(t);
  const source = JSON.stringify(project);
  await Promise.all([
    writeFile(join(directory, 'one.json'), source),
    writeFile(join(directory, 'two.json'), source),
  ]);
  await assert.rejects(loadProjects(directory), /duplicate project id "demo"/);
});

test('reports the filename with invalid JSON or schema errors', async (t) => {
  const directory = await temporaryRegistry(t);
  const path = join(directory, 'broken.json');
  await writeFile(path, '{ invalid');
  await assert.rejects(loadProjects(directory), /broken\.json: invalid JSON/);
  await writeFile(path, JSON.stringify({ ...project, id: null }));
  await assert.rejects(loadProjects(directory), /broken\.json\.id: invalid string/);
});

const invalidProjects: [name: string, input: unknown, error: RegExp][] = [
  ['null project', null, /expected an object/],
  ['empty services', { ...project, services: [] }, /services: expected a nonempty array/],
  ['unexpected field', { ...project, extra: true }, /unexpected field "extra"/],
  ['unsafe project ID', { ...project, id: '../demo' }, /project\.id/],
  ['duplicate service ID', { ...project, services: [service, service] }, /duplicate service id "web"/],
  ['zero idle limit', { ...project, lifecycle: { ...project.lifecycle, idleTimeoutMinutes: 0 } }, /idleTimeoutMinutes/],
  ['fractional maximum', { ...project, lifecycle: { ...project.lifecycle, maxRuntimeMinutes: 20.5 } }, /maxRuntimeMinutes/],
  ['idle limit over maximum', { ...project, lifecycle: { ...project.lifecycle, maxRuntimeMinutes: 14 } }, /must not exceed/],
  ['missing block reason', { ...project, deployment: { public: 'blocked' } }, /deployment\.reason/],
];

for (const [name, input, error] of invalidProjects) {
  test(`rejects ${name}`, () => assert.throws(() => validateProjectConfig(input), error));
}

const invalidServices: [name: string, fields: Record<string, unknown>, error: RegExp][] = [
  ['unsupported runtime', { runtime: 'nodejs20' }, /runtime/],
  ['unpinned repository', { repository: { ...service.repository, commit: 'main' } }, /repository\.commit/],
  ['non-HTTPS repository', { repository: { ...service.repository, url: 'file:///repo' } }, /repository\.url/],
  ['inline credentials', { repository: { ...service.repository, url: 'https://user:pass@example.com/repo' } }, /repository\.url/],
  ['shell command', { startup: 'node server.js' }, /startup/],
  ['Node runtime flags', { startup: ['node', '--require=evil.js'] }, /startup\[1\]/],
  ['entry point traversal', { startup: ['node', '../server.js'] }, /startup\[1\]/],
  ['port beyond TCP range', { port: 65536 }, /\.port/],
  ['mismatched PORT', { environment: { PORT: '80' } }, /environment\.PORT/],
  ['invalid environment key', { environment: { 'BAD=KEY': 'value' } }, /environment key/],
  ['control character in environment value', { environment: { VALUE: 'a\0b' } }, /environment\.VALUE/],
  ['external health URL', { health: { ...service.health, path: '//example.com/path' } }, /health\.path/],
  ['encoded health traversal', { health: { ...service.health, path: '/%2e%2e' } }, /health\.path/],
  ['invalid health status', { health: { ...service.health, expectedStatus: 600 } }, /expectedStatus/],
  ['health timeout equal to interval', { health: { ...service.health, timeoutSeconds: 30 } }, /less than the interval/],
  ['zero health failure threshold', { health: { ...service.health, failureThreshold: 0 } }, /failureThreshold/],
  ['unsafe mount target', { volumes: [{ id: 'data', mountPath: '/app/..' }] }, /mountPath/],
  ['duplicate volume ID', { volumes: [...service.volumes, { id: 'data', mountPath: '/cache' }] }, /duplicate volume id/],
  ['duplicate mount target', { volumes: [...service.volumes, { id: 'cache', mountPath: '/app/data' }] }, /duplicate mount path/],
];

for (const [name, fields, error] of invalidServices) {
  test(`rejects ${name}`, () => {
    const input = { ...project, services: [{ ...service, ...fields }] };
    assert.throws(() => validateProjectConfig(input), error);
  });
}
