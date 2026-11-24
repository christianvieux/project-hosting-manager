import { approvedEntry, readContract } from './catalog.ts';
import { nativeWorker } from './portable.ts';

if (import.meta.main) {
  const record = await readContract(process.argv[2] ?? '');
  if (record.fingerprint !== process.argv[3] || record.contract.runtime.mode !== 'native') process.exit(1);
  await nativeWorker(record, await approvedEntry(record));
}
