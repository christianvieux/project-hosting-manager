# Manual deployment and operations

Run these commands from the checkout with Node.js 24. Use the Console or
CLI against the same workspace. `PHM_HOME` selects a different absolute
workspace path.

## Run from the local workspace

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
lifecycle limits also stop an expired run. A direct local Docker launch is
a manual session until stopped. For required ordinary settings, export
the names declared in the contract before starting. Set `local: true` on
secret references you want locally and place their values in
`workspace/secrets/<id>/<NAME>` with mode `0600`. Keep local settings and
credentials out of the build context.

To update, save the revised contract in the ignored workspace and run
`npm run phm -- register <file> --replace`. Validate, inspect, and approve
the new fingerprint before starting it. Retain a copy of prior approved
JSON and any associated archive to roll back.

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
`<NAME>_FILE`. If the app needs an external database, network, or durable
storage, review that setup with the application operator before publication.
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

Activation submits a start request that can consume the UTC quota and
start billable capacity. Wait for the lease to report readiness, then
exercise `/app` on the launcher. The launcher's status view is also
available to the operator. A busy host is already reserved. The allowance
resets at midnight UTC.

```sh
npm run phm -- production-stop
npm run phm -- production-status
```

Shutdown is asynchronous. Wait for an idle lease and confirm EC2 is
stopped. If the profile lacks lease access, use the existing launcher and
a separately authorized EC2 check.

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
anonymous visitor launches are approved. This uses the same start quota.
The environment needs an existing wildcard project-domain mapping and an
explicit CNAME for your application (for example,
`hello-docker.projects.example.com`). Obtain the CNAME target from the
platform operator. Use relative links under `/app` and reviewed
`__Host-` cookies with `Secure; HttpOnly; Path=/`, a suitable SameSite
policy, and host-only scope. Verify the route and cookies over HTTPS.
[Domain setup](../infra/README.md#enable-public-project-domains)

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
`journalctl -b -u phm-managed.service` for managed startup stages. Production
app logs are disabled for releases declaring secrets. Use the
[production recovery runbook](../infra/README.md#read-only-diagnostics)
for scoped AWS diagnostics.
