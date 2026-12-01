import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { contractStartupBudgetMs } from '../contract-docker.ts';
import { checkedEntry, idPattern, requireApproval, shaPattern } from '../catalog.ts';
import { withApplicationOperation } from '../application-operation.ts';
import { publishRelease, unpublishRelease } from '../publication.ts';
import { createParameterStore, validSecret } from '../secrets.ts';
import { createSessions, initializePassword, passwordVerifier } from './auth.ts';
import { applicationId, archiveMetadata, archivePath, contractInput, current, draftContract, entryHash, inspect, inspectEnvironment, inspectHistory, localInventory,
  register, restore, review, runLocal, saveLocalSecret, saveSettings, showLogs, unregister } from './apps.ts';
import { ConsoleError, input, message, object } from './files.ts';
import { createJobs } from './jobs.ts';
import { checkedAws, production } from '../production.ts';
import { installation } from './settings.ts';
import { diagnosticReport, recordStatus, runtimeInventory } from './runtime.ts';

const hostname = 'phm.localhost';
const maxBody = 128 * 1024;
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/console.js': ['console.js', 'text/javascript; charset=utf-8'],
  '/editor.js': ['editor.js', 'text/javascript; charset=utf-8'],
  '/console.css': ['console.css', 'text/css; charset=utf-8'],
} as const;

async function jsonBody(request: IncomingMessage) {
  input(request.headers['content-type'] === 'application/json', 'Expected a JSON request.');
  if (Number(request.headers['content-length']) > maxBody) throw new ConsoleError(413, 'Request exceeds 128 KiB.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) {
      request.resume();
      throw new ConsoleError(413, 'Request exceeds 128 KiB.');
    }
    chunks.push(chunk);
  }
  try { return object(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
  catch { throw new ConsoleError(400, 'Enter a well-formed JSON object.'); }
}

function send(response: ServerResponse, data: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

function confirm(value: unknown, expected: string) {
  input(value === expected, 'Type ' + expected + ' to confirm this operation.');
}

function safeOutput(value: string, operation: string, record: Awaited<ReturnType<typeof current>>) {
  if (operation === 'logs') return showLogs(value);
  if (operation === 'start' || operation === 'stop' || operation === 'doctor' || operation === 'status') {
    if (/^(?:ready(?: at http:\/\/127\.0\.0\.1:\d+\/(?:app)?)?|stopped|health endpoint unreachable|unexpected HTTP \d{3})$/.test(value)) return value;
    if (record.contract.runtime.driver && record.contract.runtime.mode === 'docker') {
      if (/ready \(.*\)|^ready$/.test(value)) return 'ready';
      if (/\bnot running\b|\bstopped\b|\bexited\b/.test(value)) return 'stopped';
      return 'Reviewed driver completed. Use its local diagnostics to confirm runtime state.';
    }
  }
  return 'Reviewed operation completed. Check the application status.';
}

export async function makeConsole(port: number, verify: Awaited<ReturnType<typeof passwordVerifier>>,
  reviewBackend?: Pick<ReturnType<typeof production>, 'status' | 'control'>) {
  const allowedHosts = ['127.0.0.1:' + port, hostname + ':' + port];
  const origin = 'http://' + allowedHosts[0];
  const sessions = createSessions(verify);
  const config = await installation();
  const aws = production(config.settings, config.trustedLauncher, undefined, undefined, config.settings.activationFile);
  const jobs = await createJobs(Boolean(reviewBackend));
  let runtimeCheck: ReturnType<typeof runtimeInventory> | undefined;
  const checkRuntime = () => runtimeCheck ??= runtimeInventory().finally(() => { runtimeCheck = undefined; });
  const staticFiles = new Map(await Promise.all(Object.entries(assets).map(async ([path, [file, mime]]) =>
    [path, { mime, contents: await readFile(new URL('./web/' + file, import.meta.url)) }] as const)));

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = request.url;
    const method = request.method;
    if (!allowedHosts.includes(request.headers.host ?? '') || request.socket.localAddress !== '127.0.0.1') {
      throw new ConsoleError(403, 'Open the Console using its exact local address.');
    }
    const asset = path && staticFiles.get(path);
    if (asset && method === 'GET') {
      response.writeHead(200, { 'content-type': asset.mime });
      response.end(asset.contents);
      return;
    }
    if (!path?.startsWith('/api/')) throw new ConsoleError(404, 'Page not found.');
    if (!['GET', 'POST'].includes(method ?? '')) throw new ConsoleError(405, 'Method not allowed.');
    const requestOrigin = 'http://' + request.headers.host;
    if (request.headers['x-phm-console'] !== '1' || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')
        || (method === 'POST' && request.headers.origin !== requestOrigin)
        || (request.headers.origin && request.headers.origin !== requestOrigin)) {
      throw new ConsoleError(403, 'This request did not originate from the local Console.');
    }
    if (path === '/api/login' && method === 'POST') {
      const { password } = await jsonBody(request);
      const { csrf, cookie } = await sessions.login(password, request.headers.cookie);
      response.setHeader('set-cookie', cookie);
      return send(response, { csrf, ...(reviewBackend && { review: true }) });
    }
    const session = sessions.read(request.headers.cookie);
    if (method === 'POST') {
      const csrf = request.headers['x-phm-csrf'];
      if (typeof csrf !== 'string' || !/^[a-f0-9]{64}$/.test(csrf)
          || !timingSafeEqual(Buffer.from(csrf), Buffer.from(session.csrf))) {
        throw new ConsoleError(403, 'This session could not verify the request. Reload the Console and sign in again.');
      }
      sessions.touch(session.id);
    }
    if (path === '/api/session' && method === 'GET') {
      return send(response, { csrf: session.csrf, ...(reviewBackend && { review: true }) });
    }
    if (path === '/api/logout' && method === 'POST') {
      response.setHeader('set-cookie', sessions.logout(session.id));
      return send(response, {});
    }
    if (path === '/api/activity' && method === 'POST') return send(response, {});
    if (reviewBackend && !['/api/jobs', '/api/production', '/api/operation'].includes(path)) {
      throw new ConsoleError(404, 'This endpoint is unavailable in the local review.');
    }
    if (path === '/api/apps' && method === 'GET') return send(response, await localInventory());
    if (path === '/api/health' && method === 'GET') return send(response, await checkRuntime());
    const diagnostics = /^\/api\/diagnostics\/([a-z0-9-]+)$/.exec(path);
    if (diagnostics && method === 'GET') return send(response, await diagnosticReport(applicationId(diagnostics[1])));
    const environment = /^\/api\/environment\/([a-z0-9-]+)(\/aws)?$/.exec(path);
    if (environment && method === 'GET') return send(response, await inspectEnvironment(applicationId(environment[1]),
      environment[2] && config.settings.profile ? async name => {
        try {
          const result = await checkedAws(['ssm', 'describe-parameters', '--profile', config.settings.profile,
            '--parameter-filters', JSON.stringify([{ Key: 'Name', Option: 'Equals', Values: [name] }]),
            '--no-paginate', '--max-results', '5']);
          const parameter = result?.Parameters?.find((item: { Name: string }) => item.Name === name);
          if (parameter) return parameter.Type === 'SecureString' ? 'configured' : 'unavailable';
          return Array.isArray(result?.Parameters) && !result.NextToken ? 'missing' : 'unavailable';
        } catch { return 'unavailable'; }
      } : undefined));
    if (path === '/api/jobs' && method === 'GET') return send(response, jobs.list());
    if (path === '/api/production' && method === 'GET') {
      return send(response, reviewBackend ? { ...await reviewBackend.status(), review: true }
        : { ...await aws.status(), bucketConfigured: Boolean(config.settings.bucket) });
    }
    if (path === '/api/settings' && method === 'GET') return send(response, await config.read());
    if (path === '/api/settings' && method === 'POST') {
      await config.save(await jsonBody(request));
      return send(response, {});
    }
    if (path === '/api/validate' && method === 'POST') {
      return send(response, contractInput((await jsonBody(request)).contract));
    }
    if (path === '/api/entry' && method === 'POST') {
      return send(response, { sha256: await entryHash((await jsonBody(request)).path) });
    }
    if (path === '/api/archive' && method === 'POST') {
      const body = await jsonBody(request);
      return send(response, await jobs.exclusive(['archive'], () => archiveMetadata(body.path, body.contract)));
    }
    if (path === '/api/apps' && method === 'POST') {
      const body = await jsonBody(request);
      const { contract, bytes } = draftContract(body);
      return send(response, { id: await jobs.exclusive([contract.id], () =>
        withApplicationOperation(contract.id, () => register(contract, body.fingerprint, bytes))) });
    }
    const application = /^\/api\/apps\/([a-z0-9-]+)$/.exec(path)?.[1];
    if (application && idPattern.test(application) && method === 'GET') return send(response, await inspect(application));
    const history = /^\/api\/apps\/([a-z0-9-]+)\/history\/([a-f0-9]+)$/.exec(path);
    if (history && method === 'GET' && idPattern.test(history[1]) && shaPattern.test(history[2])) {
      return send(response, await inspectHistory(history[1], history[2]));
    }
    if (path === '/api/operation' && method === 'POST') {
      const body = await jsonBody(request);
      const operation = body.operation;
      if (reviewBackend && !['activate', 'production-stop', 'production-restart', 'production-logs'].includes(String(operation))) {
        throw new ConsoleError(400, 'Select a local review operation.');
      }
      if (operation === 'production-pause' || operation === 'production-resume') {
        const mode = operation === 'production-pause' ? 'pause' : 'resume';
        confirm(body.confirmation, mode);
        return send(response, await jobs.start(['production'], operation, undefined, () => aws.control(mode)), 202);
      }
      if (operation === 'production-logs') {
        return send(response, { detail: await (reviewBackend ?? aws).control('logs', applicationId(body.id)) });
      }
      if (operation === 'production-stop' || operation === 'production-restart' || operation === 'activate' || operation === 'unpublish') {
        const id = operation === 'production-stop' && body.id === undefined ? undefined : applicationId(body.id);
        if (!reviewBackend || operation !== 'activate') confirm(body.confirmation, id ?? 'shutdown');
        const work = async () => {
          if (operation === 'unpublish') {
            await aws.catalogAccess();
            const removed = await unpublishRelease(id!);
            return removed ? 'Production catalog updated. An existing lease must be stopped separately.'
              : 'The application was already absent from the production catalog.';
          }
          return (reviewBackend ?? aws).control(operation === 'activate' ? 'start' : operation === 'production-restart' ? 'restart' : 'stop', id);
        };
        const keys = id && operation !== 'unpublish' ? [id] : ['production', ...(id ? [id] : [])];
        return send(response, await jobs.start(keys, operation, id, work), 202);
      }
      const id = applicationId(body.id);
      input(typeof body.fingerprint === 'string', 'Reopen the saved contract to select its reviewed fingerprint.');
      if (operation === 'remove') {
        confirm(body.confirmation, id);
        return send(response, await jobs.start([id, 'production'], operation, id, async () => {
          await unregister(id, body.fingerprint as string, aws.assertUnpublished);
          return 'Removed the registration, approval, and saved contract history. Application files, settings, secrets, data, and AWS resources were retained.';
        }), 202);
      }
      if (operation === 'status' || operation === 'doctor' || operation === 'logs') {
        const record = await current(id, body.fingerprint);
        if (operation === 'status') return send(response, await recordStatus(record));
        const detail = safeOutput(await runLocal(record, operation), operation, record);
        const runtime = operation === 'doctor' ? await recordStatus(record) : undefined;
        return send(response, { detail, url: runtime?.url });
      }
      if (operation === 'environment' || operation === 'local-secret' || operation === 'aws-secret') {
        return send(response, await jobs.exclusive([id], () => withApplicationOperation(id, async () => {
          const { contract } = await current(id, body.fingerprint);
          if (operation === 'environment') {
            await saveSettings(contract, body.values);
          } else if (operation === 'local-secret') {
            if (body.replace === true) confirm(body.confirmation, id);
            await saveLocalSecret(contract, body.name, body.value, body.replace === true);
          } else {
            confirm(body.confirmation, id);
            const secret = contract.environment.secrets.find(item => item.name === body.name);
            input(secret && validSecret(body.value), 'Choose a declared secret and enter up to 4096 UTF-8 bytes.');
            await aws.identity();
            await createParameterStore().put(secret.parameter, body.value, body.replace === true);
          }
          return { saved: true };
        })));
      }
      if (operation === 'approve' || operation === 'restore' || operation === 'publish' || operation === 'build'
          || operation === 'start' || operation === 'stop' || operation === 'restart') {
        if (operation !== 'start') confirm(body.confirmation, id);
        return send(response, await jobs.start([id, ...(operation === 'publish' ? ['production'] : [])], operation, id, async () => {
          const record = await current(id, body.fingerprint);
          if (operation === 'approve') {
            await review(record);
            return 'Approved the saved contract and pinned entry.';
          }
          if (operation === 'restore') {
            await restore(record, body.previous);
            return 'Restored approved bytes to the local registry. Reopen the contract to review its production settings.';
          }
          if (operation === 'publish') {
            await aws.catalogAccess();
            const { path } = await archivePath(body.archive);
            await publishRelease(id, path, body.public === true, record.fingerprint);
            return 'Published the approved release to the production catalog.';
          }
          if (operation === 'build') input(record.contract.runtime.mode === 'docker' && record.contract.runtime.driver,
            'Prepare the reviewed Dockerfile or native application from your terminal. This contract has no Docker build driver.');
          if (operation === 'build') return safeOutput(await runLocal(record, operation), operation, record);
          const { state, detail, startedAt } = await recordStatus(record);
          if (state === 'unknown' || state === 'starting' || state === 'stopping') {
            throw new ConsoleError(409, detail + ' Refresh local status before retrying.');
          }
          const active = state === 'ready' || state === 'unhealthy' || state === 'failed' && startedAt !== undefined;
          if (operation === 'start' && active || operation !== 'start' && !active) {
            throw new ConsoleError(409, 'The application state changed. Refresh local status before retrying.');
          }
          if (operation === 'restart') {
            await requireApproval(record);
            if (record.contract.runtime.driver) await checkedEntry(record.contract);
            await runLocal(record, 'stop');
          }
          if (operation === 'stop') return safeOutput(await runLocal(record, 'stop'), 'stop', record);
          await runLocal(record, 'start');
          let started = await recordStatus(record);
          const deadline = started.deadline ?? Date.now() + contractStartupBudgetMs;
          while (started.state === 'starting' && Date.now() < deadline) {
            await pause(300);
            started = await recordStatus(record);
          }
          if (started.state === 'starting') throw new ConsoleError(409, 'The startup readiness deadline expired.');
          if (started.state !== 'ready' || !started.url) throw new ConsoleError(409, started.detail);
          return 'Application passed its startup health check.';
        }), 202);
      }
      throw new ConsoleError(400, 'Unsupported Console operation.');
    }
    throw new ConsoleError(404, 'Unknown Console endpoint.');
  }

  const server = createServer({
    requestTimeout: 15_000, headersTimeout: 10_000, keepAliveTimeout: 4000, maxHeaderSize: 8192,
  }, (request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('cross-origin-resource-policy', 'same-origin');
    response.setHeader('content-security-policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    void handle(request, response).catch(error => {
      if (response.headersSent) return response.destroy();
      send(response, { error: message(error), field: error instanceof ConsoleError ? error.field : undefined },
        error instanceof ConsoleError ? error.status : 500);
    });
  });
  server.maxConnections = 32;
  return { server, origin };
}

async function passwordFromTerminal() {
  const terminal = process.stdin.isTTY;
  const quiet = new Writable({ write(_data, _encoding, done) { done(); } });
  const prompt = createInterface({ input: process.stdin, output: quiet, terminal });
  try {
    if (terminal) process.stdout.write('Set PHM Console password (hidden): ');
    const password = await prompt.question('');
    if (terminal) {
      process.stdout.write('\nRepeat password (hidden): ');
      const repeat = await prompt.question('');
      process.stdout.write('\n');
      input(password === repeat, 'The passwords differ.');
    }
    return password;
  } finally { prompt.close(); }
}

if (import.meta.main) {
  try {
    if (process.argv.length === 3 && process.argv[2] === 'init') {
      await initializePassword(await passwordFromTerminal());
      console.log('PHM Console password set.');
    } else {
      input(process.argv.length === 2, 'Use npm run console or npm run console -- init.');
      const port = Number(process.env.PHM_CONSOLE_PORT ?? '4427');
      input(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Choose a PHM_CONSOLE_PORT from 1024 to 65535.');
      const { server, origin } = await makeConsole(port, await passwordVerifier());
      server.on('error', (error: NodeJS.ErrnoException) => {
        console.error(error.code === 'EADDRINUSE' ? 'Console port in use. Check the existing Console or select PHM_CONSOLE_PORT.' : 'Unable to bind the Console to loopback.');
        process.exitCode = 1;
      });
      server.listen(port, '127.0.0.1', () => console.log('PHM Console is ready at ' + origin + '/'));
    }
  } catch (error) {
    console.error(message(error));
    process.exitCode = 1;
  }
}
