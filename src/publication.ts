import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { archiveKey, artifactBucket, awsEnvironment, contractKey } from './artifacts.ts';
import { idPattern, productionRelease, readContract, releaseResources, requireApproval } from './catalog.ts';
import { runPrivateCommand } from './command.ts';
import { loadProjects } from './config.ts';
import { dataDirectory } from './paths.ts';
import { verifyProductionArchive } from '../infra/host/production-archive.ts';
import { catalogKey, legacyProject, loadReleaseCatalog } from '../infra/runtime/releases.ts';

export async function awsJson(args: string[], timeout = 15_000) {
  const output = await runPrivateCommand('aws', [...args, '--output', 'json'], {
    env: awsEnvironment(), signal: AbortSignal.timeout(timeout), capture: true,
  });
  return output.trim() ? JSON.parse(output) : undefined;
}

export async function readRuntimeRow(key: string, run = awsJson) {
  const table = process.env.PHM_LEASE_TABLE;
  if (!table || !/^[A-Za-z0-9_.-]{3,255}$/.test(table)) throw new Error('Set PHM_LEASE_TABLE to the PHM lease table.');
  const result = await run(['dynamodb', 'get-item', '--table-name', table, '--consistent-read',
    '--key', JSON.stringify({ pk: { S: key } })]);
  return { table, item: result?.Item };
}

async function updateCatalog(id: string, entry?: object) {
  const { table, item } = await readRuntimeRow(catalogKey);
  const current = item?.catalog.S as string | undefined;
  loadReleaseCatalog(current, true);
  const catalog = new Map(Object.entries(JSON.parse(current ?? '{}')));
  if (entry) catalog.set(id, entry);
  else if (!catalog.delete(id)) return false;
  const next = JSON.stringify(Object.fromEntries(catalog));
  loadReleaseCatalog(next, true);
  const names = { '#v': 'version' };
  const version = item ? item.version.S : undefined;
  await awsJson(['dynamodb', 'put-item', '--table-name', table, '--item', JSON.stringify({
    pk: { S: catalogKey }, version: { S: randomUUID() }, catalog: { S: next },
  }), ...(version ? ['--condition-expression', '#v = :old', '--expression-attribute-names', JSON.stringify(names),
    '--expression-attribute-values', JSON.stringify({ ':old': { S: version } })]
    : ['--condition-expression', 'attribute_not_exists(pk)'])]).catch(() => {
    throw new Error('Catalog write was rejected or unconfirmed. Inspect the catalog before retrying.');
  });
  return true;
}

async function putImmutable(key: string, file: string, hex: string) {
  const checksum = Buffer.from(hex, 'hex').toString('base64');
  const args = ['--bucket', artifactBucket(), '--key', key];
  try {
    await awsJson(['s3api', 'put-object', ...args, '--if-none-match', '*', '--server-side-encryption', 'AES256',
      '--checksum-sha256', checksum, '--body', file], 120_000);
  } catch {
    const head = await awsJson(['s3api', 'head-object', ...args, '--checksum-mode', 'ENABLED']).catch(() => undefined);
    if (head?.ChecksumSHA256 !== checksum) throw new Error('Immutable release upload was rejected or unconfirmed.');
  }
}

export async function publishRelease(id: string, archive: string, visitorAccess = false, expectedFingerprint?: string) {
  const record = await readContract(id);
  const { contract, fingerprint } = record;
  if (expectedFingerprint && expectedFingerprint !== fingerprint) {
    throw new Error('The approved contract changed. Review its current fingerprint before publishing.');
  }
  await requireApproval(record);
  const release = productionRelease(contract);
  const legacy = await loadProjects().catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' && !process.env.PHM_PROJECTS_DIR) return [];
    throw error;
  });
  if (legacy.some(project => project.id === id && project.deployment.public === 'blocked')) {
    throw new Error('Legacy registry blocks public deployment.');
  }
  if (visitorAccess && contract.routing.cookies.some(cookie => !/^__Host-[A-Za-z0-9_.-]+$/.test(cookie))) {
    throw new Error('Public releases require __Host- cookie names.');
  }
  const entry = {
    ...(contract.displayName && { displayName: contract.displayName }),
    ...(visitorAccess && { public: true, ...(contract.routing.browserCache && { browserCache: contract.routing.browserCache }) }),
    archiveSha256: release.archiveSha256, contractSha256: fingerprint, cookies: contract.routing.cookies,
    ...(process.env.PHM_SHARED_HOST === '1' && { resources: releaseResources(contract) }),
    idleTimeoutMinutes: contract.lifecycle.idleTimeoutMinutes, maxRuntimeMinutes: contract.lifecycle.maxRuntimeMinutes,
  };
  if (!loadReleaseCatalog(JSON.stringify({ [id]: entry }), true).has(id)) throw new Error('Invalid managed release.');
  const source = await lstat(archive);
  if (!source.isFile() || source.uid !== process.getuid?.() || (source.mode & 0o022) || source.size !== release.bytes) {
    throw new Error('Select the reviewed owner-controlled release archive.');
  }
  const directory = join(dataDirectory(), 'artifacts');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(directory, '.publish-'));
  try {
    const staged = join(work, 'release.tar.gz');
    await copyFile(archive, staged);
    await verifyProductionArchive(staged, contract);
    const contractFile = join(work, 'contract.json');
    await writeFile(contractFile, record.bytes, { mode: 0o600 });
    await putImmutable(archiveKey(id, release.archiveSha256), staged, release.archiveSha256);
    await putImmutable(contractKey(fingerprint), contractFile, fingerprint);
    await updateCatalog(id, entry);
    return fingerprint;
  } finally { await rm(work, { recursive: true, force: true }); }
}

export async function unpublishRelease(id: string) {
  if (!idPattern.test(id) || id === legacyProject) throw new Error('Invalid managed application ID.');
  return updateCatalog(id);
}
