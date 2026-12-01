import { isAbsolute } from 'node:path';
import { readFile } from 'node:fs/promises';
import { launcherOrigin } from '../production.ts';
import { dataDirectory } from '../paths.ts';
import { atomicFile, input, object, workspacePath } from './files.ts';

const domain = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;
const fields = {
  profile: { env: 'AWS_PROFILE', pattern: /^[a-zA-Z0-9][a-zA-Z0-9_.@+-]{0,127}$/ },
  region: { env: 'AWS_REGION', pattern: /^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/ },
  bucket: { env: 'PHM_ARTIFACT_BUCKET', pattern: /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/ },
  table: { env: 'PHM_LEASE_TABLE', pattern: /^[A-Za-z0-9_.-]{3,255}$/ },
  instance: { env: 'PHM_INSTANCE_ID', pattern: /^i-[a-f0-9]{8}(?:[a-f0-9]{9})?$/ },
  launcher: { env: 'PHM_LAUNCHER_URL', pattern: /^https:\/\/[a-z0-9.-]+\/?$/ },
  activationFile: { env: 'PHM_ACTIVATION_TOKEN_FILE', pattern: /^[^\x00-\x1f\x7f]+$/u },
  projectDomain: { env: 'PHM_PROJECT_DOMAIN', pattern: domain },
};
export type Settings = Record<keyof typeof fields, string>;
const keys = Object.keys(fields) as (keyof Settings)[];

export function validateSettings(value: unknown): Settings {
  const raw = object(value);
  input(Object.keys(raw).every(key => Object.hasOwn(fields, key)), 'Unknown installation setting.');
  return Object.fromEntries(keys.map(key => {
    const value = raw[key] ?? '';
    input(typeof value === 'string' && value.length <= (key === 'activationFile' ? 4096 : 255) && (!value || fields[key].pattern.test(value))
      && (key !== 'activationFile' || !value || isAbsolute(value)),
      'Invalid installation setting: ' + fields[key].env);
    if (key === 'launcher' && value) {
      return [key, launcherOrigin(value)];
    }
    return [key, value];
  })) as Settings;
}

const settingsPath = () => workspacePath('state/console/settings.json');

export async function installation() {
  const load = async () => {
    const source = await readFile(await settingsPath(), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '{}';
      throw error;
    });
    return validateSettings(JSON.parse(source));
  };
  const saved = await load();
  const overrides = keys.filter(key => process.env[fields[key].env] !== undefined);
  const settings = validateSettings({ ...saved, ...Object.fromEntries(overrides.map(key => [key, process.env[fields[key].env]])) });
  // Treat the origin and credential as a pair. A token override is never sent to a saved origin.
  const trustedLauncher = overrides.includes('activationFile') && !overrides.includes('launcher')
    || !overrides.includes('activationFile') && settings.launcher !== saved.launcher ? '' : settings.launcher;
  for (const key of keys) {
    if (key !== 'activationFile' && settings[key]) process.env[fields[key].env] = settings[key];
  }
  if (settings.profile) {
    for (const key of ['AWS_DEFAULT_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
      'AWS_SECURITY_TOKEN', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN', 'AWS_ROLE_SESSION_NAME',
      'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
      'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE']) delete process.env[key];
    process.env.AWS_EC2_METADATA_DISABLED = 'true';
  }
  return {
    settings, trustedLauncher,
    async read() {
      return { active: settings, saved: await load(), overrides, workspace: dataDirectory() };
    },
    async save(value: unknown) {
      await atomicFile(await settingsPath(), JSON.stringify(validateSettings(value), null, 2) + '\n');
    },
  };
}
