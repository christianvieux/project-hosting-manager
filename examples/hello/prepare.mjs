import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDirectory } from '../../src/paths.ts';

const directory = join(dataDirectory(), 'packaging', 'hello');
const read = name => readFile(new URL(name, import.meta.url));
const [app, dockerfile, dockerignore, source, dockerContract] = await Promise.all(
  ['./server.mjs', './Dockerfile', './.dockerignore', './contract.native.json', './contract.docker.json'].map(read));
await mkdir(directory, { recursive: true, mode: 0o700 });
const contract = JSON.parse(source.toString());
contract.runtime.driver.sha256 = createHash('sha256').update(app).digest('hex');
for (const [name, bytes] of [['server.mjs', app], ['Dockerfile', dockerfile], ['.dockerignore', dockerignore],
  ['contract.native.json', JSON.stringify(contract, null, 2) + '\n'], ['contract.docker.json', dockerContract]]) {
  await writeFile(join(directory, name), bytes, { flag: 'wx', mode: 0o600 }).catch(async error => {
    if (error.code !== 'EEXIST' || !(await readFile(join(directory, name))).equals(Buffer.from(bytes))) {
      throw new Error('Example path already contains different data. Use a clean workspace or back up the existing files.', { cause: error });
    }
  });
}
console.log('Example contract ready at ' + join(directory, 'contract.native.json'));
