# Manual deployment and operations

Run these commands from the checkout with Node.js 24. Use the Console or
CLI against the same workspace. `PHM_HOME` selects a different absolute
workspace path.

## Run from the local workspace

PHM starts with an empty catalog and creates directories under the ignored
`workspace/` as needed. Use `npm run phm -- list` to see registered contracts.
Keep local runtime data owner-only. The workspace holds contracts in
`catalog/`, reviewed application files in `packaging/`, release files
in `artifacts/`, approvals and Console settings in `state/`, and native
diagnostics in `logs/`.

Start with the shipped example, or put reviewed app files in
`workspace/packaging/<id>/` and prepare a local contract using the
[contract reference](contracts.md).

```sh
node examples/hello/prepare.mjs
npm run phm -- register workspace/packaging/hello/contract.native.json
npm run phm -- validate hello
npm run phm -- inspect hello
```

Registration copies the contract into the catalog. Validation reports the
saved fingerprint and inspection prints the contract. Review the source,
its dependencies, and the startup arguments against those fields. For
native code, verify the named entry file. For Docker, inspect the reviewed
image and compare its immutable identity.

```sh
npm run phm -- approve hello
npm run phm -- start hello
curl -fsS http://127.0.0.1:4329/
npm run phm -- status hello
npm run phm -- doctor hello
npm run phm -- logs hello
npm run phm -- stop hello
```

The curl command returns `Hello from PHM.` while the app is ready. Native
lifecycle limits also stop an expired run. The CLI and Console read the same
saved ordinary settings and use the shell environment for values absent from
the workspace. Set `local: true` on secret references you want locally and
place their values in
`workspace/secrets/<id>/<NAME>` with mode `0600`. Keep local settings and
credentials out of the build context.

To update, save the revised contract in the ignored workspace and run
`npm run phm -- register <file> --replace`. Validate, inspect, and approve
the new fingerprint before starting it. Retain a copy of prior approved
JSON and any associated archive to roll back.

### Try the Docker example locally

Use Docker Engine 28 or later on a trusted local socket. Build the
[example Dockerfile](../examples/hello/Dockerfile) and inspect the image ID.

```sh
docker build -t phm-hello-local examples/hello
docker image inspect --format '{{.Id}}' phm-hello-local
```

Run `node examples/hello/prepare.mjs` to copy the example files into the
workspace. Save a separate copy of
`workspace/packaging/hello/contract.docker.json` and set `services[0].image`
to the reported `sha256:…` ID. Replace the source placeholder with the
reviewed checkout's HTTPS URL and full commit. Register that contract and
follow the same validation, approval, and start steps using `hello-docker`.
Open `http://127.0.0.1:4330/app` and expect `Hello from PHM.`. A direct
local Docker session runs until stopped. Use `npm run phm -- stop hello-docker`
when finished.

### Review an upstream update

Keep each source repository and intended branch in private application notes.
For applications with separate frontend and backend repositories, record and
check both branches independently. Use a separate review checkout or a bare
Git cache in the ignored workspace. Fetch the exact branch and compare the
fetched commit with the approved source pin. Review both the commit history
and the resulting diff before updating any pin, file allowlist, dependency
lock, or packaging overlay.

Rebuild the reviewed package, record the exact source and image digests in
the contract, and validate and approve the saved bytes. Verify readiness and
the application’s workflows locally, including a restart against existing
data. Retain the previous approved contract and artifact for rollback.
Publish the new immutable release only when deployment is authorized.
Start and production activation use the approved release without fetching
branch heads or rebuilding packages.

## Publish a managed application

Production requires an installed PHM control plane and managed runtime.
Confirm the supported runtime profile and the approved publishing and
activation scopes before using the commands below.
[Install or update the AWS stack](../infra/README.md#deploy-phm-independently)

### Prepare and review the image

1. Review the exact source revision and its dependencies. Use the
   [Docker example](../examples/hello/) for the file layout. Review or supply
   a Dockerfile that uses a non-root UID/GID, explicit runtime file
   permissions, and an exec-form entry. Use a single Linux amd64 service
   with an internal health route, at most 256 MiB, and `/app` routing.
2. Tag the built image for the approved source. Set `repo` and `revision`
   to your reviewed source URL and full commit. Set `id` to the contract ID
   and use a reviewed build context.
3. Export the exact tag as a single-platform Docker archive. The export is a
   workspace artifact. Keep a copy alongside the corresponding saved
   contract if you need rollback.

```sh
id=hello-docker
repo=https://github.com/example-org/hello
revision=0123456789abcdef0123456789abcdef01234567
tag="phm-managed/$id:$revision"
archive="$PWD/workspace/artifacts/$id.tar.gz"
umask 077
mkdir -p workspace/artifacts
docker build --platform linux/amd64 --provenance=false \
  --label "org.opencontainers.image.source=$repo" \
  --label "org.opencontainers.image.revision=$revision" \
  -t "$tag" workspace/packaging/hello
docker image save --platform linux/amd64 "$tag" | gzip -n > "$archive"
docker image inspect --format '{{.Id}}' "$tag"
sha256sum "$archive"
wc -c < "$archive"
tar -xOzf "$archive" index.json
```

The last commands report the local image ID, archive digest, byte count,
and OCI manifest digest. Copy these into the [production contract](contracts.md#production-docker-example).
Remove the `sha256:` prefix from the manifest digest. Set the exact
non-secret settings declared by `environment.required`. For credentials,
declare SecureString references and arrange exact-name host access. Each
secret is supplied in a read-only runtime file, with its path in
`<NAME>_FILE`. Configure outbound and storage in the managed production profile
when the app needs them. Use exact names and ports, a least-privilege
database user, and TLS validation. Review public browsing, authentication,
and asset permissions before enabling visitor access.
[Docker archive export](https://docs.docker.com/reference/cli/docker/image/save/)

### Register, approve, and test

Save the final contract as `workspace/packaging/hello/managed.json`.
Set the contract's service ID and local port to the ones you will test.
For the template's port of 4330, the local test looks like this:

```sh
npm run phm -- register workspace/packaging/hello/managed.json
npm run phm -- validate "$id"
npm run phm -- inspect "$id"
npm run phm -- approve "$id"
npm run phm -- start "$id"
curl -fsS http://127.0.0.1:4330/app
npm run phm -- doctor "$id"
npm run phm -- stop "$id"
```

Review the saved fields before approval. The local test should reach the
configured health status and serve the expected contents. Production
publication validates the archive again. Existing compatibility registry
public deployment blocks still apply.

### Connect to AWS and publish

Use the installed stack values and an authorized AWS CLI v2 profile. The
examples assume your terminal already has `PHM_ARTIFACT_BUCKET`,
`PHM_LEASE_TABLE`, and, to check EC2, `PHM_INSTANCE_ID` set to the deployed
resources. Keep them in the ignored workspace or your shell configuration.

```sh
export AWS_PROFILE=phm-operator AWS_REGION=us-east-1
aws sso login --profile "$AWS_PROFILE"
aws sts get-caller-identity --profile "$AWS_PROFILE" --region "$AWS_REGION"
npm run phm -- production-status
npm run phm -- publish "$id" "$archive"
```

Confirm the AWS account and role shown by STS. The publisher writes
content-addressed S3 objects and updates the DynamoDB catalog record.
The launcher picks up the new release on reload. If a write is
unconfirmed, check the catalog and immutable objects with the appropriate
operator access before retrying. [AWS identity output](https://docs.aws.amazon.com/cli/latest/reference/sts/get-caller-identity.html)

### Activate and stop production

Use the deployed launcher and an owner-only token file containing the
existing 64-character hex activation token. Keep the token value out of
shell arguments and history. Set `PHM_LAUNCHER_URL` to the launcher HTTPS
origin and `PHM_ACTIVATION_TOKEN_FILE` to the absolute token file path.
For example, the URL might be `https://demo.example.com`.

```sh
npm run phm -- activate "$id"
npm run phm -- production-status
```

The first accepted application starts billable EC2 capacity. Additional
applications can start when the shared host has sufficient capacity. Wait for
readiness, then open the visitor URL or the operator `/app` route.

```sh
npm run phm -- production-stop
npm run phm -- production-status
```

In shared mode, use `production-stop <id>` to stop one application,
`production-restart <id>` to start its currently published release after
cleanup, and `production-logs <id>` to read available output for a ready
application. Releases declaring secrets use startup diagnostics in the
managed journal. The Console exposes the same controls.

Shutdown is asynchronous. With shared mode enabled, an unscoped shutdown
requests cleanup for all sessions. Wait for EC2 to stop after cleanup.
If the profile lacks state access, use the existing launcher and a
separately authorized EC2 check.

## Enable shared production sessions

Schedule a maintenance window. Suspend visitor launches and operator
activations, then drain all managed and compatibility sessions. Record
the installed bundle hashes, instance configuration,
catalog and idle host items, watchdog units, and current app data backups.
Preserve the existing instance and encrypted root volume.

The existing PHM control Lambda can hold the maintenance window. Setting
its reserved concurrency to zero blocks visitor and operator activations
while the proxy and scheduled sweep remain available. Drain through the
normal stop controls before taking the hold, then verify the idle lease
and stopped instance again. Record the prior concurrency and keep the hold
in the reviewed migration plans until the host, controller, and releases
are ready. Verify the quiesced database copy before switching the host runtime.

The resize configuration sets `host_instance_type = "t3.small"` and keeps
Standard CPU credits. Keep the deployed AMI ID, bootstrap bundle, subnet,
private address, and root volume settings. With launches suspended and the
host stopped, review a saved Terraform plan for an in-place
`aws_instance.host` update. Halt if Terraform plans instance replacement,
volume replacement, or unrelated changes. Confirm the same instance and
volume IDs and the credit mode before resuming launches. The shared
application memory budget defaults to 1,408 MiB on the small.

Install the reviewed managed host bundle and its watchdog using the in-place
runbook. Confirm the host service and timer before enabling
`enable_shared_host` on the Lambda stack. Supply a measured
`host_application_memory_mib` budget appropriate to the instance. Start
with one managed release, verify cleanup and host shutdown, then verify
parallel starts on the existing visitor hostnames. After updating the
controller, set `PHM_SHARED_HOST=1` in the publishing terminal or Console
process to record the exact memory, outbound, and persistent storage
profile for admission when republishing approved contracts. Existing
catalog entries use the maximum profile.

For an existing persistent app, verify its stopped database backup and size
before its first shared-mode activation. PHM copies
`state/persistent/<id>` into `state/volumes/<id>.ext4` on the same encrypted
disk. It preallocates 256 MiB and mounts the filesystem at
`state/volumes/<id>`. Check data and application integrity after the first
start and restart. The old directory is a migration input once the image
exists, and current writes live in the image.

To roll back, prevent starts, drain all sessions, and stop EC2 after backing
up the new filesystems. Before restoring an older runtime, copy current app
data from each ext4 image into its former directory with the
application stopped. Verify database integrity and UID/GID 1000 ownership.
Keep the image and prior data copy until the restored app passes checks.
Restore the previous Lambda and host bundles, watchdog units, and idle host
item. If the previous Lambda catalog reader predates resource metadata,
restore its catalog shape by removing the `resources` field from republished
entries and retain their immutable digests and public settings. Confirm
hostname routing, readiness, and shutdown against one release first.
To revert the resize, use `host_instance_type = "t3.micro"` in a separate
reviewed in-place plan with the host stopped. The default application
memory budget returns to 640 MiB.

### Pause production activations

With launcher authorization configured, use
`npm run phm -- production-pause` to close admission on the configured
installation. PHM cancels queued restarts in the same conditional lease
update. Reservations already accepted can complete. Use the usual
application or global shutdown controls to drain active sessions.
Status remains available, and host shutdown still follows the normal
lifecycle. Use `npm run phm -- production-resume` explicitly when ready.
Resuming makes new requests eligible and leaves canceled restarts canceled.

### Update, roll back, or unpublish

To update, run `register <contract-file> --replace`, validate and approve
the new contract, test it locally, then publish its verified archive. A
running lease retains the version selected at activation. To roll back,
register the saved prior approved bytes with `--replace` and publish their
matching archive again. Review whether visitor access should be enabled
for that version.

```sh
npm run phm -- unpublish "$id"
```

Unpublishing removes the application from future catalog selections and
closes its visitor route. Request shutdown separately for an active lease.
Retain the S3 objects for active leases and any approved rollback window.

## Remove a local registration

Configure the same AWS CLI profile, region, and `PHM_LEASE_TABLE` used by the
production installation. PHM uses the catalog and lease reads to confirm the
application is unpublished and has no active production session. Stop the
local runtime, wait for running operations, and unpublish explicitly if
needed. The confirmation repeats the exact application ID.

```sh
npm run phm -- unregister <id> --confirm <id>
```

The command removes the version 1 contract, its approval, and saved Console
contract history and approvals under the selected workspace. Source, images,
archives, local settings, logs, secrets, persistent data, and AWS resources
are retained. Registering the same contract again requires fresh approval.
Archive a same-ID local compatibility manifest first. Compatibility registry
entries, custom Docker drivers, and catalogs outside the selected workspace
are outside this workflow.

## Enable visitor access for a release

Publish with `npm run phm -- publish "$id" "$archive" --public` only when
anonymous visitor launches are approved. A ready release opens directly.
Opening a stopped demo in a visible browser submits a same-origin launch
POST. **Start demo** remains available when the application can start.
GET and HEAD requests, link previews that do not run a visible page,
and status checks do not reserve the host. Link to `/` for a project's
default landing page or to a specific `/app` route on its canonical or
alias hostname. A browser document navigation to a sleeping, starting, or
stopping app opens the launcher on its canonical host. The launcher URL
keeps the path and query through refreshes and returns the visitor there
after readiness. Query values may be percent-encoded. Route segments use
letters, numbers, `.`, `_`, `~`, and `-`, with dot segments excluded.
Redirect targets use paths up to 512 characters. URL fragments are outside
the startup redirect contract.

Subresource requests, programmatic fetches, and non-browser requests get
an HTTP response from the canonical proxy. An offline app returns 503 for
these requests. PHM validates the route format and the application handles
route existence after readiness. A form submission requires a new action
by the visitor.
The launcher follows recorded startup stages and elapsed time, shares recent status and launch attempts
across tabs on the same hostname, and opens the app on readiness. A full
host keeps serving its active applications. Status checks and assets served
from browser cache leave session deadlines unchanged. A background tab
extends idle time only when it makes a successful application request that
reaches PHM. Maximum runtime still applies. Use the
[local preview](development.md#preview-the-public-visitor-launcher) before rollout.
The environment uses a wildcard project-domain API mapping and one wildcard
DNS CNAME, such as `*.projects.example.com`. An approved release published
under the ID `hello-docker` opens at `hello-docker.projects.example.com`.
The catalog controls visitor access for each hostname. PHM serves a shared
icon at `/favicon.ico` on published project hosts. Use relative links under
`/app` and reviewed
`__Host-` cookies with `Secure; HttpOnly; Path=/`, a suitable SameSite
policy, and host-only scope. Verify the route and cookies over HTTPS.
[Domain setup](../infra/README.md#enable-public-project-domains)

### Portfolio integration

A portfolio can read `GET /__phm/projects/<id>` from the configured launcher
over HTTPS. For several cards, send one
`GET /__phm/projects?ids=notes-app,library` with 1 to 20 distinct catalog IDs.
Keep those IDs in the portfolio's project data even when the public hostnames
use aliases. The response preserves the requested order.
The response is `{"projects":[{"project":"notes-app","state":"sleeping","url":"https://notes.projects.example.com/"},{"project":"library","state":"not_published"}]}`.
Each entry uses the same state and optional fields as the single-project
response, including the preferred visitor `url` for a public release.

Set Terraform's `project_status_origin` to the exact HTTPS origin of the
portfolio and enable public projects. The launcher sends
`Access-Control-Allow-Origin` for that origin and `Vary: Origin`. Use a plain
GET with `credentials: 'omit'` and no custom headers. A preview on a different
origin needs a configuration that allows its origin to read the response.

| State | Meaning |
| --- | --- |
| `online` | The matching release passed readiness and has a live session. |
| `sleeping` | The published project can be launched. |
| `starting` | Startup is in progress. The response can include `stage`, `startedAt`, and `asOf`. |
| `stopping` | The application session or shared host is shutting down. |
| `busy` | A different release or application holds the matching runtime slot. |
| `capacity` | The shared host cannot reserve resources for this project. |
| `maintenance` | The operator has paused new activations. |
| `unavailable` | The application failed or timed out. `reason` can be `startup_failed` or `startup_timeout`, and `releasing` can report pending cleanup. |
| `not_published` | The ID has no public release. |

Timestamps are Unix milliseconds. A ready response can include `readyAt`.
An invalid ID list returns HTTP 400. A read failure returns HTTP 503 and
leaves the portfolio's runtime state unknown. Each batch reads the catalog
once and reads the shared session record at most once. Polling leaves host
admission and idle deadlines untouched.

Use the public project URL for navigation. Status and previews leave the
host asleep. The project's visible launcher submits a same-origin POST when
startup is available. For future prewarming, use an explicitly enabled
application and a short-lived, single-use admission grant from a trusted
portfolio backend. Such an endpoint would need its own throttle, existing
capacity and maintenance checks, and a budget for speculative starts.

## Preserve application data

An opted-in app's directory is under `persistent/<id>` in the managed host's
state directory. Back up the database with the application's supported
backup method while preserving the original. Provision any initial data
as UID/GID 1000 with owner-only permissions. Apply migrations and seed
missing data idempotently inside the reviewed container. Verify integrity
and exercise a container restart and EC2 stop/start before relying on
persistence. Back up the volume or export application data separately for
recovery from volume loss.

## Manage a production secret

Use Linux or WSL and the scoped AWS writer profile with history disabled.
The CLI accepts a value over stdin for a declared reference. For rotation,
add `--replace` after the variable name.

```bash
aws configure set cli_history disabled --profile "$AWS_PROFILE"
(
  set +x
  IFS= read -r -s -p 'New secret value: ' phm_secret || exit 1
  builtin printf '\n' >&2
  builtin printf '%s' "$phm_secret" |
    npm run phm -- secret-put "$id" APP_SIGNING_KEY
)
```

Start a fresh lease and verify readiness after rotation. Scope production
host access to the declared parameter. Retire the old credential at its
issuer after the new value works.

## Diagnose and recover a production session

Start with the Console or `production-status`. Check the lease, deadlines,
active fingerprint, host state, and recorded startup failure. AWS identity
alone does not grant catalog, lease, publication, or host access. HTTP
`503` during startup or after shutdown is expected for an unavailable app.

If a release fails readiness, verify the source and image identity, startup
permissions, declared settings, and health route. The controller and proxy
log lifecycle events. An authorized operator can inspect
`journalctl -b -u phm-managed.service` for managed startup stages.
Match `managed_runtime_initialized` and `managed_startup_timing` to the
lease's `startedAt` timestamp. Take both a first start and a cached start
from stopped EC2 after an approved rollout. Time the visitor navigation,
lease reservation, recorded `readyAt`, and first useful app content.
The launcher emits a `phm:redirect` browser performance mark when it
opens the app. Capture it before navigation clears the launcher document.

Use a scoped read-only host diagnostic after the app opens. The following
commands distinguish guest boot from Docker initialization and PHM work.

```sh
systemd-analyze time
systemd-analyze critical-chain phm-managed.service
systemctl show docker.service -p ExecMainStartTimestampMonotonic -p ActiveEnterTimestampMonotonic
journalctl -b -u phm-managed.service --no-pager
```

Compute launch and lease retrieval are included in the host's
`compute_runtime` time. Cache hits skip archive retrieval and full
verification. Secret retrieval, network setup, and storage preparation
can overlap. The host runs short AWS CLI calls one at a time to reduce
CPU contention. The total configuration time shows how long the app waited
before it could start.
Application logs are disabled for releases declaring secrets.

For browser asset errors, keep the failed path, response status, response
headers, body, timestamp, and API Gateway request ID. The proxy records the
request ID on origin failures. Match the minute against API Gateway `4xx`,
`5xx`, and integration latency, and against proxy Lambda
`ConcurrentExecutions`, `Throttles`, and `Duration`. Compare failures
with single requests for the same assets through the public route.
Check EC2 CPU utilization and `CPUCreditBalance` separately from HTTP
throttling. A verified image hit avoids archive work, and the host can
still run out of CPU credits under repeated starts.

For external images, verify reuse rights and availability before adding a
direct HTTPS source. Load the image from that source and use descriptive
text or omit the image if it is unavailable. Keep external copies out of
the release archive. The visitor proxy accepts an explicit
`Cache-Control: public, max-age=…` on eligible raster responses and emits a
browser-only policy capped at one hour. HTML, API responses, the shared
operator route, and cookie-bearing responses keep their existing no-store
policy. Use the [contract policy](contracts.md#services-and-routing) to
opt in for reviewed CSS, scripts, and fonts. Compare cold and warm
Chromium navigation before requesting capacity or delivery changes.

Use the [production recovery runbook](../infra/README.md#read-only-diagnostics)
for scoped AWS diagnostics.
