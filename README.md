# Project Hosting Manager

Project Hosting Manager (PHM) starts applications when you need them and stops
them when the session ends. It is for developers and small teams who want to
try an app locally or share an occasional demo without keeping a server
running around the clock.

You can start a trusted Node.js app on your machine, run an app in Docker,
or publish an approved Docker app to a shared Amazon Web Services (AWS) demo
host. PHM checks whether the app is ready, provides status and logs, and
manages shutdown.

## How it works

An application **contract** is a JSON file that tells PHM what to run and how
to check it. It identifies the exact code or Docker image, its port and health
route, and any settings or secret references. A Docker image is a packaged
copy of an app and its runtime dependencies. You review the contract and
approve its exact contents before PHM executes it.

```mermaid
flowchart LR
    Contract["Approved application contract"] --> PHM
    Operator --> PHM
    PHM --> Local["Local Node.js or Docker"]
    PHM --> Cloud["Shared AWS host running Docker"]
    Visitor["Browser request to /app"] --> PHM
```

Imagine sharing a small status dashboard. An operator selects it in the web
launcher and starts a session. PHM reserves the shared host for that release
and waits for the dashboard's health route to answer. Once it is ready,
browser requests to `/app` reach that dashboard. When the session ends,
PHM shuts down the host. The launcher remains available between sessions.

One shared server can serve different demos in turn. Shutting it down
between sessions avoids paying for always-on compute. Storage and request
charges still apply. The AWS target is about $3 per month under light use,
with the actual bill depending on usage and storage.

## Try it locally

Use Node.js 24. From a fresh checkout, run `npm ci` and
`npm run phm -- list`. The catalog starts empty.

Follow the [five-minute local example](guides/development.md#try-a-native-app)
to create a small HTTP app, register its contract, start it, and see
`Hello from PHM` at `/app`. Docker is optional for this example.

Keep your app code, contracts, build files, and secrets in the ignored
[workspace](workspace/README.md). Git tracks its README and ignore rules.
Set `PHM_HOME` to an absolute path to use a workspace elsewhere.

## When a start fails

| What you see | What to check |
| --- | --- |
| Approval required | Inspect the changed contract, then approve the reviewed version again. |
| Port already in use | Identify the process using the port or choose a free one and approve the updated contract. |
| App starts but stays unready | Run `npm run phm -- doctor <id>` and `npm run phm -- logs <id>`. Confirm the app serves the contract's health route on the expected port. |

## Keep reading

- [Architecture](guides/architecture.md) explains the request path, storage, and runtime boundaries.
- [Operations](guides/operations.md) covers publication, production controls, and recovery.
- [Development](guides/development.md) covers local runtimes, contracts, and contributions.
- [Handoff](tracking/handoff.md) records production evidence and limitations. The [backlog](tracking/backlog.md) tracks remaining work.
