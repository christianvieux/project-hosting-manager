import { readFile, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../../src/command.ts';
import { isLive } from '../runtime/lease.ts';
import { createSharedController, shared, type HostRow, type HostStore } from '../runtime/shared-host.ts';
import { hostStore } from './managed.ts';

const emergencySeconds = 65 * 60;
const poweroff = async () => {
  await runCommand('/usr/bin/systemctl', ['--no-block', 'poweroff'], undefined, AbortSignal.timeout(5000));
};

async function main() {
  const state = join(process.env.RUNTIME_DIRECTORY!, 'last-read');
  const guestUptime = Math.floor(uptime());
  let latest: HostRow | undefined;
  const heartbeat = () => writeFile(state, String(guestUptime), { mode: 0o600 });
  const store: HostStore = {
    async read() {
      latest = await hostStore.read();
      return latest;
    },
    replace: hostStore.replace,
  };
  try {
    const row = await store.read();
    if (!shared(row)) {
      // The original bootstrap is still available for compatibility releases.
      if (guestUptime >= emergencySeconds) await poweroff();
      return;
    }
    await createSharedController(store, {
      async state() { return 'running'; },
      async start() { throw new Error('The guest cannot start EC2.'); },
      stop: poweroff,
    }).sweep({ guest: true });
    await heartbeat();
  } catch (error) {
    if (shared(latest) && Object.values(latest.apps).some(app => isLive(app, Date.now()))) {
      await heartbeat();
    } else {
      const previous = Number(await readFile(state, 'utf8').catch(() => '0'));
      const last = Number.isSafeInteger(previous) && previous >= 0 && previous <= guestUptime ? previous : 0;
      if (guestUptime - last >= emergencySeconds) await poweroff();
    }
    throw error;
  }
}

if (import.meta.main) await main().catch(() => {
  console.error('Managed watchdog could not reconcile host state.');
  process.exitCode = 1;
});
