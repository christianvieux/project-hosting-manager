# Project Hosting Manager

Project Hosting Manager (PHM) runs applications on demand. Use it to try
portfolio apps locally or host a demo on a shared AWS instance that powers
down when the session ends. This keeps compute charges tied to usage. The
AWS target is about $3 per month under light usage, with actual costs
depending on traffic and storage.

PHM handles registration, startup, readiness, routing, and shutdown. Each
managed app keeps its own code and data. Its JSON contract tells PHM which
source revision or image to trust, how to start it, what it needs, and how
to check its health. A local reviewer approves the exact contract before
execution.

```mermaid
flowchart LR
    Operator["Operator"] --> PHM["PHM CLI or AWS launcher"]
    Catalog["Reviewed JSON contracts"] --> PHM
    PHM --> Native["Trusted native process (local)"]
    PHM --> Docker["Pinned Docker image (local or AWS)"]
    Native --> Health["Readiness, logs, and shutdown"]
    Docker --> Health
```

## Get started locally

Use Node.js 24. For Docker apps, also use Docker Engine 28 or later with a
local Docker socket. Native apps run as your local user and require a reviewed
Node entry and its dependencies.

```sh
npm ci
npm run phm -- list
npm run phm -- inspect recipe-app
npm run phm -- start recipe-app
npm run phm -- status recipe-app
npm run phm -- stop recipe-app
```

This example uses the Recipe contract from the installed local catalog.
Open [Recipe at port 4311](http://127.0.0.1:4311/app) after starting it.
A fresh checkout has an empty catalog. Add and approve a reviewed contract
using the [development guide](guides/development.md), or use the
[local portfolio guide](guides/local-portfolio.md) for the installed apps.

The [workspace](workspace/README.md) holds contracts, packaging, artifacts,
disposable data, logs, and local secrets. Git tracks only the workspace
README and ignore rules. PHM finds the workspace relative to the checkout.
Set `PHM_HOME` to an absolute path to use a different location.

## Troubleshoot a local run

Run `npm run phm -- doctor <id>` to check approval, settings, and readiness,
and `npm run phm -- logs <id>` for recent diagnostics. If a port is busy,
identify the listener before starting another instance. If a start fails,
check the image or native runtime and use `npm run phm -- cleanup <id>`
to stop any remaining PHM resources. App data stays available for the next run.
See [operations](guides/operations.md) for recovery and release procedures.

## Local and AWS

Local runs use loopback and disposable services without an AWS account.
AWS uses the token-gated launcher, Docker, and one shared EC2 lease with
idle and maximum-runtime limits. An AWS rollout needs separately approved
release artifacts, data services, permissions, and a recovery plan. The
Company Website was verified on the existing deployment. The other
portfolio apps have local verification.

- [Architecture](guides/architecture.md) covers component responsibilities and the request path.
- [Development](guides/development.md) covers registration, secrets, and tests.
- [AWS runbook](infra/README.md) and [public release checklist](guides/public-release-checklist.md) cover publication, costs, and rollback.
- [Backlog](tracking/backlog.md) and [handoff](tracking/handoff.md) record status and verification.
