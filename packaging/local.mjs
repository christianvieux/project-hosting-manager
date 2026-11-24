// Compatibility entry point for the portfolio's existing local commands.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ...process.argv.slice(2)],
  { shell: false, stdio: 'inherit' });
const [code] = await once(child, 'exit');
process.exitCode = code ?? 1;
