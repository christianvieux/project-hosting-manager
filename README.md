# Project Hosting Manager

PHM runs reviewed applications on demand. Use it to test a pinned release
locally or put a small HTTP demo online for a short session, then stop the
compute when the session ends. A version 1 contract describes the runtime,
ports, health check, configuration, and limits.

Use **PHM Console** for the guided browser workflow or **`phm`** for the same
registry and runtime from a terminal. Both use the ignored local workspace.
The console runs on your computer and needs no additional cloud resources.

## Quick start

Use Node.js 24 on Linux or WSL and a browser on the same computer. From a
fresh checkout, run these commands:

```sh
npm ci
node examples/hello/prepare.mjs
npm run console -- init
npm run console
```

Set a password of at least 14 characters when prompted. Open
[PHM Console](http://127.0.0.1:4427/) and sign in. In **Local → Contract editor**,
import `workspace/packaging/hello/contract.native.json`, validate it, and
choose **Register application**. In **Applications**, review the contract and
the example source, approve it, and choose **Start locally**.

Open [the hello app](http://127.0.0.1:4329/). Expect `Hello from PHM.`
Use the app’s **Diagnostics** to see the health check and available logs.
**Starting** means PHM is still waiting for readiness. Stop the app from
**Applications** when you finish. The example needs no AWS account, Docker, or private configuration.
See the [example source](examples/hello/).

## Where PHM runs

| Workflow | Requirements |
| --- | --- |
| Local native | Node.js 24 and reviewed JavaScript. Runs as the current user. |
| Local Docker | Docker Engine 28 or later on a local socket, with the reviewed image already built or loaded. |
| AWS production | AWS CLI v2, a deployed PHM stack, an authorized profile, and a reviewed Linux x86-64 Docker image for each app. |
| Anonymous visitor launch | The managed catalog, an HTTPS project domain mapping, and an explicitly public release. |

## Architecture

The CLI and the loopback-only Console share a contract validator, catalog,
and lifecycle engine. A saved fingerprint ties approval to the exact
contract. The native supervisor runs reviewed JavaScript as the current
user. Local Docker runs a reviewed image from the local daemon. A local
run needs no production account. Set `PHM_HOME` to an absolute path to use
another workspace. Keep contracts, logs, secrets, and runtime state in
that ignored directory.

On AWS, API Gateway serves an HTTPS launcher while compute is stopped.
A control Lambda reserves a session in DynamoDB before starting EC2. A
VPC Lambda forwards HTTP to the ready application through a private
origin. The host verifies artifacts from S3 and runs the reviewed
container. In shared mode, several independent application sessions can
use the same host when their reservations fit. Conditional lease writes
keep concurrent starts and stops from reclaiming the wrong session.
The host has no public application ingress. Scheduled reconciliation and
an independent guest watchdog provide separate shutdown paths.

The proxy supports buffered HTTP requests and responses up to 1 MiB.
Streaming, WebSockets, and general redirect rewriting are outside the
supported profile. The app must serve its declared route and keep links
and assets compatible with that base path. Readiness can take a variable
amount of time on a cold host. Throttling and quotas limit starts, and
an expired session may need a fresh launch.

## Run and review an application locally

The terminal workflow for the example is:

```sh
node examples/hello/prepare.mjs
npm run phm -- register workspace/packaging/hello/contract.native.json
npm run phm -- validate hello
npm run phm -- inspect hello
npm run phm -- approve hello
npm run phm -- start hello
curl -fsS http://127.0.0.1:4329/
npm run phm -- status hello
npm run phm -- doctor hello
npm run phm -- logs hello
npm run phm -- stop hello
```

With Docker Engine 28 or later, build the reviewed Docker example using
the [example Dockerfile](examples/hello/Dockerfile) on a trusted daemon.

```sh
docker build -t phm-hello-local examples/hello
docker image inspect --format '{{.Id}}' phm-hello-local
```

Copy the [Docker contract](examples/hello/contract.docker.json) into the
ignored workspace. Set its image field to the reported `sha256:…` ID and
replace its source placeholder with the reviewed checkout's HTTPS URL and
full commit. Follow the same register, inspect, approve, and start commands
using that file and the ID `hello-docker`. Open `http://127.0.0.1:4330/app`
and stop the direct Docker session manually when done.

When changing a release, keep the previous approved contract and archive.
Register the revised contract with `register <file> --replace` and review
and approve the new fingerprint. Check app behavior and readiness against
the changed contract before publishing.

## Version 1 application contracts

A contract is a JSON document up to 64 KiB. Start from the shipped
[native](examples/hello/contract.native.json) or
[Docker](examples/hello/contract.docker.json) example. The editor in the
Console and `npm run phm -- validate <id>` use the same validation rules.
The [validator](src/catalog.ts) defines accepted fields and defaults.

| Fields | What to specify |
| --- | --- |
| `version`, `id`, `displayName` | Version `1`, a unique lowercase slug of up to 63 characters, and an optional display label. |
| `sources`, `runtime` | Reviewed HTTPS sources pinned to full Git commits. A native runtime requires a workspace-relative driver entry, exact SHA-256 and arguments. Docker uses an immutable image identity. |
| `services` | Service ID, port, memory, and a GET health path and exact expected status for the first service. Managed production needs one Linux amd64 service, at most 256 MiB, and a health route at the declared port. |
| `routing` | Route `/` or `/app` and an explicit cookie allowlist. Production uses `/app` and public cookies use the `__Host-` prefix. |
| `environment` | Separate ordinary setting names and secret references. Use empty arrays if unused. |
| `lifecycle` | Graceful stop of 1–30 seconds, idle limit of 1–20 minutes, and maximum runtime of 1–60 minutes. Native and managed runs are supervised. |
| `release` | Managed releases require archive SHA-256 and byte count, the single OCI manifest digest, and exact ordinary settings matching the names declared by the contract. |

Local ordinary values come from the Console workspace settings or launch
environment. Mark local secrets with `local: true` and use
`workspace/secrets/<id>/<NAME>` with mode `0600`. For production, declare
exact SecureString names under `/phm/apps/<id>/<NAME>`. Grant the host access
to those names and have the app read each secret from the file indicated
by `<NAME>_FILE`. Keep secret values out of contracts and image layers.

Managed containers run as UID/GID 1000. Outbound networking is isolated by
default. An explicit outbound profile allows only declared TCP destinations
and ports. With persistent storage enabled the application can write to its
own `/var/lib/phm-data`, capped at 256 MiB in shared mode. Optional browser
caching covers only reviewed exact CSS, JavaScript, and font paths with
content-versioned filenames and a public origin cache header.

## Install or connect to AWS

An existing stack needs AWS CLI v2 and approved operator access. For a fresh
stack, use the [Terraform module](infra/) with Linux x86-64 Node.js 24,
Terraform 1.10 or later, and an account authorized for the
regional resources and DNS. The module targets `us-east-1`. Use dedicated
phased deployment permissions and a runtime boundary. Start with the
[policy templates](infra/iam/) and a separate versioned state backend
based on [the backend example](infra/phm.s3.tfbackend.example). Keep
state, plans, rendered installation settings, and activation credentials
private. Check the expected AWS account and role before each phase.

Prepare the local bundles using `node infra/prepare.mjs`. Set
`TF_VAR_bootstrap_bundle_path` to the generated `host.tar.gz` and
`TF_VAR_lambda_bundle_path` to `lambda.zip`. Both are in
`workspace/artifacts/phm/` by default. Set the account ID, reviewed
launcher hostname, a pinned Canonical Ubuntu 24.04 x86-64 AMI, runtime
boundary ARN, and AWS CLI version and exact ZIP digest in private Terraform
inputs. Set `aws_profile`, `account_id`, `launcher_host`, `host_ami_id`,
`runtime_boundary_arn`, `aws_cli_version`, and `aws_cli_sha256` in that file.
Verify the AWS CLI installer signature before recording its digest.
Store the 32-byte activation token as lowercase hex in a private file.
Provide only the SHA-256 of that exact hex text, without a newline, as
`TF_VAR_activation_hash`.

Initialize Terraform with the dedicated backend and verify its default
workspace. Review each plan before applying with the authorized role.
First request and DNS-validate the launcher certificate. Preview the full
stack, then provision the empty API if the deployment role needs an exact
API ID to scope child-resource permissions. Render the scoped policy with
`infra/iam/render.py --help` and have it reviewed before the full plan.
The reviewed full plan should retain the API ID and exclude unrelated
changes or replacements. After deploying, map the launcher hostname to its
gateway DNS target. Public visitor domains also require a validated wildcard
certificate and mapping. Review state, DNS changes, cost, and recovery
before each authorized step. For the full preview use the isolated backend
configuration and ignored variable file created for the installation.

```sh
terraform -chdir=infra init -reconfigure -backend-config=phm.s3.tfbackend
terraform -chdir=infra workspace show
terraform -chdir=infra plan -var-file=prototype.tfvars -out=prototype.tfplan
terraform -chdir=infra show prototype.tfplan
```

Install the digest-pinned managed host bundle before publishing managed
releases. Enable the managed catalog, grant the host read access to the
exact engine artifact, and use the reviewed [host installer](infra/host/install-managed.sh)
on the authorized instance. Verify the managed service and watchdog.
Enable shared host operation only after installing the compatible host
and watchdog. Preserve the previous engine bundle and stack inputs for
rollback. Test a reviewed disposable release before opening visitor access.

In **AWS → Settings**, enter the profile, region, artifact bucket, lease
table, instance ID, and deployed HTTPS launcher URL. Save and restart the
Console, then choose **Check production**. For start and stop controls,
configure the absolute path of the private mode-`0600` token file for that
launcher origin. For an AWS IAM Identity Center profile, use
`aws configure sso --profile phm-operator`, `aws sso login --profile phm-operator`,
and `aws sts get-caller-identity --profile phm-operator --region us-east-1`.

## Publish and control a production release

1. Build the reviewed Linux amd64 Docker image with an exec-form entry,
   a non-root user, and OCI source and revision labels matching the first
   source pin. Tag it `phm-managed/<id>:<commit>`.
2. Export the single-platform image with `docker image save --platform linux/amd64 <tag>`
   and compress it with `gzip -n`. Record the image ID, compressed archive
   SHA-256 and byte count, and single OCI manifest digest. Production uses
   a driver-free contract. Test the exact image and contract locally.
3. Register, inspect, and approve the contract. Use **AWS → Deployment**
   or `npm run phm -- publish <id> <archive>`. For terminal operations,
   configure the AWS profile and region and set `PHM_ARTIFACT_BUCKET`,
   `PHM_LEASE_TABLE`, and `PHM_INSTANCE_ID` to the matching installed
   resources. Enable public access explicitly for an approved public
   release only. Existing compatibility deployment blocks take precedence.
4. Use **Applications** to start, check readiness, inspect diagnostics, and
   stop. For terminal controls, set `PHM_LAUNCHER_URL` and
   `PHM_ACTIVATION_TOKEN_FILE` and use `activate <id>`,
   `production-status`, and `production-stop <id>` via `npm run phm --`.
   In shared mode, `production-restart <id>` and `production-logs <id>`
   operate on the selected application when supported by its session.
5. Use `unpublish <id>` when retiring a release. Restore a previous
   approved contract and matching immutable archive for rollback. After
   stopping, verify the application's lease is idle and that EC2 stops
   once the final session has ended and cleaned up.

Activation starts billable compute. The launcher throttles requests, the
engine enforces readiness, idle and runtime limits, and the host shuts down
after the final session. Storage and other AWS resources can still incur
charges. Use an authorized operator to review readiness, logs, and the
lease before retrying an ambiguous request. Use production controls to keep
the host and leases in sync.

## Troubleshoot and develop

- **Registration or approval fails.** Run `validate <id>` and `inspect <id>`
  through the CLI. Check the source pin and image or driver digest. Approve
  again after editing and re-registering.
- **The app never becomes ready.** Use **Diagnostics** or
  `npm run phm -- doctor <id>`. Check the declared port, health path and
  response, approved settings, and runtime permissions.
- **Production status or controls fail.** Confirm AWS identity, region,
  and resource names. Check SSO expiry and the launcher origin and token
  file settings. Use authorized CloudWatch and EC2 logs to distinguish
  bootstrap, app health, lease, and authorization failures. Use scoped AWS
  reads for an investigation that must be strictly read-only.
- **A release starts slowly or returns 429.** Allow time for readiness,
  check current host and application requests, and inspect throttling
  before retrying. Direct activation retries remain an operator decision.

Use Node.js 24 and run:

```sh
npm ci
npm run validate:projects
npm run typecheck
npm test
```

`npm run preview:visitor` serves a local visitor preview with in-memory
cloud state. On a trusted Docker daemon with the required test images
already loaded, `PHM_DOCKER_SMOKE=1 node --test test/managed-workflow.test.ts`
exercises the packaged production origin with mock services. For local
Terraform checks, prepare the bundles, set the two bundle paths above,
then run `terraform -chdir=infra init -backend=false`,
`terraform -chdir=infra validate`, and `terraform -chdir=infra test` in a
disposable checkout.

### Legacy isolated onboarding

The compatibility registry under `workspace/catalog/legacy/` still accepts
the original isolated local contract. For a reviewed legacy entry, use
`npm run phm:app -- build <id> --reviewed`, then
`npm run phm:app -- run <id> <reviewed-image-id>`. The same CLI provides
`status <id>` and `stop <id>`. Use the version 1 contract for new applications.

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
