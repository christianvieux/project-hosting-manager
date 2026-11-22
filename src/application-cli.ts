import { describe, runSupervised } from './cli.ts';
import { loadProjects } from './config.ts';
import { connectLocalDocker } from './docker.ts';
import { imageIdPattern } from './isolation.ts';
import { createLocalRuntime } from './local-runtime.ts';
import { createParameterStore } from './secrets.ts';

async function readSecret() {
  if (process.stdin.isTTY) throw new Error('Supply the secret through the hidden stdin workflow in the onboarding guide.');
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > 4096) throw new Error('The secret exceeds 4096 bytes.');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

async function main([command, id, arg, option, ...extra]: string[]) {
  const usage = 'Usage: npm run phm:app -- build <id> --reviewed | run <id> <reviewed-image-id> | '
    + 'status <id> | stop <id> | secret-put <id> <name> [--replace]';
  if (!id || extra.length || !['build', 'run', 'status', 'stop', 'secret-put'].includes(command)) throw new Error(usage);
  if (process.platform !== 'linux') throw new Error('Local application onboarding requires Linux, including WSL.');
  const project = (await loadProjects()).find((candidate) => candidate.id === id);
  if (!project?.localApplication) throw new Error('Select a registered local application.');

  if (command === 'secret-put') {
    const secret = project.localApplication.secrets.find(({ name }) => name === arg);
    if (!secret || (option !== undefined && option !== '--replace')) throw new Error(usage);
    const store = createParameterStore();
    await store.put(secret.parameter, await readSecret(), option === '--replace');
    console.log(`Stored SecureString for ${id}/${secret.name}.`);
    return;
  }

  if (option !== undefined
      || (command === 'build' && arg !== '--reviewed')
      || (command === 'run' && !imageIdPattern.test(arg ?? ''))
      || (['status', 'stop'].includes(command) && arg !== undefined)) throw new Error(usage);
  const resolveSecret = command === 'run' && project.localApplication.secrets.length > 0
    ? createParameterStore().resolve
    : async () => { throw new Error('Parameter Store is unavailable.'); };
  const docker = await connectLocalDocker();
  const runtime = createLocalRuntime(docker, undefined, command === 'run' ? {
    reviewedImage: arg, hostEnvironment: process.env, resolveSecret, startWithInput: docker.startWithInput,
  } : undefined);
  switch (command) {
    case 'build':
      console.log(await runtime.build(project, true));
      break;
    case 'run':
      await runSupervised(project, runtime);
      break;
    case 'status':
      console.log(`${id} is ${describe(await runtime.status(project))}`);
      break;
    case 'stop':
      console.log(`${id} ${await runtime.stop(project) ? 'stopped and removed' : 'already stopped'}`);
      break;
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Application operation failed.');
  process.exitCode = 1;
}
