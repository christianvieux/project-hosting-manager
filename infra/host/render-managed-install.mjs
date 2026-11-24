import { readFile } from 'node:fs/promises';

const [bucket, digest, table, host, ip, ...extra] = process.argv.slice(2);
if (extra.length || !/^phm-prototype-artifact-[a-z0-9-]+$/.test(bucket ?? '')
    || !/^[a-f0-9]{64}$/.test(digest ?? '') || !/^[a-zA-Z0-9_.-]{3,255}$/.test(table ?? '')
    || !/^[a-z0-9][a-z0-9.-]+$/.test(host ?? '') || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(ip ?? '')) {
  throw new Error('Usage: render-managed-install.mjs <bucket> <host bundle SHA-256> <lease table> <public host> <private IPv4>');
}
const script = await readFile(new URL('./install-managed.sh', import.meta.url), 'utf8');
const command = [
  'set -eu',
  'umask 077',
  'install_script=$(mktemp)',
  'trap \'rm -f -- "$install_script"\' EXIT',
  "cat >\"$install_script\" <<'PHM_MANAGED_INSTALL_SCRIPT'",
  script.trimEnd(),
  'PHM_MANAGED_INSTALL_SCRIPT',
  '/bin/bash "$install_script" ' + [bucket, digest, table, host, ip].map(value => "'" + value + "'").join(' '),
];
console.log(JSON.stringify({
  schemaVersion: '2.2',
  description: 'Install a digest-pinned PHM engine alongside the existing recovery origin.',
  mainSteps: [{
    action: 'aws:runShellScript',
    name: 'installManagedEngine',
    precondition: { StringEquals: ['platformType', 'Linux'] },
    inputs: { timeoutSeconds: '180', runCommand: command },
  }],
}, null, 2));
