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

See [Recipe local acceptance](packaging/recipe-app/README.md) to build and
test the pinned Recipe application with disposable MongoDB.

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

A local registry entry alone does not publish an application or create DNS.

### Onboard an application with private configuration

Use Linux or WSL with Node.js 24, Docker Engine 28 or later on a trusted
local socket, and AWS CLI v2 for Parameter Store operations. This workflow
requires one reviewed Node.js HTTP service that can start and answer its
readiness probe with loopback networking alone.

1. Review the exact upstream commit, dependencies, install scripts, and
   runtime code. Add `projects/<id>.json` with a stable ID, a full commit
   SHA, an argument array beginning with `node`, and a readiness route and
   expected status. Set `deployment.public` to `blocked`. Set the working
   directory relative to `/app`, use an internal port between 1024 and 65535,
   and list every required setting and secret under `localApplication`.
   Use ordinary environment variables for non-sensitive settings and only
   SecureString references for secrets. Leave either list empty when unused.
2. Create `packaging/<id>/files.json` listing the tracked files PHM should
   export and `packaging/<id>/Dockerfile` with the reviewed build procedure.
   Use a Node.js 24 image with `/usr/local/bin/node`, copy the app under
   `/app`, and use exec-form build commands, for example
   `RUN ["npm","ci","--omit=dev","--ignore-scripts"]`. Review any lifecycle
   scripts the app needs before enabling them. Keep build arguments,
   dependency feeds, image environment, and build artifacts free of secrets.
   PHM exports regular files from the pinned HTTPS revision into an ignored
   temporary workspace. The current source fetch requires a repository
   readable without Git credentials. Ensure UID/GID 1000 can run the service
   with a read-only filesystem and no mounted or image-declared volumes.
3. Run `npm run validate:projects`, `npm run typecheck`, and `npm test`.
   Review the manifest, Dockerfile, and file allowlist together, then run
   `npm run phm:app -- build <id> --reviewed`. Save the returned
   `sha256:…` image ID for the run. Rebuild and review when the manifest,
   packaging, or source revision changes. The run verifies the image ID,
   pinned revision, and application configuration against the built image.
4. If the app declares secrets, follow the Parameter Store procedure below.
   Set any required non-sensitive settings in the local operator environment.
   For example, run
   `APP_MODE=check npm run phm:app -- run <id> <reviewed-image-id>`.
   PHM resolves declared secrets before creating the container. From another
   terminal, run `npm run phm:app -- status <id>` to check readiness again.
   End the foreground run with Ctrl-C or use
   `npm run phm:app -- stop <id>`. Verify that status reports the container
   absent. The supervisor also removes its container after startup failure,
   application exit, or a configured idle or maximum runtime deadline.

Illustrative `projects/example-app.json`. Replace the sample repository and
revision with the exact source you reviewed.

```json
{
  "id": "example-app",
  "services": [
    {
      "id": "web",
      "repository": {
        "url": "https://github.com/example-org/example-app",
        "commit": "0123456789abcdef0123456789abcdef01234567"
      },
      "runtime": "nodejs24",
      "startup": ["node", "server.js", "--mode", "check"],
      "port": 8080,
      "environment": {},
      "health": {
        "method": "GET",
        "path": "/ready",
        "expectedStatus": 200,
        "intervalSeconds": 30,
        "timeoutSeconds": 2,
        "failureThreshold": 5
      },
      "volumes": []
    }
  ],
  "localApplication": {
    "workingDirectory": ".",
    "requiredEnvironment": ["APP_MODE"],
    "secrets": [
      { "name": "APP_SIGNING_SECRET", "parameter": "/phm/apps/example-app/APP_SIGNING_SECRET" }
    ]
  },
  "lifecycle": { "idleTimeoutMinutes": 15, "maxRuntimeMinutes": 45 },
  "deployment": { "public": "blocked", "reason": "Local onboarding only." }
}
```

#### Register and rotate secrets

After separate approval, an AWS administrator can use the local IAM renderer
below to review policies for dedicated operator profiles. Substitute the
registered project ID, approved account ID, and region.

```sh
node infra/iam/application-policy.mjs example-app "$PHM_ACCOUNT_ID" us-east-1 read
node infra/iam/application-policy.mjs example-app "$PHM_ACCOUNT_ID" us-east-1 write
```

The policies grant only `ssm:GetParameter` or `ssm:PutParameter` on the
exact declared parameter ARNs. Use separate reader and writer profiles and
verify they have no additional grants that broaden access. The prototype's
EC2 and Lambda roles receive no application parameter permissions.

Use a private, interactive Bash terminal and the approved writer profile.
Confirm the identity and account before supplying values. Disable AWS CLI
history explicitly on each selected profile. Avoid debug output and terminal
recorders. The command below takes a single line of input without echo.

```bash
export AWS_PROFILE=phm-example-writer AWS_REGION=us-east-1
aws sts get-caller-identity --profile "$AWS_PROFILE" --region "$AWS_REGION"
aws configure set cli_history disabled --profile "$AWS_PROFILE"
(
  set +x
  unset phm_secret
  IFS= read -r -s -p 'Secret value: ' phm_secret || exit 1
  builtin printf '\n' >&2
  builtin printf '%s' "$phm_secret" |
    npm run phm:app -- secret-put example-app APP_SIGNING_SECRET
)
```

PHM sends the value to AWS CLI through an anonymous stdin descriptor backed
by Linux tmpfs. It removes the temporary pathname before writing any data.
Parameter Store saves a Standard SecureString using the default `aws/ssm` key.
PHM discards AWS CLI error details and prints
only the parameter's application and variable names on success. For rotation,
use the same workflow with `--replace` after the variable name. Stop any
existing session and launch again with the approved reader profile, whose
CLI history must also be disabled. Verify readiness and retire the old
credential at its issuer when the replacement works. Parameter Store retains
historical versions. Keep version and history access out of reader roles.

The AWS-managed `aws/ssm` key does not enforce app-by-app cryptographic
isolation. IAM exact parameter permissions govern retrieval, and AWS account
principals with broader SSM access can decrypt parameters through that key.
PHM adds no customer-managed key. [AWS Parameter Store access guidance](https://docs.aws.amazon.com/systems-manager/latest/userguide/parameter-store-setting-up.html)

#### Runtime boundary

PHM uses the local Docker daemon to launch UID/GID 1000 with a read-only
root filesystem, no volumes, no network except internal loopback, no
published port, no additional capabilities, and no container log driver.
PHM passes the declared values in memory over stdin and probes the configured
route from inside the container. The values stay out of Docker configuration,
command arguments, the build context, and generated files. Docker and host
administrators are trusted because they control the daemon and can inspect
process memory. Review the application itself because it can read the values
it receives. During a run use `status` to check the internal route. Apps
requiring a browser, database, outbound API, or other network peer need a
different isolation design before they can use this workflow.

The new onboarding entry point runs locally and is excluded from the EC2
bundle. Before deploying a real app, review its dependency and public access
status, enforce per-app network and identity boundaries including EC2
metadata access, approve the exact-ARN policies, and validate routing, leases,
and shutdown in an approved AWS exercise.

## AWS prototype

The Terraform prototype uses API Gateway, Lambda, and one shared EC2 host.
See the [AWS runbook](infra/README.md) for authentication, costs, deployment,
smoke testing, verification status, and rollback. The deployed stack serves
the company website under `/app` during an active lease. HTTPS routing,
application readiness, and the stop-to-offline flow have been exercised in AWS.
The original fixture remains available for rollback. The independent watchdog
is configured and still needs a live test. Additional hosted applications
will need per-project routing, leases, and isolation.
