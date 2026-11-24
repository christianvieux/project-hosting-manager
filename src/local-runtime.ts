import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { CommandError } from './command.ts';
import type { ProjectConfig, ServiceConfig } from './config.ts';
import { DockerTimeoutError, type DockerCommand, type DockerInput } from './docker.ts';
import { applicationInput, imageIdPattern, isolatedCommand, probeIsolated } from './isolation.ts';
import { withBuildContext } from './packaging.ts';
import type { SecretResolver } from './secrets.ts';

type Labels = Record<string, string>;
type Image = { Id: string; Config: { Labels: Labels | null; Volumes?: Record<string, unknown> | null } };
type Container = Image & {
  HostConfig?: { NetworkMode: string };
  Mounts?: unknown[];
  State: { Status: string; ExitCode: number; StartedAt: string };
  NetworkSettings: {
    Ports: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
    Networks?: Record<string, unknown>;
  };
};

export type Readiness = { ready: boolean; detail: string };
export type LocalStatus = { state: string; readiness: Readiness; exitCode?: number; startedAt?: number };
export type SupervisedContainer = {
  wait(signal: AbortSignal): Promise<number | undefined>;
  stop(): Promise<void>;
};
type Probe = (service: ServiceConfig, signal?: AbortSignal) => Promise<Readiness>;
type ApplicationLaunch = {
  reviewedImage: string;
  hostEnvironment: NodeJS.ProcessEnv;
  resolveSecret: SecretResolver;
  startWithInput: DockerInput;
};

const loopback = '127.0.0.1';
const launchLabel = 'io.phm.launch';
const supervisorLabel = 'io.phm.supervisor';
const attemptLabel = 'io.phm.start-attempt';
const cleanupAttempts = 10;
const cleanupDelayMs = 500;
const cleanupTimeoutMs = 25_000;

function targetFor(project: ProjectConfig) {
  const [service] = project.services;
  if (project.services.length !== 1 || service.runtime !== 'nodejs24' || service.volumes.length) {
    throw new Error('Local PHM requires one Node.js 24 service without persistent volumes.');
  }
  const { id, repository, port, startup } = service;
  const environment = Object.entries(service.environment).sort(([first], [second]) => first.localeCompare(second));
  const ownership = { 'io.phm.managed': 'local', 'io.phm.project': project.id, 'io.phm.service': id };
  const source = {
    'org.opencontainers.image.revision': repository.commit,
    'org.opencontainers.image.source': repository.url,
  };
  const settings = project.localApplication ? project : [repository, port, startup, environment];
  const launch = createHash('sha256').update(JSON.stringify(settings)).digest('hex');
  return {
    name: `phm-${project.id}.${id}`,
    tag: `phm/${project.id}/${id}:${repository.commit}`,
    ownership,
    source,
    launch,
    service,
    environment,
    application: project.localApplication,
  };
}

function labelArgs(labels: Labels): string[] {
  return Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]);
}

function hasLabels(resource: Image, expected: Labels): boolean {
  return Object.entries(expected).every(([key, value]) => resource.Config.Labels?.[key] === value);
}

function dockerError(error: unknown, pattern: RegExp): boolean {
  return error instanceof CommandError && pattern.test(error.detail);
}

const missingContainer = /no such (container|object)/i;
const removalConflict = /removal of container .* is already in progress|container is (running|paused|restarting)/i;

async function inspect(docker: DockerCommand, kind: 'image', reference: string, signal?: AbortSignal): Promise<Image | undefined>;
async function inspect(docker: DockerCommand, kind: 'container', reference: string, signal?: AbortSignal): Promise<Container | undefined>;
async function inspect(docker: DockerCommand, kind: 'image' | 'container', reference: string, signal?: AbortSignal) {
  try {
    const result = await docker([kind, 'inspect', '--format', '{{json .}}', reference], signal);
    return JSON.parse(result);
  } catch (error) {
    const missing = kind === 'container' ? missingContainer : /no such (image|object)/i;
    if (!dockerError(error, missing)) throw error;
  }
}

function inactiveStatus(container?: Container): LocalStatus {
  if (!container) return { state: 'absent', readiness: { ready: false, detail: 'no container' } };
  const { Status: state, ExitCode: exitCode } = container.State;
  return { state, exitCode, readiness: { ready: false, detail: `container is ${state}` } };
}

function probeHttp(service: ServiceConfig, signal?: AbortSignal): Promise<Readiness> {
  return new Promise((resolve) => {
    const { health } = service;
    const timeout = AbortSignal.timeout(Math.min(health.timeoutSeconds * 1000, 2_147_483_647));
    const client = request({
      hostname: loopback,
      port: service.port,
      method: health.method,
      path: health.path,
      agent: false,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }, (response) => {
      const actual = response.statusCode;
      const ready = actual === health.expectedStatus;
      resolve({ ready, detail: ready ? `HTTP ${actual}` : `HTTP ${actual}, expected ${health.expectedStatus}` });
      response.destroy();
    });
    client.on('error', (error: NodeJS.ErrnoException) => {
      const detail = error.name === 'AbortError' ? 'HTTP probe timed out' : `HTTP probe failed (${error.code ?? error.name})`;
      resolve({ ready: false, detail });
    });
    client.end();
  });
}

export function createLocalRuntime(docker: DockerCommand, probe: Probe = probeHttp, applicationLaunch?: ApplicationLaunch) {
  type Target = ReturnType<typeof targetFor>;

  async function managedContainer(target: Target, signal?: AbortSignal): Promise<Container | undefined> {
    const container = await inspect(docker, 'container', target.name, signal);
    if (container && !hasLabels(container, target.ownership)) {
      throw new Error(`Container name ${target.name} is occupied by a resource that PHM does not own.`);
    }
    return container;
  }

  async function managedImage(target: Target, signal?: AbortSignal, reference = target.tag): Promise<Image | undefined> {
    const image = await inspect(docker, 'image', reference, signal);
    if (image && !hasLabels(image, target.ownership)) {
      throw new Error(`Image reference ${reference} points to a resource that PHM does not own.`);
    }
    return image;
  }

  async function statusOf(target: Target, container?: Container, signal?: AbortSignal): Promise<LocalStatus> {
    if (!container || container.State.Status !== 'running') return inactiveStatus(container);
    const state = container.State.Status;
    if (!hasLabels(container, { [launchLabel]: target.launch })) {
      return { state, readiness: { ready: false, detail: 'registry settings changed. Stop and start the project' } };
    }
    const port = target.service.port;
    const bindings = container.NetworkSettings.Ports?.[`${port}/tcp`];
    const binding = bindings?.[0];
    if (target.application && (container.HostConfig?.NetworkMode !== 'none' || container.Mounts?.length !== 0
        || !container.NetworkSettings.Networks
        || Object.keys(container.NetworkSettings.Networks).some((name) => name !== 'none'))) {
      return { state, readiness: { ready: false, detail: 'expected isolated container settings are missing' } };
    }
    if (!target.application && (bindings?.length !== 1 || binding?.HostIp !== loopback || binding.HostPort !== String(port))) {
      return { state, readiness: { ready: false, detail: 'expected loopback port binding is missing' } };
    }
    const readiness = target.application ? await probeIsolated(docker, container.Id, target.service, signal)
      : await probe(target.service, signal);
    if (!readiness.ready) return { state, readiness };

    signal?.throwIfAborted();
    const current = await inspect(docker, 'container', container.Id, signal);
    if (!current || current.State.Status !== 'running') return inactiveStatus(current);
    if (current.Id !== container.Id || current.State.StartedAt !== container.State.StartedAt) {
      return { state, readiness: { ready: false, detail: 'container changed during the HTTP probe' } };
    }
    return { state, readiness };
  }

  async function removeContainer(id: string, signal = AbortSignal.timeout(cleanupTimeoutMs)): Promise<void> {
    try {
      for (let attempt = 1; ; attempt++) {
        const container = await inspect(docker, 'container', id, signal);
        if (container?.Id !== id) return;
        try {
          if (['running', 'paused', 'restarting'].includes(container.State.Status)) {
            await docker(['container', 'stop', '--time', '10', id], signal);
          }
          await docker(['container', 'rm', id], signal);
          return;
        } catch (error) {
          if (dockerError(error, missingContainer)) return;
          if (!(error instanceof DockerTimeoutError) && !dockerError(error, removalConflict)) throw error;
          if (attempt === cleanupAttempts) {
            if ((await inspect(docker, 'container', id, signal))?.Id !== id) return;
            throw error;
          }
        }
        await wait(cleanupDelayMs, undefined, { signal });
      }
    } catch (error) {
      const detail = signal.aborted ? 'cleanup deadline expired' : String(error);
      throw new Error(`Could not confirm removal of container ${id}: ${detail}`, { cause: error });
    }
  }

  async function reconcileCreation(target: Target, attemptId: string): Promise<void> {
    const signal = AbortSignal.timeout(cleanupTimeoutMs);
    const label = `${attemptLabel}=${attemptId}`;
    try {
      for (let attempt = 1; attempt <= cleanupAttempts; attempt++) {
        const container = await inspect(docker, 'container', target.name, signal);
        if (container && hasLabels(container, { ...target.ownership, [attemptLabel]: attemptId })) {
          await removeContainer(container.Id, signal);
          return;
        }
        if (attempt < cleanupAttempts) await wait(cleanupDelayMs, undefined, { signal });
      }
    } catch (error) {
      throw new Error(`Could not reconcile creation of ${target.name} (${label}): ${error}`, { cause: error });
    }
    throw new Error(`Docker may still create ${target.name} (${label}). No matching container appeared during cleanup.`);
  }

  async function startContainer(project: ProjectConfig, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const target = targetFor(project);
    const { application } = target;
    if (application && (!signal || !applicationLaunch || !imageIdPattern.test(applicationLaunch.reviewedImage))) {
      throw new Error('Local applications require supervised startup with an explicitly reviewed image ID.');
    }
    const isolated = application && signal && applicationLaunch
      ? { config: application, launch: applicationLaunch, signal } : undefined;
    const attemptId = randomUUID();
    let container = await managedContainer(target, signal);
    let createdId: string | undefined;
    let creationAttempted = false;
    let privateInput: string | undefined;
    let attachmentFailed = false;
    try {
      signal?.throwIfAborted();
      if (!container) {
        const image = await managedImage(target, signal, isolated?.launch.reviewedImage);
        signal?.throwIfAborted();
        if (!image || !hasLabels(image, target.source)) {
          if (isolated) throw new Error('The reviewed application image is missing or has an unexpected source revision.');
          throw new Error(`Image ${target.tag} is missing or stale. Run phm build ${project.id} first.`);
        }
        const { port, startup } = target.service;
        if (isolated) {
          if (image.Id !== isolated.launch.reviewedImage || !hasLabels(image, { [launchLabel]: target.launch })
              || Object.keys(image.Config.Volumes ?? {}).length) {
            throw new Error('The reviewed image must match the application configuration and declare no image volumes.');
          }
          privateInput = await applicationInput(
            isolated.config, port, isolated.launch.hostEnvironment, isolated.launch.resolveSecret, isolated.signal,
          );
        }
        const command = isolated ? isolatedCommand(isolated.config, target.service) : {
          flags: [
            '--user', 'node', '--publish', `${loopback}:${port}:${port}`, '--entrypoint', 'node',
            ...target.environment.flatMap(([key, value]) => ['--env', `${key}=${value}`]),
          ],
          args: startup.slice(1),
        };
        const labels: Labels = {
          ...target.ownership, ...target.source, [launchLabel]: target.launch, [attemptLabel]: attemptId,
        };
        if (signal) labels[supervisorLabel] = attemptId;
        try {
          creationAttempted = true;
          createdId = (await docker([
            'container', 'create', '--name', target.name, '--init', '--read-only',
            '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pull', 'never',
            ...labelArgs(labels), ...command.flags, image.Id, ...command.args,
          ], signal)).trim();
        } catch (error) {
          if (!dockerError(error, /container name .*already in use/i)) throw error;
          creationAttempted = false;
          container = await managedContainer(target, signal);
          if (!container) throw error;
        }
      }

      signal?.throwIfAborted();
      if (container) {
        if (signal) throw new Error('A project container already exists. Stop it before starting a supervised session.');
        if (container.Config.Labels?.[supervisorLabel]) {
          throw new Error('This container belongs to a supervised session. Use status or stop instead.');
        }
        if (!hasLabels(container, { [launchLabel]: target.launch })) {
          throw new Error('Registry settings changed. Stop and start the project to apply them.');
        }
      }
      const id = container?.Id ?? createdId;
      if (!id) throw new Error('Docker did not report a container ID.');
      const alreadyRunning = container?.State.Status === 'running';
      if (isolated && privateInput !== undefined) {
        void isolated.launch.startWithInput(id, privateInput, isolated.signal).catch(() => { attachmentFailed = true; });
        privateInput = undefined;
      } else if (!alreadyRunning) {
        try {
          await docker(['container', 'start', id], signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (createdId && error instanceof DockerTimeoutError) throw error;
          if ((await inspect(docker, 'container', id, signal))?.State.Status !== 'running') {
            if (error instanceof DockerTimeoutError) {
              throw new Error(`${error.message} Docker may still start existing container ${id}.`, { cause: error });
            }
            throw error;
          }
        }
      }

      const attempts = Math.min(target.service.health.failureThreshold, 10);
      const launchDeadline = performance.now() + 5000;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        signal?.throwIfAborted();
        const status = await statusOf(target, await inspect(docker, 'container', id, signal), signal);
        signal?.throwIfAborted();
        if (attachmentFailed) throw new Error('Application startup failed during the private launch.');
        if (isolated && status.state === 'created' && performance.now() < launchDeadline) {
          await wait(100, undefined, { signal });
          attempt--;
          continue;
        }
        if (status.readiness.ready) return { id, alreadyRunning, status };
        if (status.state !== 'running' || attempt === attempts) {
          const exit = status.state === 'exited' ? ` (exit code ${status.exitCode})` : '';
          throw new Error(`Startup failed: ${status.readiness.detail}${exit}.`);
        }
        await wait(1000, undefined, { signal }).catch((error: unknown) => {
          signal?.throwIfAborted();
          throw error;
        });
      }
      throw new Error('Startup failed: no readiness check was performed.');
    } catch (error) {
      const failure = dockerError(error, /port is already allocated|address already in use|failed to bind|ports are not available/i)
        ? new Error(`Loopback port ${target.service.port} is unavailable. Check for another listener.`, { cause: error })
        : error;
      try {
        if (createdId) await removeContainer(createdId);
        else if (creationAttempted) await reconcileCreation(target, attemptId);
      } catch (cleanupError) {
        throw new Error(`${failure} Startup cleanup failed: ${cleanupError}`, { cause: failure });
      }
      throw failure;
    }
  }

  return {
    async build(project: ProjectConfig, reviewed = false): Promise<string> {
      const target = targetFor(project);
      if (target.application && !reviewed) throw new Error('Review the source and packaging before building a local application.');
      await managedImage(target);
      return withBuildContext(project.id, target.service.repository, async (context, dockerfile, imageIdFile) => {
        const labels = { ...target.ownership, ...target.source, ...(target.application && { [launchLabel]: target.launch }) };
        await docker([
          'build', '--builder', 'default', '--file', dockerfile, '--iidfile', imageIdFile,
          ...labelArgs(labels), context,
        ]);
        const id = (await readFile(imageIdFile, 'utf8')).trim();
        if (!imageIdPattern.test(id)) throw new Error('Docker did not report a valid image ID.');
        const built = await inspect(docker, 'image', id);
        if (!built || !hasLabels(built, labels)) {
          throw new Error('The built image is missing or its ownership could not be verified.');
        }
        await managedImage(target);
        await docker(['image', 'tag', id, target.tag]);
        return target.application ? id : target.tag;
      });
    },

    async start(project: ProjectConfig): Promise<{ alreadyRunning: boolean; status: LocalStatus }> {
      const { alreadyRunning, status } = await startContainer(project);
      return { alreadyRunning, status };
    },

    async startSupervised(project: ProjectConfig, signal: AbortSignal): Promise<SupervisedContainer> {
      const { id } = await startContainer(project, signal);
      return {
        async wait(signal) {
          try {
            const exitCode = (await docker(['container', 'wait', id], signal)).trim();
            if (!/^\d+$/.test(exitCode)) throw new Error('Docker did not report a container exit code.');
            return Number(exitCode);
          } catch (error) {
            if (!dockerError(error, missingContainer)) throw error;
          }
        },
        async stop() {
          await removeContainer(id);
        },
      };
    },

    async status(project: ProjectConfig, includeTiming = false): Promise<LocalStatus> {
      const target = targetFor(project);
      const container = await managedContainer(target);
      const result = await statusOf(target, container);
      const startedAt = Date.parse(container?.State.StartedAt ?? '');
      return includeTiming && Number.isFinite(startedAt) ? { ...result, startedAt } : result;
    },

    async stop(project: ProjectConfig): Promise<boolean> {
      const container = await managedContainer(targetFor(project));
      if (!container) return false;
      await removeContainer(container.Id);
      return true;
    },
  };
}
