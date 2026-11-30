import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { withApplicationOperation } from '../application-operation.ts';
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

export async function createJobs(review = false) {
  const path = await workspacePath(review ? 'state/console/review-operations.json' : 'state/console/operations.json');
  const jobs: Job[] = JSON.parse(await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  }));
  const locks = new Set<string>();
  const finishing = new Map<string, Job>();
  let pending: Promise<void> = Promise.resolve();
  const persist = () => {
    const bytes = JSON.stringify(jobs.map(job => finishing.get(job.id) ?? job), null, 2) + '\n';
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
      const execute = async () => {
        jobs.unshift(job);
        const excess = jobs.filter(item => item.state !== 'running').slice(29);
        for (const item of excess) jobs.splice(jobs.indexOf(item), 1);
        try { await persist(); } catch (error) { jobs.splice(jobs.indexOf(job), 1); throw error; }
        ready();
        const result = { ...job };
        try {
          result.detail = await run();
          result.state = 'succeeded';
        } catch (error) {
          result.detail = message(error);
          result.state = 'failed';
        }
        result.finishedAt = Date.now();
        finishing.set(job.id, result);
        await persist().catch(() => {
          result.detail += ' The Console could not save this result to disk.';
        });
        return result;
      };
      void exclusive(keys, () => application ? withApplicationOperation(application, execute) : execute()).then(result => {
        Object.assign(job, result);
        finishing.delete(job.id);
      }, failed);
      await scheduled;
      return job;
    },
  };
}
