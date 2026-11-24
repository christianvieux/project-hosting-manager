# Project Hosting Manager

Project Hosting Manager (PHM) starts applications on demand and stops them
when a session ends. It is for developers and small teams who want to try
an app locally or host an occasional demo without paying to keep a server
running around the clock.

## Supported environments

Local use needs no AWS account. The cloud rollout is designed for AWS.

| Mode | What you need | What you can run |
| --- | --- | --- |
| Local native | Linux, Node.js 24, and Unix sockets | A trusted Node.js HTTP app with a reviewed entry file and its dependencies. It runs as your local user and should bind to loopback. |
| Local Docker | Linux, Node.js 24, Docker Engine 28 or later, and access to a local Docker socket | A Linux HTTP app from a pinned Docker image. The direct workflow runs one service with a loopback-only port. |
| AWS production | The managed PHM stack, a Linux x86-64 host with Docker, and approved AWS access | One reviewed Linux x86-64 Docker HTTP service per session under `/app`. The container uses a read-only filesystem and disabled networking. |

A Docker image packages the app and its runtime dependencies. The managed
AWS workflow expects a self-contained service. It leaves application
databases, persistent volumes, and outbound integrations to separate
application infrastructure. Linux is the verified local environment.

## Quick start

Run these commands from a fresh checkout on Linux with Node.js 24 and
`curl`. This example creates a tiny local HTTP server and its contract.
Choose another port in the example if 4329 is in use.

```sh
npm ci
mkdir -p workspace/packaging/hello
cat > workspace/packaging/hello/server.mjs <<'APP'
import { createServer } from 'node:http';

createServer((request, response) => {
  if (request.url === '/ready') return response.end('ready');
  if (request.url === '/app') return response.end('Hello from PHM');
  response.writeHead(404).end();
}).listen(Number(process.env.PORT), process.env.HOST);
APP

node --input-type=module <<'CONTRACT'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const entry = 'packaging/hello/server.mjs';
const sha256 = createHash('sha256').update(readFileSync('workspace/' + entry)).digest('hex');
const contract = {
  version: 1, id: 'hello', sources: [],
  services: [{ id: 'web', port: 4329, memoryMiB: 64, health: { path: '/ready', status: 200 } }],
  runtime: { mode: 'native', driver: { entry, sha256, args: [] } },
  environment: { required: [], secrets: [] },
  lifecycle: { idleTimeoutMinutes: 5, maxRuntimeMinutes: 10, stopSeconds: 2 },
  routing: { path: '/app', cookies: [] },
};
writeFileSync('workspace/packaging/hello/contract.json', JSON.stringify(contract, null, 2) + '\n');
CONTRACT

npm run phm -- register workspace/packaging/hello/contract.json
npm run phm -- validate hello
npm run phm -- inspect hello
npm run phm -- approve hello
npm run phm -- start hello
curl http://127.0.0.1:4329/app
npm run phm -- status hello
npm run phm -- stop hello
```

Expect `Hello from PHM`, then `hello ready` and `hello stopped`. The
catalog starts empty. PHM keeps your contracts, app files, runtime data,
and credentials in the ignored [workspace](workspace/README.md). Git
tracks its README and ignore rules. Set `PHM_HOME` to an absolute path
to use a workspace elsewhere.

## How it works

An application **contract** is a JSON file that tells PHM what to run,
where it listens, and how to tell when it is ready. Registering makes the
app visible locally. Approval records the exact contract and, for a local
entry file, checks its SHA-256 digest, a fingerprint of the file contents.
Edit the app or contract, then generate and approve the updated contract
before starting it again.

```mermaid
flowchart LR
    C["Approved contract"] --> P["PHM"]
    O["Operator starts an app"] --> P
    P --> L["Local Node.js or Docker"]
    P --> S["AWS launcher and session record"]
    V["Browser opens /app"] --> S --> H["Private Docker origin on EC2"]
```

In the example, PHM starts the app and waits for `/ready` before reporting
`ready`. You open `/app` and stop it when finished. In AWS, a **lease** is
the session record that reserves the shared host for one approved release.
The launcher stays available between sessions. Requests reach the private
host after readiness succeeds, and PHM stops the host when the lease ends.

## AWS deployment

An operator sets up the AWS account, scoped roles, domain and certificate,
and Terraform state. Terraform describes the infrastructure, including
the web gateway, a shared EC2 virtual machine, S3 object storage, and the
DynamoDB table that stores release selections and leases. The operator
uses AWS CLI v2 and Terraform with approved credentials and prepares the
engine bundle on Linux x86-64 with Node.js 24.

After installation, approve and publish a contract and image archive.
The launcher can select the release without an engine redeploy. PHM handles
activation, readiness, HTTPS routing, and shutdown. For a secret, the operator
stores a SecureString in AWS Systems Manager Parameter Store and grants the
host access to its exact name. PHM gives the app a read-only file in memory.
The contract contains only the reference.

The included AWS design shares one host and powers it down between sessions.
Its two-start UTC limit, inactivity timeout, maximum session length, and
independent watchdog bound compute use. About $3 per month is a target for
this existing setup under light usage. Storage, requests, traffic, and
running time affect the bill.

See the [AWS deployment and recovery runbook](infra/README.md) for setup
and the [operations guide](guides/operations.md) for publishing an app
and recovering a failed session.

## Public project demos

Once [project DNS is configured](infra/README.md#enable-public-project-domains),
an approved project can use `https://<project-id>.projects.christianvieuxdev.com/`.
Publish with `npm run phm -- publish <id> <archive> --public` to opt in.
Visitors can open a ready app or click **Start demo** to start a sleeping
one. The page resumes startup on refresh and opens `/app` when ready.
The shared host's two daily starts and session limits apply.

The portfolio can read project status anonymously at
`GET /__phm/projects/<id>` on the PHM launcher. The API permits browser
reads from `https://www.christianvieuxdev.com`. Polling leaves activation
and idle timers alone.

```js
const url = 'https://phm-demo.christianvieuxdev.com/__phm/projects/';
const response = await fetch(url + encodeURIComponent(projectId), {
  credentials: 'omit',
});
if (!response.ok) throw new Error('Project status unavailable');
const { project, state, reason } = await response.json();
```

The response contains `project` and `state`. States are `sleeping`,
`starting`, `online`, `stopping`, `busy`, `unavailable`, and
`not_published`. An unavailable response can include `reason: "startup_failed"`.
The portfolio needs only the read endpoint and the project's visitor URL.

## Common problems

| What you see | What to check |
| --- | --- |
| Approval required | Run `npm run phm -- inspect <id>`, then approve the reviewed contract. |
| Port already in use | Find the listener or choose a free port, then approve the updated contract. |
| App stays unready | Run `npm run phm -- doctor <id>` and `npm run phm -- logs <id>`. Check the expected port, health route, and runtime file permissions. |
| AWS returns HTTP 503 | Check the launcher status. An offline session normally returns 503 at `/app`. For a starting session, check the managed host journal through the approved diagnostic path. |

## Limitations

The current production profile runs one app at a time and supports
buffered HTTP through `/app`. Streaming and WebSockets are outside that
profile. The independent watchdog powered off the host in a shortened
live test. A full 65-minute wait and the separate legacy fixture rollback
command remain unexercised. See the [verification summary](infra/README.md#verification-status).

- [Architecture](guides/architecture.md) explains the request path and isolation.
- [Operations](guides/operations.md) covers release publication, secrets, and diagnosis.
- [Development](guides/development.md) covers contracts, tests, and contributions.
