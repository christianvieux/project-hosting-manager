import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { productionRelease, type Contract } from '../../src/catalog.ts';
import { verifyReleaseArchive } from './verify-release.ts';

export async function verifyProductionArchive(archive: string, contract: Contract) {
  const release = productionRelease(contract);
  const info = await lstat(archive);
  if (!info.isFile() || info.size !== release.bytes) throw new Error('Archive length differs from the approved release.');
  await checkExpandedArchive(archive);
  const source = contract.sources[0];
  return verifyReleaseArchive(archive, {
    project: contract.id, archiveSha256: release.archiveSha256, image: 'sha256:' + release.production.manifestSha256,
    repository: source.url, revision: source.commit, localImage: contract.services[0].image!,
    secretNames: contract.environment.secrets.map(secret => secret.name),
  });
}

export async function checkExpandedArchive(archive: string) {
  await pipeline(createReadStream(archive), createGunzip(), async stream => {
    let bytes = 0;
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > 768 * 1024 ** 2) throw new Error('Expanded Docker archive exceeds 768 MiB.');
    }
  }, { signal: AbortSignal.timeout(45_000) });
}
