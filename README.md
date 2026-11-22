# Project Hosting Manager

PHM hosts applications on demand and shuts them down when idle to reduce AWS
costs. It works independently of the portfolio website. The AWS prototype has
a stable HTTPS launcher for one demo, with token-gated activation and a
public application route during a live session. The intended repository name
is `project-hosting-manager`.

The JSON registry in `projects/` defines pinned repositories, services, health
checks, lifecycle limits, and public deployment status. `src/config.ts`
validates the registry. `packaging/<project-id>/` holds the Dockerfile and an
allowlist of tracked files. The build exports those files from the exact commit
into a temporary, ignored `.phm/` workspace and removes it after the build.
The local runtime manages Docker resources independently of the CLI.

## Local development

With Node.js 24, run:

```sh
npm ci
npm run validate:projects
npm run typecheck
npm test
```

Tests cover configuration, Docker runtime behavior, lease enforcement, and the
fixture HTTP path using Node's test runner. The Linux bundle test uses Python 3
and GNU tar. See
[AGENTS.md](AGENTS.md) for development conventions, review checks, and approval
requirements for commits and deployments.

## Local Docker

Use Git and a running Docker Engine 28 or later with BuildKit and a local Docker
socket. The build needs access to the upstream repository, the Node.js base
image, and the application's npm dependencies. Docker Engine 28 fixed a
[loopback publishing issue in older releases](https://docs.docker.com/engine/network/port-publishing/).

```sh
npm run phm -- build company-website
npm run phm -- start company-website
npm run phm -- status company-website
npm run phm -- stop company-website
```

The application listens at `http://127.0.0.1:3000`. PHM runs it as the
non-root `node` user with Docker's init process and a read-only root filesystem.
`start` checks the configured HTTP status, retrying at one-second intervals
up to the configured failure threshold, capped at ten attempts. `status`
reports container state and probes readiness separately. Repeated starts reuse
the manual container. Manual `start` does not enforce lifecycle limits.
`stop` shuts down and removes the container and keeps the image.
The registry's `health.intervalSeconds` is reserved for future scheduling.
If you ran the old prototype, stop any old container before starting PHM on
the same port and rebuild the image under the new name.

- If Docker is unavailable, check `docker version` and the selected local
  context. If the image is missing or stale, run `build` first.
- If the configured port is in use, identify the other listener before
  retrying. If a running container is unready, inspect
  `docker logs phm-company-website.web`.

### Foreground supervision

```sh
npm run phm -- run company-website
```

Build the image first. `run` requires a fresh container. Docker's container
name prevents concurrent launches, and the supervisor watches and removes the
container it created. Use `status` to check readiness from another terminal.
The supervisor reports the shutdown reason after cleanup, including lifecycle
expiration, Ctrl-C, SIGTERM, or an external container exit.
For an external exit, `run` prints the container's exit code. The command
returns success if supervision and cleanup succeeded, even for a nonzero
container exit. Startup, supervision, and cleanup errors return failure.

The maximum runtime starts when supervised startup begins. The idle timer starts
at HTTP readiness. Trusted in-process callers can explicitly record activity
through the supervisor API. Activity extends only the idle deadline. Health
checks, status calls, and ordinary HTTP requests leave both deadlines alone.
Detecting real visitor activity requires the future routing layer.

Docker calls and cleanup attempts have time limits. A timed-out Docker command
may still complete on the daemon. PHM checks for late completion within its
cleanup window and reports when removal or creation remains uncertain.
An unavailable Docker daemon or an abrupt process or host failure can leave a
container behind. After recovery, check with `status` and remove any leftover
container with `stop` before starting another session.

The local runtime supports one Node.js 24 service per project without
persistent volumes. The `company-website` registry entry blocks public
deployment pending dependency remediation.

### Onboard a local project

1. Pin a reviewed HTTPS repository revision. Start with one Node.js 24
   service that listens on its configured port and has a lightweight HTTP
   health endpoint. Keep secrets out of the registry and build context.
2. Add `projects/<project-id>.json` using the existing entry as a schema
   example. Choose an unused host port, set the expected readiness status,
   and record the public deployment decision separately.
3. Add `packaging/<project-id>/Dockerfile` and `files.json`. List only the
   tracked files required by the build. Use a non-root Node runtime and
   verify the app can run with a read-only filesystem.
4. Validate the registry, run `npm run phm -- build <project-id>`, then
   `run` the project. Check the configured URL and `status`. Verify
   shutdown and container removal. Pin a new revision to update the
   project and retain the earlier image for local rollback.

The AWS stack serves the purpose-built fixture on its private port. A
local registry entry alone does not publish an application or create DNS.

## AWS prototype

The Terraform prototype uses API Gateway, Lambda, and one shared EC2 host.
See the [AWS runbook](infra/README.md) for authentication, costs, deployment,
smoke testing, verification status, and rollback. The deployed stack serves
one harmless fixture. Its HTTPS launcher, activation, readiness, `/app`,
and stop-to-offline flow have been exercised in AWS. The independent watchdog
is configured and still needs a live test. Additional hosted applications
will need per-project routing, leases, and isolation.
