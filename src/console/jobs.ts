import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { atomicFile, ConsoleError, message, workspacePath } from './files.ts';

type Job = {
  id: string;
  operation: string;
  application?: string;
  state: 'running' | 'succeeded' | 'failed' | 'interrupted';
  startedAt: number;
  finishedAt?: number;
  detail?: string;
};

export async function createJobs() {
  const path = await workspacePath('state/console/operations.json');
  const jobs: Job[] = JSON.parse(await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  }));
  const locks = new Set<string>();
  let pending: Promise<void> = Promise.resolve();
  const persist = () => {
    const bytes = JSON.stringify(jobs, null, 2) + '\n';
    const saved = pending.then(() => atomicFile(path, bytes));
    pending = saved.catch(() => {});
    return saved;
  };
  if (jobs.some(job => job.state === 'running')) {
    for (const job of jobs.filter(job => job.state === 'running')) {
      job.state = 'interrupted';
      job.detail = 'Console restarted during the operation. Refresh the relevant status before retrying.';
    }
    await persist();
  }

  async function exclusive<T>(keys: string[], run: () => Promise<T>) {
    if (keys.some(key => locks.has(key))) throw new ConsoleError(409, 'An operation is already in progress. Check the activity panel.');
    for (const key of keys) locks.add(key);
    try { return await run(); }
    finally { for (const key of keys) locks.delete(key); }
  }

  return {
    list: () => jobs,
    exclusive,
    async start(keys: string[], operation: string, application: string | undefined, run: () => Promise<string>) {
      const job: Job = { id: randomUUID(), operation, application, state: 'running', startedAt: Date.now() };
      let ready!: () => void;
      let failed!: (error: unknown) => void;
      const scheduled = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject; });
      void exclusive(keys, async () => {
        jobs.unshift(job);
        const excess = jobs.filter(item => item.state !== 'running').slice(29);
        for (const item of excess) jobs.splice(jobs.indexOf(item), 1);
        try { await persist(); } catch (error) { jobs.splice(jobs.indexOf(job), 1); throw error; }
        ready();
        try {
          job.detail = await run();
          job.state = 'succeeded';
        } catch (error) {
          job.detail = message(error);
          job.state = 'failed';
        }
        job.finishedAt = Date.now();
        await persist().catch(() => {
          job.detail += ' The Console could not save this result to disk.';
        });
      }).catch(failed);
      await scheduled;
      return job;
    },
  };
}
