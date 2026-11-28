import { open, readFile, stat } from 'node:fs/promises';
import type { DockerCommand } from '../../src/docker.ts';

export async function openContainerNetwork(docker: DockerCommand, id: string, signal: AbortSignal) {
  const containerPid = async () => Number((await docker(['container', 'inspect', '--format', '{{.State.Pid}}', id], signal)).trim());
  const pid = await containerPid();
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('Managed container has no running process.');
  const namespace = await open('/proc/' + pid + '/ns/net', 'r');
  try {
    const [own, destination, group] = await Promise.all([
      stat('/proc/self/ns/net'), namespace.stat(), readFile('/proc/' + pid + '/cgroup', 'utf8'),
    ]);
    if (own.ino === destination.ino || !group.includes(id) || await containerPid() !== pid) {
      throw new Error('Could not identify the managed container network namespace.');
    }
    return namespace;
  } catch (error) {
    await namespace.close();
    throw error;
  }
}
