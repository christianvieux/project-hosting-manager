import type { SrvRecord } from 'node:dns';
import { Resolver } from 'node:dns/promises';
import { BlockList, isIPv4 } from 'node:net';
import type { NetworkPolicy } from '../../src/catalog.ts';

export type Peer = { name: string; alias: string; port: number };
export type Discovery = { name: string; hosts: { name: string; port: number; weight: number; priority: number }[] };
export type NetworkSnapshot = { peers: Peer[]; discovery: Discovery[]; text: { name: string; entries: string[][] }[] };

const blocked = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, bits);

export function publicAddress(address: string, denied: Set<string>) {
  return isIPv4(address) && !blocked.check(address) && !denied.has(address);
}

type ApprovedResolver = {
  resolve4(host: string): Promise<string[]>;
  resolveSrv(host: string): Promise<SrvRecord[]>;
  resolveTxt(host: string): Promise<string[][]>;
  cancel(): void;
};

export function networkResolver(policy: Extract<NetworkPolicy, { mode: 'outbound' }>,
  resolver: ApprovedResolver = new Resolver({ timeout: 1500, tries: 2 }),
  own = new Set<string>()) {
  const aliases = new Map<string, string>();
  let routes = new Map<string, string[]>();
  async function resolve() {
    const discovery: Discovery[] = [];
    const text: NetworkSnapshot['text'] = [];
    const names = new Map<string, number>();
    function peer(name: string, port: number) {
      const existing = names.get(name);
      if (existing !== undefined && existing !== port) throw new Error('Conflicting outbound destination ports.');
      names.set(name, port);
    }
    await Promise.all(policy.destinations.map(async ({ host, port, srv }) => {
      if (!srv) return peer(host, port);
      const name = '_' + srv + '._tcp.' + host;
      const suffix = host.slice(host.indexOf('.') + 1);
      const [hosts, entries] = await Promise.all([
        resolver.resolveSrv(name),
        resolver.resolveTxt(host).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') return [];
          throw error;
        }),
      ]);
      if (!hosts.length || hosts.length > 16 || entries.flat().join('').length > 2048
          || hosts.some(member => member.port !== port || !member.name.endsWith('.' + suffix)
            || !/^(?:[a-z0-9-]{1,63}\.)+[a-z0-9-]{2,63}$/.test(member.name))) {
        throw new Error('Outbound DNS discovery returned an unapproved target.');
      }
      for (const member of hosts) peer(member.name, port);
      discovery.push({ name, hosts });
      text.push({ name: host, entries });
    }));
    if (names.size > 64) throw new Error('Too many outbound destinations.');
    const next = new Map<string, string[]>();
    const peers = await Promise.all([...names].map(async ([name, port]) => {
      const addresses = await resolver.resolve4(name);
      if (!addresses.length || addresses.some(address => !publicAddress(address, own))) {
        throw new Error('Outbound DNS returned a non-public address.');
      }
      if (!aliases.has(name)) {
        if (aliases.size >= 253) throw new Error('Outbound DNS exceeded the address budget.');
        aliases.set(name, '127.64.0.' + (aliases.size + 2));
      }
      const alias = aliases.get(name)!;
      next.set(alias + ':' + port, addresses);
      return { name, alias, port };
    }));
    routes = next;
    return { peers, discovery, text };
  }
  return { resolve, addresses: (alias: string, port: number) => routes.get(alias + ':' + port) ?? [],
    close: () => { routes.clear(); resolver.cancel(); } };
}
