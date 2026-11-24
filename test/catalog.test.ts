import assert from 'node:assert/strict';
import test from 'node:test';
import { validateContract } from '../src/catalog.ts';

const base = {
  version: 1,
  id: 'catalog-demo',
  sources: [{ url: 'https://example.invalid/acme/web', commit: 'a'.repeat(40) }],
  services: [{ id: 'web', image: 'sha256:' + 'b'.repeat(64), port: 4319, memoryMiB: 128,
    health: { path: '/__ready', status: 200 } }],
  runtime: { mode: 'docker' },
  environment: { required: [], secrets: [{ name: 'APP_SESSION_KEY', parameter: '/phm/apps/catalog-demo/APP_SESSION_KEY' }] },
  lifecycle: { idleTimeoutMinutes: 20, maxRuntimeMinutes: 60, stopSeconds: 12 },
  routing: { path: '/app', cookies: ['catalog-demo.sid'] },
  release: { archiveSha256: 'c'.repeat(64), bytes: 2048 },
};

test('validates an immutable Docker release and keeps Parameter Store references out of local defaults', () => {
  assert.equal(validateContract(base).environment.secrets[0].local, false);
});

test('rejects an unpinned image, a native cloud release, embedded secret values, and another app namespace', () => {
  for (const input of [
    { ...base, services: [{ ...base.services[0], image: 'example:latest' }] },
    { ...base, runtime: { mode: 'native', driver: { entry: 'bin/web.mjs', sha256: 'a'.repeat(64), args: [] } } },
    { ...base, environment: { required: [], secrets: [{ ...base.environment.secrets[0], value: 'fixture-only' }] } },
    { ...base, environment: { required: [], secrets: [{ ...base.environment.secrets[0], parameter: '/phm/apps/different/APP_SESSION_KEY' }] } },
    { ...base, lifecycle: { ...base.lifecycle, maxRuntimeMinutes: 61 } },
  ]) assert.throws(() => validateContract(input), /Invalid contract/);
});

test('requires a portable production Docker profile with exact non-secret settings', () => {
  const production = { manifestSha256: 'd'.repeat(64), settings: { APP_MODE: 'demo' } };
  const contract = { ...base, environment: { ...base.environment, required: ['APP_MODE'] },
    release: { ...base.release, production } };
  assert.deepEqual(validateContract(contract).release?.production, production);
  for (const input of [
    { ...contract, release: { ...contract.release, production: { ...production, settings: {} } } },
    { ...contract, release: { ...contract.release, production: { ...production, settings: { ...production.settings, UNKNOWN: 'x' } } } },
    { ...contract, services: [{ ...base.services[0], memoryMiB: 257 }] },
    { ...contract, services: [...base.services, { ...base.services[0], id: 'other', port: 4318 }] },
    { ...contract, routing: { ...contract.routing, path: '/' } },
  ]) assert.throws(() => validateContract(input), /Invalid contract/);
});
