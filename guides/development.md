# Development

Use Node.js 24. Docker applications require Docker Engine 28 or later and a
local Docker socket. The native runtime needs Node and the application's
reviewed dependencies.

```sh
npm ci
npm run validate:projects
npm run typecheck
npm test
terraform -chdir=infra fmt -check -recursive
git diff --check
```

The PHM test command runs the engine suite under `test/`. Run app checks
from their reviewed packages in the workspace.

On a trusted Linux Docker daemon with `node:24-bookworm-slim` and
`ubuntu:24.04` available locally, run
`PHM_DOCKER_SMOKE=1 node --test test/managed-workflow.test.ts`. The disposable
fixture exercises local native execution, local Docker, and concurrent
application sessions through the packaged production origin with mock S3,
DynamoDB, and Parameter Store.

Use Chromium or another local browser to exercise registration, approval,
startup, failure recovery, and logout after UI changes. Use a disposable
workspace for tests and a mock provider for publication. Check whitespace
in both tracked and new files. Follow the approval boundaries in
[AGENTS.md](../AGENTS.md). See the [AWS runbook](../infra/README.md#local-verification)
for Terraform validation with a mock provider.

## Final documentation review

Before publishing, review the full diff, including new files, comments, and
tests. Review commit messages, pull requests, and release notes for the
problem, change, design reason, and checks that actually ran. Check commands,
links, and examples against the implementation. State relevant verification
limits, preserve credits and authorship, and remove private paths, approval
discussions, and incidental tool output.

## Preview the public visitor launcher

From the PHM checkout, run `npm run preview:visitor` with Node.js 24.
The server binds to loopback and uses the production launcher, visitor
routes, and controller with in-memory state. The Recipes, QuoteFolio, and
ChapterList hostnames share one simulated EC2 host. The other hostnames
provide isolated scenarios. Application content is simulated. This preview does not use Docker, AWS credentials,
or application data.

| Preview | Browser URL |
| --- | --- |
| Recipes startup | http://127.0.0.1:4173/ |
| QuoteFolio startup | http://quotefolio.localhost:4173/ |
| ChapterList startup | http://chapterlist.localhost:4173/ |
| Already running | http://ready.localhost:4173/ |
| Another demo running | http://busy.localhost:4173/ |
| Shutting down | http://stopping.localhost:4173/ |
| Failure with a working retry | http://failure.localhost:4173/ |
| Startup timeout | http://timeout.localhost:4173/ |

Open a startup page and refresh during the checklist to see elapsed time
carry over. Open the same address in two tabs to check that they share an
activation. Reload after the app opens to see the direct redirect. Use
the browser's device and rendering tools to switch viewport, color scheme,
and motion preference. Restart the preview and use a fresh private browser
window to replay the initial scenarios. Pass a different port with
`npm run preview:visitor -- 4180` if needed.

Run `PHM_DOCKER_CACHE_TEST=1 node --test test/startup-cache.test.ts` to
exercise the real local Docker cache. The opt-in test uses Linux x86-64,
an accessible local Docker Engine and the existing
`node:24-bookworm-slim` image. It starts a disposable app with an isolated
SQLite database and a read-only tmpfs secret, prints image preparation and
readiness timings, and removes its test resources. These timings omit
EC2 boot, S3 and SSM latencies, and the public network.

## Try a native app

Follow the [README quick start](../README.md#quick-start) for a complete
contract and a runnable Node.js app. Use the workflow below when you
bring your own app.

## Register an application

1. Prepare a JSON file using version 1 of the contract.
   Declare the app and its services, pinned source revisions or approved
   images, loopback ports and health checks, environment names and secret
   references, resource limits, lifecycle settings, and routing. The
   [contract reference](contracts.md) documents the accepted fields.
2. For Docker, build the pinned image with the reviewed app's Dockerfile
   and file allowlist under `workspace/packaging/<id>/`. Save its immutable
   SHA-256 image ID in the contract. For a trusted native service, put the
   Node entry and its reviewed dependencies in the workspace and record
   the entry's SHA-256 in the contract.
3. Run `npm run phm -- register <file>`, `npm run phm -- validate <id>` and
   `npm run phm -- inspect <id>`. Use `register <file> --replace` for an update.
   Review the contract and dependencies, then run
   `npm run phm -- approve <id>`. Approval is tied to the exact contract
   bytes and, for a local entry, verifies the recorded file digest.
4. Start the app, exercise its real URL, and stop it. Use `status`,
   `logs`, and `doctor` to investigate startup or readiness problems.

Keep local secret values in `workspace/secrets/<id>/<NAME>` with mode
`0600`. A version 1 secret must declare `local: true` to use that file.
Production contracts reference SSM parameters within the app's namespace.
See [managed publication](operations.md#publish-a-managed-application)
for the production profile and packaging commands.
Build contexts and contracts contain only references to secrets. Direct
Docker launches pass declared local secret values through the container
environment, which Docker administrators can inspect.

## Legacy isolated onboarding

Use Linux or WSL with Node.js 24, Docker Engine 28 or later on a trusted
local socket, and AWS CLI v2 for Parameter Store operations. This workflow
requires one reviewed Node.js HTTP service that can start and answer its
readiness probe with loopback networking alone.

1. Review the exact upstream commit, dependencies, install scripts, and
   runtime code. Add `workspace/catalog/legacy/<id>.json` with a stable ID, a full commit
   SHA, an argument array beginning with `node`, and a readiness route and
   expected status. Set `deployment.public` to `blocked`. Set the working
   directory relative to `/app`, use an internal port between 1024 and 65535,
   and list every required setting and secret under `localApplication`.
   Use ordinary environment variables for non-sensitive settings and only
   SecureString references for secrets. Leave either list empty when unused.
2. Create `workspace/packaging/<id>/files.json` listing the tracked files PHM should
   export and `workspace/packaging/<id>/Dockerfile` with the reviewed build procedure.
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

Illustrative `workspace/catalog/legacy/example-app.json`. Replace the sample repository and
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
verify they have no additional grants that broaden access. Legacy onboarding uses the selected operator profiles. The separate managed
production workflow requires exact host permissions for its declared references.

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

## Contribute to PHM

Keep validation, execution, and infrastructure changes in their respective
modules. Use strict TypeScript and Node's built-in APIs when they meet the
need. Pass commands as argument arrays with shell execution disabled. Add
focused Node tests for changes in configuration behavior. Review your diff
against [AGENTS.md](../AGENTS.md) before publishing.
