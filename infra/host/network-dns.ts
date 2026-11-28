import type { NetworkSnapshot } from './network-policy.ts';

function dnsName(name: string) {
  return Buffer.concat([...name.split('.').map(label => Buffer.concat([Buffer.of(label.length), Buffer.from(label)])), Buffer.of(0)]);
}

function record(pointer: number, type: number, data: Buffer) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(pointer, 0);
  header.writeUInt16BE(type, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt32BE(5, 6);
  header.writeUInt16BE(data.length, 10);
  return Buffer.concat([header, data]);
}

export function dnsAnswer(query: Buffer, snapshot: NetworkSnapshot, maxLength: number) {
  if (query.length < 17 || query.length > 4096 || (query.readUInt16BE(2) & 0xf800) || query.readUInt16BE(4) !== 1
      || query.readUInt16BE(6) || query.readUInt16BE(8)) return;
  let end = 12;
  const labels = [];
  while (end < query.length && query[end] !== 0) {
    const length = query[end++];
    if (length > 63 || end + length > query.length || end + length > 266) return;
    const label = query.toString('latin1', end, end + length);
    if (!/^[a-zA-Z0-9_-]+$/.test(label)) return;
    labels.push(label.toLowerCase());
    end += length;
  }
  end++;
  if (end + 4 > query.length || query.readUInt16BE(end + 2) !== 1) return;
  const type = query.readUInt16BE(end);
  const name = labels.join('.');
  const peer = snapshot.peers.find(item => item.name === name);
  const service = snapshot.discovery.find(item => item.name === name);
  const text = snapshot.text.find(item => item.name === name);
  const answers = [];
  if (peer && type === 1) answers.push(record(0xc00c, type, Buffer.from(peer.alias.split('.').map(Number))));
  if (service && type === 33) {
    for (const host of service.hosts) {
      const prefix = Buffer.alloc(6);
      prefix.writeUInt16BE(host.priority, 0);
      prefix.writeUInt16BE(host.weight, 2);
      prefix.writeUInt16BE(host.port, 4);
      answers.push(record(0xc00c, type, Buffer.concat([prefix, dnsName(host.name)])));
    }
  }
  if (text && type === 16) {
    for (const entry of text.entries) {
      const strings = entry.map(value => Buffer.from(value));
      if (strings.some(value => value.length > 255)) return;
      answers.push(record(0xc00c, type, Buffer.concat(strings.flatMap(value => [Buffer.of(value.length), value]))));
    }
  }
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  const question = query.subarray(12, end + 4);
  const truncated = header.length + question.length + answers.reduce((size, answer) => size + answer.length, 0) > maxLength;
  const flags = 0x8480 | (query.readUInt16BE(2) & 0x0100) | (truncated ? 0x0200 : 0);
  header.writeUInt16BE(flags | (peer || service || text ? 0 : 3), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(truncated ? 0 : answers.length, 6);
  return Buffer.concat([header, question, ...(truncated ? [] : answers)]);
}
