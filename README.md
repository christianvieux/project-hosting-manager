# Project Runtime Manager

PRM hosts existing applications on demand and shuts them down when idle to
reduce AWS costs. It is independent of any portfolio website. Visitors will
eventually be able to activate applications from stable project subdomains.

The JSON registry in `projects/` defines pinned repositories, services, health
checks, lifecycle limits, and public deployment status. `src/config.ts`
validates the registry. `packaging/<project-id>/` holds the Dockerfile and an
allowlist of tracked files. The build exports those files from the exact commit
into a temporary, ignored `.prm/` workspace and removes it after the build.
The local runtime manages Docker resources independently of the CLI.

## Local development

With Node.js 24, run:

```sh
npm ci
npm run validate:projects
npm run typecheck
npm test
```

Tests cover configuration, Docker runtime behavior, and lifecycle enforcement
using Node's test runner. See
[AGENTS.md](AGENTS.md) for development conventions, review checks, and approval
requirements for commits and deployments.

## Local Docker

Use Git and a running Docker Engine 28 or later with BuildKit and a local Docker
socket. The build needs access to the upstream repository, the Node.js base
image, and the application's npm dependencies. Docker Engine 28 fixed a
[loopback publishing issue in older releases](https://docs.docker.com/engine/network/port-publishing/).

```sh
npm run prm -- build company-website
npm run prm -- start company-website
npm run prm -- status company-website
npm run prm -- stop company-website
```

The application listens at `http://127.0.0.1:3000`. PRM runs it as the
non-root `node` user with Docker's init process and a read-only root filesystem.
`start` checks the configured HTTP status, retrying at one-second intervals
up to the configured failure threshold, capped at ten attempts. `status`
reports container state and probes readiness separately. Repeated starts reuse
the manual container. Manual `start` does not enforce lifecycle limits.
`stop` shuts down and removes the container and keeps the image.
The registry's `health.intervalSeconds` is reserved for future scheduling.

- If Docker is unavailable, check `docker version` and the selected local
  context. If the image is missing or stale, run `build` first.
- If the configured port is in use, identify the other listener before
  retrying. If a running container is unready, inspect
  `docker logs prm-company-website.web`.

### Foreground supervision

```sh
npm run prm -- run company-website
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
may still complete on the daemon. PRM checks for late completion within its
cleanup window and reports when removal or creation remains uncertain.
An unavailable Docker daemon or an abrupt process or host failure can leave a
container behind. After recovery, check with `status` and remove any leftover
container with `stop` before starting another session.

The local runtime supports one Node.js 24 service per project without
persistent volumes. The `company-website` registry entry blocks public
deployment pending dependency remediation.

## Future scope

- Evaluate Docker workloads on a shared EC2 instance and an AWS API Gateway and
  Lambda control plane. Keep routing and infrastructure decisions open.
- Use stable HTTPS project URLs with existing IONOS DNS. Require explicit demo
  activation to prevent bot-triggered spending.
- Implement dependency-aware startup and shutdown, concurrency limits, and
  routing-layer activity tracking.
- Evaluate Terraform and GitHub Actions with OIDC, static hosting where
  appropriate, and TrackFusionWeb API as a potential candidate.
