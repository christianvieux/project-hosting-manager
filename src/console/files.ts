import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDirectory } from '../paths.ts';

import { OperationError as ConsoleError } from '../command.ts';
export { ConsoleError };

export function input(value: unknown, message: string): asserts value {
  if (!value) throw new ConsoleError(400, message);
}

export function object(value: unknown): Record<string, unknown> {
  input(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object.');
  return value as Record<string, unknown>;
}

export async function workspacePath(member: string) {
  const parts = member.split('/');
  input(parts.every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..'),
    'Use a relative workspace path without parent directories.');
  let path = dataDirectory();
  for (const part of parts) {
    path = join(path, part);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    input(!info || (info.uid === process.getuid?.() && !info.isSymbolicLink() && (info.mode & 0o022) === 0),
      'Select an owner-controlled workspace path without symbolic links.');
  }
  return path;
}

export { atomicFile } from '../local-startup.ts';

export function message(error: unknown): string {
  if (error instanceof ConsoleError) return error.message;
  const detail = error instanceof Error ? error.message : '';
  if (detail === 'QuoteFolio did not become ready. Verify Atlas access and the dedicated database credential.'
      || detail === 'QuoteFolio requires the dedicated Atlas URI, a signing secret, and the exact loopback origin.'
      || detail === 'Stop the existing QuoteFolio container before starting the reviewed image.'
      || detail === 'Recipe did not become ready. Verify Atlas access and the dedicated database credential.'
      || detail === 'Recipe requires the dedicated Atlas URI, a signing secret, and the exact loopback origin.'
      || detail === 'The Docker runtime changed during the startup readiness check.'
      || detail === 'The Docker runtime stopped before the startup readiness check.') return detail;
  if (/^(?:docker failed|Docker is unavailable|Local PHM requires Docker|Docker .+ timed out)/.test(detail)) {
    return /No such image|unable to find image/i.test(detail)
      ? 'The pinned image is unavailable. Build or load the reviewed image before starting.'
      : 'Docker operation failed. Verify Engine 28+, the local socket, the reviewed image, and daemon diagnostics.';
  }
  if (/^(?:Missing environment setting|Missing or unsafe local secret|Local secret must be private|Invalid local secret): [A-Z_][A-Z0-9_]*$/.test(detail)
      || /^(?:Review the contract and run phm approve [a-z0-9-]+\.|Loopback port \d+ unavailable\.|Application failed its startup health check\.|This Docker session requires local operator access to its logs\.|The image has an invalid identity or declares implicit volumes\.|The approved contract changed\. Review its current fingerprint before publishing\.|Entry point digest differs from its contract\.|A native start is in progress\.|Native supervisor did not stop\.|A multi-service Docker contract requires a reviewed local driver\.|Legacy registry blocks public deployment\.|Public releases require __Host- cookie names\.|Archive length differs from the approved release\.|Expanded Docker archive exceeds 768 MiB\.|Archive metadata is missing or invalid\.|Archive does not match the approved release image \([a-z ,]+\)\.|Set PHM_LEASE_TABLE to the PHM lease table\.|Set PHM_ARTIFACT_BUCKET to the approved private S3 bucket\.|Catalog write was rejected or unconfirmed\. Inspect the catalog before retrying\.|Immutable release upload was rejected or unconfirmed\.|Invalid managed release configuration\.|Parameter Store write failed or could not be confirmed\.|Set cli_history=disabled explicitly on the selected AWS CLI profile\.)$/.test(detail)) return detail;
  return 'PHM could not complete the operation. Check workspace permissions and configuration, then refresh status before retrying.';
}
