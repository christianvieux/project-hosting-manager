import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { networkResolver, publicAddress } from '../infra/host/network-policy.ts';
import { writeOutboundResolver } from '../infra/host/outbound.ts';

test('the managed resolver stays readable by the container under a private service umask', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'phm-resolver-'));
  const original = process.umask(0o077);
  try {
    const file = await writeOutboundResolver(directory);
    assert.equal((await stat(file)).mode & 0o777, 0o444);
  } finally {
    process.umask(original);
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects private, metadata, IPv6 and host addresses even if DNS returns them', () => {
  const denied = new Set(['8.8.4.4']);
  for (const address of ['0.0.0.1', '10.86.1.10', '127.0.0.1', '169.254.169.254', '169.254.170.2',
    '100.100.100.200', '172.16.0.1', '192.168.1.1', '198.18.0.1', '224.0.0.1', '::ffff:8.8.8.8',
    'fd00:ec2::254', '2606:4700:4700::1111', '8.8.4.4']) {
    assert.equal(publicAddress(address, denied), false, address);
  }
  assert.equal(publicAddress('8.8.8.8', denied), true);
});

test('SRV and TXT discovery authorize only matching names, ports and public addresses', async () => {
  let member = 'one.cluster.example.com';
  let port = 27017;
  let address = '8.8.8.8';
  const relay = networkResolver({ mode: 'outbound', destinations: [
    { host: 'seed.cluster.example.com', port: 27017, srv: 'mongodb' },
  ] }, {
    resolveSrv: async () => [{ name: member, port, weight: 0, priority: 0 }],
    resolveTxt: async () => [['authSource=admin']],
    resolve4: async () => [address],
    cancel() {},
  });
  const first = await relay.resolve();
  const alias = first.peers[0].alias;
  assert.deepEqual(relay.addresses(alias, port), ['8.8.8.8']);
  assert.deepEqual(relay.addresses(alias, 443), []);
  assert.deepEqual(first.text[0].entries, [['authSource=admin']]);
  address = '1.1.1.1';
  assert.equal((await relay.resolve()).peers[0].alias, alias);
  assert.deepEqual(relay.addresses(alias, port), ['1.1.1.1']);
  member = 'two.cluster.example.com';
  assert.notEqual((await relay.resolve()).peers[0].alias, alias);
  assert.deepEqual(relay.addresses(alias, port), []);
  member = 'outside.example.com';
  await assert.rejects(relay.resolve(), /unapproved/);
  member = 'two.cluster.example.com';
  port = 443;
  await assert.rejects(relay.resolve(), /unapproved/);
  port = 27017;
  address = '169.254.169.254';
  await assert.rejects(relay.resolve(), /non-public/);
});
