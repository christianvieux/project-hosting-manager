import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, link, mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';
import { runCommand } from '../../src/command.ts';
import { withBuildContext } from '../../src/packaging.ts';
import source from './source.json' with { type: 'json' };

const directory = fileURLToPath(new URL('.', import.meta.url));
const tag = `phm/recipe-app/web:${source.commit}`;

async function normalizeModes(directory) {
  await chmod(directory, 0o755);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) await normalizeModes(file);
    else if (entry.isFile()) await chmod(file, 0o644);
    else throw new Error('Recipe build context contains an unexpected file type.');
  }
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function retainArchive(dockerArchive, image) {
  const compressed = dockerArchive + '.gz';
  await pipeline(createReadStream(dockerArchive), createGzip(), createWriteStream(compressed, { mode: 0o600 }));
  const digest = await sha256(compressed);
  const directory = fileURLToPath(new URL('../../.phm/recipe-artifacts/', import.meta.url));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const archive = join(directory, `${digest}.tar.gz`);
  try {
    await link(compressed, archive);
  } catch (error) {
    if (error.code !== 'EEXIST' || await sha256(archive) !== digest) throw error;
  }
  return {
    image, revision: source.commit, archive, sha256: digest,
    artifactKey: `host/apps/recipe-app/${digest}.tar.gz`,
    publicDeployment: 'blocked',
  };
}

async function buildRecipe(keepArchive) {
  return withBuildContext('recipe-app', source, async (context, dockerfile, imageIdFile) => {
    await runCommand('git', ['-C', context, 'apply', '--unidiff-zero', '--whitespace=error', join(directory, 'application.patch')], {
      ...process.env, GIT_CEILING_DIRECTORIES: dirname(context),
    });
    for (const file of ['package.json', 'recipe.cjs']) {
      await copyFile(join(directory, file), join(context, file));
    }
    await normalizeModes(context);
    const timeout = AbortSignal.timeout(300_000);
    const archive = imageIdFile + '.tar';
    await runCommand('docker', [
      'build', '--platform', 'linux/amd64', '--file', dockerfile, '--tag', tag,
      '--provenance=false', '--build-arg', 'SOURCE_DATE_EPOCH=0',
      '--output', `type=docker,rewrite-timestamp=true,dest=${archive}`,
      '--label', `org.opencontainers.image.source=${source.url}`,
      '--label', `org.opencontainers.image.revision=${source.commit}`,
      context,
    ], process.env, timeout);
    await runCommand('docker', ['image', 'load', '--input', archive], process.env, timeout);
    const { Id: id, Architecture: architecture, Config } = JSON.parse(await runCommand('docker', [
      'image', 'inspect', '--format', '{{json .}}', tag,
    ], process.env, timeout));
    const revision = Config.Labels?.['org.opencontainers.image.revision'];
    if (!/^sha256:[a-f0-9]{64}$/.test(id) || architecture !== 'amd64' || revision !== source.commit) {
      throw new Error('Recipe image identity check failed.');
    }
    return keepArchive ? retainArchive(archive, id) : id;
  });
}

if (import.meta.main) {
  const [flag, ...extra] = process.argv.slice(2);
  if ((flag !== undefined && flag !== '--archive') || extra.length) {
    throw new Error('Usage: node packaging/recipe-app/build.mjs [--archive]');
  }
  const result = await buildRecipe(flag === '--archive');
  console.log(typeof result === 'string' ? result : JSON.stringify(result));
}
