import { approve, localContracts, readContract, registerContract, requireApproval } from './catalog.ts';
import { cacheArtifact, readS3Contract } from './artifacts.ts';
import { portable } from './portable.ts';
import { loadProjects, type ProjectConfig } from './config.ts';
import { connectLocalDocker } from './docker.ts';
import { createLocalRuntime, type LocalStatus } from './local-runtime.ts';
import { superviseProject } from './supervisor.ts';

export function describe(status: LocalStatus): string {
  if (status.state === 'absent') return 'not running (no container)';
  const exit = status.state === 'exited' ? ` (exit code ${status.exitCode})` : '';
  return `${status.state}${exit}, ${status.readiness.ready ? 'ready' : 'not ready'} (${status.readiness.detail})`;
}

export async function runSupervised(project: ProjectConfig, runtime: ReturnType<typeof createLocalRuntime>) {
  const operator = new AbortController();
  const interrupt = () => operator.abort(new Error('SIGINT'));
  const terminate = () => operator.abort(new Error('SIGTERM'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    const location = project.localApplication ? 'inside its isolated container' : `at http://127.0.0.1:${project.services[0].port}`;
    const { done } = superviseProject(project, runtime, {
      signal: operator.signal,
      onReady: () => console.log(`${project.id} supervised and ready ${location}`),
    });
    const reason = await done;
    console.log(`${project.id} supervisor ended: ${reason}`);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

async function main([command, id, ...extra]: string[]): Promise<void> {
  if ((command === 'activate' && id || ['production-status', 'production-stop'].includes(command) && !id)
      && !extra.length) {
    const { launcherOrigin, production } = await import('./production.ts');
    const launcher = process.env.PHM_LAUNCHER_URL ? launcherOrigin(process.env.PHM_LAUNCHER_URL) : '';
    const aws = production({
      launcher, profile: process.env.AWS_PROFILE ?? '', table: process.env.PHM_LEASE_TABLE ?? '',
      instance: process.env.PHM_INSTANCE_ID ?? '', projectDomain: process.env.PHM_PROJECT_DOMAIN ?? '',
    }, launcher);
    if (command === 'production-status') console.log(JSON.stringify(await aws.status(), null, 2));
    else console.log(await aws.control(command === 'activate' ? 'start' : 'stop', id));
    return;
  }
  if (command === 'secret-put' && id && extra[0] && (extra.length === 1 || extra.length === 2 && extra[1] === '--replace')) {
    const { createParameterStore, readSecretInput } = await import('./secrets.ts');
    const { contract } = await readContract(id);
    const secret = contract.environment.secrets.find(({ name }) => name === extra[0]);
    if (!secret) throw new Error('Select a declared secret reference for this application.');
    await createParameterStore().put(secret.parameter, await readSecretInput(), extra.length === 2);
    console.log(`Stored SecureString for ${id}/${secret.name}.`);
    return;
  }
  if (command === 'register' && id && (!extra.length || (extra.length === 1 && extra[0] === '--replace'))) {
    console.log('Registered ' + await registerContract(id, extra.length === 1));
    return;
  }
  if (id && ((command === 'publish' && (extra.length === 1 || (extra.length === 2 && extra[1] === '--public'))) || (command === 'unpublish' && !extra.length))) {
    const { publishRelease, unpublishRelease } = await import('./publication.ts');
    if (command === 'publish') console.log('Published ' + id + ' ' + await publishRelease(id, extra[0], extra[1] === '--public'));
    else {
      await unpublishRelease(id);
      console.log('Removed ' + id + ' from the production catalog.');
    }
    return;
  }
  if ((command === 'list' || command === 'validate') && id === undefined) {
    const contracts = await localContracts();
    if (!contracts.length) console.log('No contracts registered. See workspace/README.md.');
    for (const { contract } of contracts) console.log(contract.id + ' (' + contract.runtime.mode + ')');
    return;
  }
  if (id && !extra.length) {
    if (command === 's3-contract') {
      const { id: name, runtime } = await readS3Contract(id);
      console.log(name + ' (' + runtime.mode + ')');
      return;
    }
    const record = await readContract(id).catch((error: Error) => {
      if (error.message === 'Application contract not found: ' + id) return undefined;
      throw error;
    });
    if (command === 'validate' && record) {
      console.log('Valid contract ' + id + ' ' + record.fingerprint);
      return;
    }
    if (command === 'approve' && record) {
      await approve(record);
      console.log('Approved exact local contract and entry for ' + id);
      return;
    }
    if (command === 'inspect' && record) {
      console.log(JSON.stringify({ sha256: record.fingerprint, ...record.contract }, null, 2));
      return;
    }
    if (command === 'artifact' && record) {
      await requireApproval(record);
      console.log(await cacheArtifact(record.contract));
      return;
    }
    if (record && ['build', 'start', 'status', 'doctor', 'stop', 'logs', 'cleanup'].includes(command)
        && (record.contract.runtime.driver || command !== 'build')) {
      const op = command as Parameters<typeof portable>[1];
      console.log(id + ' ' + await portable(record, op));
      return;
    }
  }
  if (!id || extra.length || !['build', 'start', 'status', 'stop', 'run'].includes(command)) {
    throw new Error('Usage: phm list | phm build|start|status|stop|logs|doctor|inspect|cleanup|validate|approve|artifact <id> | phm register <file> [--replace] | phm publish <id> <archive> [--public] | phm unpublish <id> | phm activate <id> | phm production-status | phm production-stop | phm secret-put <id> <name> [--replace] | phm s3-contract <sha256>');
  }
  const projects = await loadProjects().catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' && !process.env.PHM_PROJECTS_DIR) return [];
    throw error;
  });
  const project = projects.find((candidate) => candidate.id === id);
  if (!project) throw new Error(`Unknown project ${JSON.stringify(id)}.`);
  if (project.localApplication) throw new Error('Use npm run phm:app for local application onboarding.');
  const runtime = createLocalRuntime(await connectLocalDocker());

  switch (command) {
    case 'build':
      console.log(`Built ${await runtime.build(project)}`);
      break;
    case 'start': {
      const { alreadyRunning, status } = await runtime.start(project);
      const action = alreadyRunning ? 'already running' : 'started';
      console.log(`${id} ${action}, ready (${status.readiness.detail}) at http://127.0.0.1:${project.services[0].port}`);
      break;
    }
    case 'status':
      console.log(`${id} is ${describe(await runtime.status(project))}`);
      break;
    case 'stop':
      console.log(`${id} ${await runtime.stop(project) ? 'stopped and removed' : 'already stopped'}`);
      break;
    case 'run':
      await runSupervised(project, runtime);
      break;
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
