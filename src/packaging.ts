import { lstat, readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from './command.ts';
import type { ServiceConfig } from './config.ts';

const workspace = fileURLToPath(new URL('../.phm/', import.meta.url));
const packaging = fileURLToPath(new URL('../packaging/', import.meta.url));

async function readBuildFiles(directory: string): Promise<string[]> {
  const input: unknown = JSON.parse(await readFile(join(directory, 'files.json'), 'utf8'));
  if (!Array.isArray(input) || input.length === 0 || !input.every((path: unknown) => (
    typeof path === 'string' && path.split('/').every((segment) => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(segment))
  ))) {
    throw new Error(`${directory}/files.json must list exact, non-hidden repository file paths.`);
  }
  return [...new Set<string>(input)];
}

export async function withBuildContext<T>(
  projectId: string,
  repository: ServiceConfig['repository'],
  build: (context: string, dockerfile: string, imageIdFile: string) => Promise<T>,
): Promise<T> {
  const directory = join(packaging, projectId);
  const files = await readBuildFiles(directory);
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(workspace, 'build-'));
  try {
    const source = join(temporary, 'source.git');
    const context = join(temporary, 'context');
    await mkdir(context);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = join(temporary, 'gitconfig');
    const git = (args: string[]) => runCommand('git', ['--git-dir', source, '--literal-pathspecs', ...args], env);

    await git(['init', '--bare', '--template=']);
    await git(['fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', repository.url, repository.commit]);
    const revision = (await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim();
    if (revision !== repository.commit) throw new Error('Git returned a different revision than the registered commit.');

    const tree = await git(['ls-tree', '-r', '-z', revision, '--', ...files]);
    const regularFiles = new Set(tree.split('\0').filter((entry) => /^100(?:644|755) blob /.test(entry))
      .map((entry) => entry.slice(entry.indexOf('\t') + 1)));
    const missing = files.find((file) => !regularFiles.has(file));
    if (missing || regularFiles.size !== files.length) {
      throw new Error(`The build manifest must name regular files at the pinned revision${missing ? `: ${missing}` : ''}.`);
    }

    const paths = join(temporary, 'files');
    await writeFile(paths, files.join('\0') + '\0', { mode: 0o600 });
    await git([
      `--work-tree=${context}`, 'restore', `--source=${revision}`, '--worktree',
      `--pathspec-from-file=${paths}`, '--pathspec-file-nul',
    ]);
    const lockPath = join(directory, 'package-lock.json');
    const lock = await lstat(lockPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (lock) {
      if (!lock.isFile() || !files.includes('package-lock.json') || !files.includes('package.json')) {
        throw new Error('A reviewed lockfile requires a regular file and an allowlisted upstream package manifest and lockfile.');
      }
      await writeFile(join(context, 'package-lock.json'), await readFile(lockPath));
    }
    return await build(context, join(directory, 'Dockerfile'), join(temporary, 'image-id'));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
