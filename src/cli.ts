import { loadProjects } from './config.ts';
import { connectLocalDocker } from './docker.ts';
import { createLocalRuntime, type LocalStatus } from './local-runtime.ts';
import { superviseProject } from './supervisor.ts';

function describe(status: LocalStatus): string {
  if (status.state === 'absent') return 'not running (no container)';
  const exit = status.state === 'exited' ? ` (exit code ${status.exitCode})` : '';
  return `${status.state}${exit}, ${status.readiness.ready ? 'ready' : 'not ready'} (${status.readiness.detail})`;
}

async function main([command, id, ...extra]: string[]): Promise<void> {
  if (!id || extra.length || !['build', 'start', 'status', 'stop', 'run'].includes(command)) {
    throw new Error('Usage: npm run prm -- <build|start|status|stop|run> <project-id>');
  }
  const project = (await loadProjects()).find((candidate) => candidate.id === id);
  if (!project) throw new Error(`Unknown project ${JSON.stringify(id)}.`);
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
    case 'run': {
      const operator = new AbortController();
      const interrupt = () => operator.abort(new Error('SIGINT'));
      const terminate = () => operator.abort(new Error('SIGTERM'));
      process.on('SIGINT', interrupt);
      process.on('SIGTERM', terminate);
      try {
        const { done } = superviseProject(project, runtime, {
          signal: operator.signal,
          onReady: () => console.log(`${id} supervised and ready at http://127.0.0.1:${project.services[0].port}`),
        });
        const reason = await done;
        console.log(`${id} supervisor ended: ${reason}`);
      } finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', terminate);
      }
      break;
    }
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
