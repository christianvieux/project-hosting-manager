import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../', import.meta.url));
const workspace = join(checkout, 'workspace');

function within(parent: string, path: string): boolean {
  const member = relative(parent, path);
  return member === '' || (member !== '..' && !member.startsWith('..' + sep) && !isAbsolute(member));
}

function resolveExistingParents(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return join(resolveExistingParents(dirname(path)), relative(dirname(path), path));
  }
}

export function storageDirectory(path: string, variable: string): string {
  if (!isAbsolute(path)) throw new Error(variable + ' must be an absolute path.');
  const requested = resolve(path);
  const real = resolveExistingParents(requested);
  const root = realpathSync(checkout);
  for (const [base, candidate] of [[checkout, requested], [root, real]]) {
    if (within(base, candidate) && !within(join(base, 'workspace'), candidate)) {
      throw new Error(variable + ' must use workspace/ or a directory outside the PHM checkout.');
    }
  }
  return requested;
}

export function dataDirectory(): string {
  return storageDirectory(process.env.PHM_HOME ?? workspace, 'PHM_HOME');
}

export function projectDirectory(): string {
  return storageDirectory(process.env.PHM_PROJECTS_DIR ?? join(dataDirectory(), 'catalog', 'legacy'), 'PHM_PROJECTS_DIR');
}
