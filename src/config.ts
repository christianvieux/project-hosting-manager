import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ProjectConfig {
  id: string;
  services: ServiceConfig[];
  localApplication?: LocalApplicationConfig;
  lifecycle: {
    idleTimeoutMinutes: number;
    maxRuntimeMinutes: number;
  };
  deployment: {
    public: 'blocked' | 'review-required';
    reason: string;
  };
}

export interface LocalApplicationConfig {
  workingDirectory: string;
  requiredEnvironment: string[];
  secrets: { name: string; parameter: string }[];
}

export interface ServiceConfig {
  id: string;
  repository: {
    url: string;
    commit: string;
  };
  runtime: 'nodejs24';
  startup: [executable: 'node', entryPoint: string, ...args: string[]];
  port: number;
  environment: Record<string, string>;
  health: {
    method: 'GET';
    path: string;
    expectedStatus: number;
    intervalSeconds: number;
    timeoutSeconds: number;
    failureThreshold: number;
  };
  volumes: { id: string; mountPath: string }[];
}

const identifier = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const controlCharacter = /[\u0000-\u001f\u007f]/u;
const pathSegment = /^[a-zA-Z0-9._~-]+$/;

function invalid(path: string, message: string): never {
  throw new Error(`${path}: ${message}`);
}

function object(value: unknown, path: string, fields?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(path, 'expected an object');
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalid(path, 'expected a plain object');
  }
  const unexpected = fields && Object.keys(value).find((key) => !fields.includes(key));
  if (unexpected !== undefined) invalid(path, `unexpected field ${JSON.stringify(unexpected)}`);

  // Keep prototype properties out of field lookups.
  return Object.assign(Object.create(null) as Record<string, unknown>, value);
}

function string(value: unknown, path: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || controlCharacter.test(value) || (pattern && !pattern.test(value))) {
    invalid(path, 'invalid string value');
  }
  return value;
}

function integer(value: unknown, path: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(path, `expected an integer from ${min} to ${max}`);
  }
  return value;
}

function unique(values: readonly string[], path: string, label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) invalid(path, `duplicate ${label} "${value}"`);
    seen.add(value);
  }
}

function safeRelativePath(value: string): boolean {
  return value.split('/').every((segment) => (
    pathSegment.test(segment) && segment !== '.' && segment !== '..'
  ));
}

function repositoryUrl(value: unknown, path: string): string {
  const url = string(value, path);
  const parsed = URL.parse(url);
  if (!/^https:\/\/[^/\s\\?#@]+\/[^\s\\?#@]+$/.test(url)
      || !parsed || parsed.pathname === '/') {
    invalid(path, 'expected an HTTPS repository URL without credentials, query, or fragment');
  }
  return url;
}

function validateService(input: unknown, path: string): ServiceConfig {
  const service = object(input, path, [
    'id', 'repository', 'runtime', 'startup', 'port', 'environment', 'health', 'volumes',
  ]);
  const repository = object(service.repository, `${path}.repository`, ['url', 'commit']);
  if (service.runtime !== 'nodejs24') invalid(`${path}.runtime`, 'expected nodejs24');

  const startup: unknown = service.startup;
  if (!Array.isArray(startup) || startup[0] !== 'node') {
    invalid(`${path}.startup`, 'expected an argument array starting with node');
  }
  const entryPoint = string(startup[1], `${path}.startup[1]`, /\.(?:js|mjs|cjs)$/);
  if (entryPoint.startsWith('-') || !safeRelativePath(entryPoint)) {
    invalid(`${path}.startup[1]`, 'expected a relative JavaScript entry point');
  }
  const args = Array.from(startup.slice(2), (arg: unknown, index) => (
    string(arg, `${path}.startup[${index + 2}]`)
  ));

  const port = integer(service.port, `${path}.port`, 1, 65535);
  const environment = Object.fromEntries(
    Object.entries(object(service.environment, `${path}.environment`)).map(([key, value]) => {
      string(key, `${path}.environment key`, /^[A-Z_][A-Z0-9_]*$/);
      return [key, string(value, `${path}.environment.${key}`)];
    }),
  );
  if (environment.PORT !== undefined && environment.PORT !== String(port)) {
    invalid(`${path}.environment.PORT`, 'must match the service port');
  }

  const health = object(service.health, `${path}.health`, [
    'method', 'path', 'expectedStatus', 'intervalSeconds', 'timeoutSeconds', 'failureThreshold',
  ]);
  if (health.method !== 'GET') invalid(`${path}.health.method`, 'expected GET');
  const healthPath = string(health.path, `${path}.health.path`);
  if (healthPath !== '/' && (!healthPath.startsWith('/') || !safeRelativePath(healthPath.slice(1)))) {
    invalid(`${path}.health.path`, 'expected an absolute URL path on the service');
  }
  const interval = integer(health.intervalSeconds, `${path}.health.intervalSeconds`);
  const timeout = integer(health.timeoutSeconds, `${path}.health.timeoutSeconds`);
  if (timeout >= interval) invalid(`${path}.health.timeoutSeconds`, 'must be less than the interval');

  if (!Array.isArray(service.volumes)) invalid(`${path}.volumes`, 'expected an array');
  const volumes = Array.from(service.volumes, (input: unknown, index: number) => {
    const volumePath = `${path}.volumes[${index}]`;
    const volume = object(input, volumePath, ['id', 'mountPath']);
    const mountPath = string(volume.mountPath, `${volumePath}.mountPath`);
    if (!mountPath.startsWith('/') || !safeRelativePath(mountPath.slice(1))) {
      invalid(`${volumePath}.mountPath`, 'expected an absolute container path below the root');
    }
    return { id: string(volume.id, `${volumePath}.id`, identifier), mountPath };
  });
  unique(volumes.map(({ id }) => id), `${path}.volumes`, 'volume id');
  unique(volumes.map(({ mountPath }) => mountPath), `${path}.volumes`, 'mount path');

  return {
    id: string(service.id, `${path}.id`, identifier),
    repository: {
      url: repositoryUrl(repository.url, `${path}.repository.url`),
      commit: string(repository.commit, `${path}.repository.commit`, /^[a-f0-9]{40}$/),
    },
    runtime: service.runtime,
    startup: ['node', entryPoint, ...args],
    port,
    environment,
    health: {
      method: health.method,
      path: healthPath,
      expectedStatus: integer(health.expectedStatus, `${path}.health.expectedStatus`, 200, 599),
      intervalSeconds: interval,
      timeoutSeconds: timeout,
      failureThreshold: integer(health.failureThreshold, `${path}.health.failureThreshold`),
    },
    volumes,
  };
}

function validateLocalApplication(
  input: unknown, path: string, id: string, services: ServiceConfig[],
): LocalApplicationConfig {
  const app = object(input, path, ['workingDirectory', 'requiredEnvironment', 'secrets']);
  const workingDirectory = string(app.workingDirectory, `${path}.workingDirectory`);
  if (workingDirectory !== '.' && !safeRelativePath(workingDirectory)) {
    invalid(`${path}.workingDirectory`, 'expected a path relative to /app');
  }
  const [service] = services;
  if (services.length !== 1 || service.volumes.length > 0 || service.port < 1024) {
    invalid(path, 'requires one service, no volumes, and an unprivileged port');
  }
  if (Object.entries(service.environment).some(([key, value]) => (
    key !== 'PORT' && (key !== 'NODE_ENV' || value !== 'production')
  ))) {
    invalid(path, 'use requiredEnvironment for settings and secrets for private values');
  }
  if (!Array.isArray(app.requiredEnvironment) || !Array.isArray(app.secrets)) {
    invalid(path, 'requiredEnvironment and secrets must be arrays');
  }
  const environmentName = (input: unknown, field: string) => {
    const name = string(input, field, /^[A-Z_][A-Z0-9_]{0,95}$/);
    if (/^(?:AWS_|NODE_|LD_|DYLD_|SSL_|OPENSSL_|NPM_|BASH_|DOCKER_|PHM_)/.test(name)
        || ['HOME', 'HOSTNAME', 'PATH', 'PORT', 'IFS', 'ENV', 'SHELL', 'TMPDIR'].includes(name)) {
      invalid(field, 'reserved runtime or credential variable name');
    }
    return name;
  };
  const requiredEnvironment = Array.from(app.requiredEnvironment, (item: unknown, index) => (
    environmentName(item, `${path}.requiredEnvironment[${index}]`)
  ));
  const secrets = Array.from(app.secrets, (input: unknown, index) => {
    const field = `${path}.secrets[${index}]`;
    const secret = object(input, field, ['name', 'parameter']);
    const name = environmentName(secret.name, `${field}.name`);
    const parameter = string(secret.parameter, `${field}.parameter`);
    if (parameter !== `/phm/apps/${id}/${name}`) {
      invalid(`${field}.parameter`, 'must match the application and variable namespace exactly');
    }
    return { name, parameter };
  });
  unique([...requiredEnvironment, ...secrets.map(({ name }) => name)], path, 'environment name');
  return { workingDirectory, requiredEnvironment, secrets };
}

export function validateProjectConfig(input: unknown, path = 'project'): ProjectConfig {
  const project = object(input, path, ['id', 'services', 'lifecycle', 'deployment', 'localApplication']);
  const id = string(project.id, `${path}.id`, identifier);
  if (!Array.isArray(project.services) || project.services.length === 0) {
    invalid(`${path}.services`, 'expected a nonempty array');
  }
  const services = Array.from(project.services, (service: unknown, index: number) => (
    validateService(service, `${path}.services[${index}]`)
  ));
  unique(services.map((service) => service.id), `${path}.services`, 'service id');

  const lifecycle = object(project.lifecycle, `${path}.lifecycle`, ['idleTimeoutMinutes', 'maxRuntimeMinutes']);
  const idle = integer(lifecycle.idleTimeoutMinutes, `${path}.lifecycle.idleTimeoutMinutes`);
  const max = integer(lifecycle.maxRuntimeMinutes, `${path}.lifecycle.maxRuntimeMinutes`);
  if (idle > max) invalid(`${path}.lifecycle.idleTimeoutMinutes`, 'must not exceed the maximum runtime');

  const deployment = object(project.deployment, `${path}.deployment`, ['public', 'reason']);
  if (deployment.public !== 'blocked' && deployment.public !== 'review-required') {
    invalid(`${path}.deployment.public`, 'expected blocked or review-required');
  }
  const reason = string(deployment.reason, `${path}.deployment.reason`, /\S/);
  const localApplication = project.localApplication === undefined ? undefined
    : validateLocalApplication(project.localApplication, `${path}.localApplication`, id, services);
  if (localApplication && deployment.public !== 'blocked') {
    invalid(`${path}.deployment.public`, 'local application onboarding requires a public deployment block');
  }

  return {
    id,
    services,
    ...(localApplication && { localApplication }),
    lifecycle: { idleTimeoutMinutes: idle, maxRuntimeMinutes: max },
    deployment: { public: deployment.public, reason },
  };
}

export async function loadProjects(
  directory = fileURLToPath(new URL('../projects/', import.meta.url)),
): Promise<ProjectConfig[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter((entry) => entry.name.endsWith('.json'))
    .sort((first, second) => first.name.localeCompare(second.name, 'en'));
  const projects = await Promise.all(files.map(async (file) => {
    const path = join(directory, file.name);
    if (!file.isFile()) invalid(path, 'expected a regular JSON file');
    const source = await readFile(path, 'utf8');
    let input: unknown;
    try {
      input = JSON.parse(source);
    } catch {
      throw new Error(`${path}: invalid JSON`);
    }
    return validateProjectConfig(input, path);
  }));
  unique(projects.map(({ id }) => id), directory, 'project id');
  return projects;
}
