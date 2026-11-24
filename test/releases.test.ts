import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseRelease, leasedRelease, loadReleaseCatalog } from '../infra/runtime/releases.ts';

const digest = 'a'.repeat(64);

test('the release catalog defaults to legacy Company and rejects unapproved projects', () => {
  const catalog = loadReleaseCatalog(undefined);
  assert.deepEqual(chooseRelease(catalog, undefined), {});
  assert.deepEqual(chooseRelease(catalog, 'company-website'), {});
  assert.equal(chooseRelease(catalog, 'recipe-app'), undefined);
  assert.equal(chooseRelease(catalog, ''), undefined);
  assert.equal(chooseRelease(catalog, 'company-website,recipe-app'), undefined);
});

test('stored managed leases resolve only their approved release', () => {
  const catalog = loadReleaseCatalog(JSON.stringify({
    'recipe-app': { archiveSha256: digest, cookies: ['phm.recipe.sid'] },
  }));
  const target = chooseRelease(catalog, 'recipe-app');
  assert.deepEqual(target, {
    release: { project: 'recipe-app', archiveSha256: digest },
    origin: { identity: `recipe-app:${digest}`, cookies: ['phm.recipe.sid'] },
  });
  assert.deepEqual(leasedRelease(catalog, target?.release), target);
  assert.equal(leasedRelease(catalog, { project: 'recipe-app', archiveSha256: 'b'.repeat(64) }), undefined);
  assert.equal(leasedRelease(catalog, null), undefined);
});

test('malformed catalog bindings fail configuration validation', () => {
  const invalid = [
    { 'company-website': { archiveSha256: digest, cookies: [] } },
    { 'recipe-app': { archiveSha256: 'current', cookies: [] } },
    { 'recipe-app': { archiveSha256: digest, cookies: ['a', 'a'] } },
    { 'recipe-app': { archiveSha256: digest, cookies: ['a=b'] } },
    { 'recipe-app': { archiveSha256: digest, cookies: [], port: 1234 } },
    {
      'recipe-app': { archiveSha256: digest, cookies: ['shared.sid'] },
      'famous-quotes': { archiveSha256: digest, cookies: ['shared.sid'] },
    },
  ];
  for (const entry of invalid) assert.throws(() => loadReleaseCatalog(JSON.stringify(entry)), /Invalid/);
});
