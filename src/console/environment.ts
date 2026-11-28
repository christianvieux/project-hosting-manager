import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { Contract } from '../catalog.ts';
import { dataDirectory } from '../paths.ts';
import { workspacePath } from './files.ts';

type State = 'configured' | 'missing' | 'inherited' | 'unavailable';
type Setting = {
  name: string;
  stage: 'Build' | 'Runtime';
  kind: 'Ordinary' | 'Secret reference';
  state: State;
  source: string;
  change: string;
  value?: string;
};

export function quoteFolioDriver(contract: Contract) {
  return contract.id === 'famous-quotes' && contract.runtime.mode === 'docker'
    && contract.runtime.driver?.entry === 'packaging/famous-quotes/local.mjs';
}

export function recipeDriver(contract: Contract) {
  return contract.id === 'recipe-app' && contract.runtime.mode === 'docker'
    && contract.runtime.driver?.entry === 'packaging/recipe-app/local.mjs';
}

export function chapterListDriver(contract: Contract) {
  return contract.id === 'chapterlist' && contract.runtime.mode === 'docker'
    && contract.runtime.driver?.entry === 'packaging/local.mjs';
}

async function privateConfigState(path: string): Promise<State> {
  try {
    const info = await lstat(await workspacePath(path));
    return info.isFile() && (info.mode & 0o077) === 0 && info.size <= 4096 && info.size > 0
      ? 'configured' : 'unavailable';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable';
  }
}

export async function environmentReport(contract: Contract, saved: NodeJS.ProcessEnv, inherited = process.env,
  parameterState?: (path: string) => Promise<State>) {
  const local: Setting[] = [];
  const aws: Setting[] = [];
  const production = contract.release?.production;
  for (const name of contract.environment.required) {
    const value = saved[name];
    local.push({ name, stage: 'Runtime', kind: 'Ordinary',
      state: value ? 'configured' : inherited[name] ? 'inherited' : 'missing',
      source: value ? 'Workspace settings' : inherited[name] ? 'Console launch environment' : 'Required by contract',
      change: 'Restart', value: value || undefined });
    aws.push({ name, stage: 'Runtime', kind: 'Ordinary',
      state: production ? production.settings[name] === undefined ? 'missing' : 'configured' : 'unavailable',
      source: production ? 'Saved release contract' : 'No managed release configuration',
      change: 'Reapprove and publish contract, then start a new session', value: production?.settings[name] });
  }
  const secrets = await Promise.all(contract.environment.secrets.map(async item => {
    const [localState, remoteState] = await Promise.all([
      item.local ? privateConfigState('secrets/' + contract.id + '/' + item.name) : 'unavailable',
      parameterState?.(item.parameter) ?? 'unavailable',
    ] as const);
    const local: Setting = { name: item.name, stage: 'Runtime', kind: 'Secret reference',
      state: localState,
      source: item.local ? 'Owner-only workspace file' : 'Local file disabled by contract', change: 'Restart' };
    const aws: Setting = { name: item.name, stage: 'Runtime', kind: 'Secret reference', state: remoteState,
      source: item.parameter + (remoteState === 'unavailable' ? ' (storage status unverified)' : ''),
      change: 'Start a new session after rotation' };
    return { local, aws };
  }));
  local.push(...secrets.map(item => item.local));
  aws.push(...secrets.map(item => item.aws));
  if (recipeDriver(contract)) {
    for (const row of local) row.source += ' → Recipe runtime adapter';
  }
  if (chapterListDriver(contract)) {
    const root = inherited.PHM_DEMO_STATE ? relative(dataDirectory(), inherited.PHM_DEMO_STATE) : 'state/portfolio';
    const state = root && !isAbsolute(root) && root !== '..' && !root.startsWith('..' + sep)
      ? await privateConfigState(root.split(sep).join('/') + '/chapterlist/config.json') : 'unavailable';
    const input: Setting = { name: 'PHM_CHAPTERLIST_CONFIG', stage: 'Runtime', kind: 'Ordinary', state,
      source: 'ChapterList runtime adapter · owner-only configuration file', change: 'Restart',
      ...(state === 'configured' && { value: '/run/phm/chapterlist/config.json' }) };
    local.push(input);
    aws.push({ ...input, state: 'unavailable', value: undefined, source: 'No managed ChapterList runtime configuration',
      change: 'Review the runtime and reapprove the release contract' });
  }
  if (contract.id === 'famous-quotes' && contract.runtime.mode === 'docker'
      && ['packaging/local.mjs', 'packaging/famous-quotes/local.mjs'].includes(contract.runtime.driver?.entry ?? '')) {
    const build: Setting = { name: 'VITE_API_URL', stage: 'Build', kind: 'Ordinary', state: 'inherited',
      source: 'QuoteFolio Dockerfile', change: 'Rebuild image and reapprove contract', value: '/app/api' };
    local.push(build);
    aws.push({ ...build, state: 'unavailable', source: 'No managed QuoteFolio image configured', value: undefined });
    for (const name of ['MONGODB_URI', 'SESSION_SECRET', 'ALLOWED_ORIGINS']) {
      const kind = name === 'ALLOWED_ORIGINS' ? 'Ordinary' : 'Secret reference';
      const row = local.find(item => item.name === name);
      if (row) row.source += ' → QuoteFolio runtime adapter';
      else local.push({ name, stage: 'Runtime', kind, state: 'inherited',
        source: name === 'MONGODB_URI' ? 'QuoteFolio local Docker database phm_quotes_test'
          : 'QuoteFolio local runtime adapter', change: 'Restart' });
      if (!aws.some(item => item.name === name)) aws.push({ name, stage: 'Runtime', kind, state: 'unavailable',
        source: 'No managed release configuration', change: 'Configure and reapprove release' });
    }
  }
  return { local, aws };
}
