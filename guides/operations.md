# Operations

The [AWS runbook](../infra/README.md) covers the existing launcher, lease and
shutdown checks, cost assumptions, and recovery. The
[IAM runbook](../infra/iam/README.md) covers the scoped delivery policy and
the full Terraform plan.

During an explicitly approved session, use the token-gated launcher to
activate and stop the demo. When the session ends, independently confirm EC2
is `stopped`, the launcher is offline, and `/app` returns HTTP 503. The lease
limits starts to two per UTC day. An authorized lease reader can verify the
remaining budget before activation. Keep the one-minute sweep and 65-minute
host watchdog enabled.

The Company Website recovery listener passed a live check. The pinned SSM
document also retains a rollback mode that restores the original fixture.
A live invocation of that rollback mode is pending.

The sweep stopped live disposable leases at their idle and maximum-runtime
deadlines. A separate watchdog exercise used the installed timer and
poweroff service with a one-boot deadline under `/run`. EC2 reported
instance-initiated shutdown, and the sweep returned the lease to idle.
The persistent watchdog interval stays at 65 minutes.

See the [AWS verification summary](../infra/README.md#verification-status)
for the scope of the production checks.

## Run from the local workspace

From the PHM checkout, run `npm run phm -- list`. Use
`npm run phm -- inspect <id>` to see the image, ports, and required setting
names. Review the owner-controlled contract, entry point, and its dependencies,
then run `npm run phm -- approve <id>` for a new or changed local contract.
Use `start`, `status`, `logs`, `doctor`, `stop`, or `cleanup` with the
same application ID. Use `build <id>` to invoke reviewed packaging when an
image is missing, then confirm its digest before changing the approved
contract. Cleanup stops runtime resources. Disposable databases
and files stay available across restarts. The existing
`node packaging/local.mjs start|status|stop <id>` command delegates to PHM.

The [workspace README](../workspace/README.md) describes each storage
directory. To use a separate workspace, set `PHM_HOME` to its absolute
path. `PHM_CATALOG_DIR` can select another contract directory. The
existing app build and delivery scripts use helper symlinks in their
packaging tree to resolve the engine. Repoint those links when carrying
the packaging tree to another checkout.

A manual local Docker run stays up until you stop it. Native execution uses
the contract's lifetime limits. For a first session, try the
[local example](development.md#try-a-native-app).

## Publish a managed application

Use the standalone engine rollout below before publishing any application.
Production publication and activation require separate approval.
[Deploy PHM independently](../infra/README.md#deploy-phm-independently)

1. Prepare a version 1 contract in the workspace. Use one driver-free Linux
   x86-64 Docker service, a primary pinned HTTPS source, its local `sha256:…`
   image ID, a readiness route, up to 256 MiB RAM, and `routing.path`
   set to `/app`. The app reads `PORT`, listens on container loopback or
   all container interfaces, and handles `/app` paths. Use an exec-form
   image entry point and UID/GID 1000. Set explicit image permissions for
   runtime files, such as `COPY --chmod=0644` for a Node entry file, and
   verify that UID 1000 can read them. Build with OCI source and revision
   labels matching the first source pin. Include any additional reviewed
   source pins in the contract.
2. Tag and export the exact reviewed image. Use an ignored archive path.
   Read the archive size and SHA-256 and the manifest digest from the
   export. Set `release.archiveSha256`, `release.bytes`, and
   `release.production.manifestSha256` to those values. The two contract
   digest fields omit the `sha256:` prefix.

   ```sh
   tag="phm-managed/$id:$revision"
   archive="$PWD/workspace/artifacts/$id.tar.gz"
   docker image tag "$image_id" "$tag"
   docker image save --platform linux/amd64 "$tag" | gzip -n > "$archive"
   sha256sum "$archive"
   wc -c < "$archive"
   tar -xOzf "$archive" index.json
   ```
3. Set `release.production.settings` to the exact non-secret values named
   by `environment.required`, or `{}` if there are none. Use secret
   references under `/phm/apps/<id>/<NAME>` for credentials. Register
   each as a SecureString and grant the host exact `ssm:GetParameter`
   access using the application policy renderer. The container receives
   `<NAME>_FILE` pointing to a read-only file. PHM disables Docker
   app logs for releases with secrets and retains host stage diagnostics.
   The app must read the path named by `<NAME>_FILE`. If a parameter is
   missing or access is denied, PHM stops startup before opening the
   managed listener. Check the exact parameter name and role grant
   through the approved operator path.
4. Register, validate, inspect, and approve the contract. Smoke-test the
   Docker image locally before publishing. Local settings come from the
   operator environment and local secret values from owner-only files.
   An existing legacy public deployment block takes precedence.

   ```sh
   npm run phm -- register "$contract_file"
   npm run phm -- validate "$id"
   npm run phm -- inspect "$id"
   npm run phm -- approve "$id"
   npm run phm -- start "$id"
   npm run phm -- doctor "$id"
   npm run phm -- logs "$id"
   npm run phm -- stop "$id"
   ```
5. Use the approved publisher identity with `AWS_REGION=us-east-1`,
   `PHM_ARTIFACT_BUCKET` set to the existing private bucket, and
   `PHM_LEASE_TABLE=phm-prototype-lease`.

   ```sh
   npm run phm -- publish "$id" "$archive"
   ```

   The launcher lists the new application on its next load. Select it,
   activate with the existing token, wait for `ready`, and exercise
   `/app`. Stop through the launcher and confirm `offline` and EC2
   `stopped`. Use Lambda logs and, with authorized host access,
   `journalctl -u phm-managed.service -b` for phase diagnostics.
6. Run `npm run phm -- unpublish "$id"` to remove future selections.
   Stop any active lease through the launcher. Roll back by registering
   the prior approved bytes with `--replace` and publishing their
   approved archive again. Retain both content-addressed objects while
   they are needed for active leases or rollback.

## Enable visitor access for a release

After approval for anonymous usage, publish with
`npm run phm -- publish "$id" "$archive" --public`. The flag applies to
the release being published. An ordinary publish clears the flag.
Unpublishing or clearing it also closes the visitor route for an active
release. Use the administrative launcher to stop that session.

Use relative links and redirects within `/app`. Browser writes require
the exact project origin. Declare permitted cookie names with the
`__Host-` prefix and send them with `Secure; HttpOnly; Path=/`. Omit
`Domain` and choose a suitable `SameSite` policy. Verify routing and cookie
behavior on the project's HTTPS hostname before sharing it.
See the [domain rollout](../infra/README.md#enable-public-project-domains).

For `unavailable` with `startup_failed`, check the controller and proxy
logs for the lease version and startup failure. Use the managed service
journal for app configuration and readiness details. The visitor page
shows a generic retry message and preserves the daily limit.

## Diagnose and recover a production session

A ready session accepts requests at `/app`. HTTP 503 is expected when the
launcher says `offline`. If it persists while starting, check the lease,
then inspect the managed service journal on the approved host. A connection
refused error means the origin did not accept the connection. Check the
container exit status and its file permissions before changing network rules.
Use the [AWS diagnostics commands](../infra/README.md#read-only-diagnostics)
and follow the [engine rollback procedure](../infra/README.md#deploy-phm-independently)
if the host or launcher update caused the failure.
