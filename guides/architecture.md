# Architecture

PHM validates and runs approved application contracts. Local operators choose
a version 1 contract in the workspace. PHM Console and the CLI call the same
catalog, runtime, and publisher. AWS operators use the token-gated launcher
and shared EC2 lease.

| Responsibility | Implementation |
| --- | --- |
| Loopback operator UI, authentication, and progress | [PHM Console](../src/console/server.ts) |
| Production status and operator launcher requests | [Production client](../src/production.ts) |
| Contract validation, registration, and exact-byte approval | [Catalog](../src/catalog.ts) |
| Local native execution and local Docker | [Local runtime](../src/portable.ts) |
| Docker construction and HTTP health checks | [Shared runtime](../src/contract-docker.ts) |
| Production publication and immutable artifacts | [Publisher](../src/publication.ts) and [artifact provider](../src/artifacts.ts) |
| Production Docker and private origin | [Managed host](../infra/host/managed.ts) |
| Lease, readiness, and public HTTP forwarding | [Control plane](../infra/runtime/handler.mjs) |

## From Start to an HTTP response

The web launcher stays available while the server is off. API Gateway is
the HTTPS front door. It calls small AWS-hosted functions, called Lambdas,
which read the catalog and manage the session. When an operator starts an
app, the controller writes a lease to DynamoDB. A lease is the record of
who holds the shared host, which release it can serve, and when the session
must end. The lease prevents two apps from claiming the same host at once.

EC2 is the virtual machine that runs Docker. It prepares the approved Docker image from S3 or its verified local cache and
starts the app. A private listener on
the host accepts requests for the pinned release. The proxy Lambda checks
the lease and forwards browser traffic to that listener. The one-minute
sweep checks for expired sessions and asks EC2 to stop when a session ends.

## Local operator boundary

The browser uses a small loopback HTTP server with a host-only session
cookie, request origin checks, and CSRF checks. The console writes approved
metadata and operation results in the ignored workspace and calls the
existing PHM modules. The configured AWS CLI profile and the launcher
activation file stay with the local process. The Console is excluded from
the production host bundle.

## Contracts and storage

The local catalog lives under `workspace/catalog/`. Reviewed app source,
packaging, overlays, artifacts, and credentials live under the ignored
workspace or the configured production provider. Set an absolute `PHM_HOME`
to use a different workspace. Local native entries run as the current user
with a digest check, argument array, private stop socket, and bounded logs.
Docker uses immutable image identities. Existing multi-service or custom
local drivers continue to run from reviewed workspace code.

For production, the publisher uploads the exact approved contract and
verified Docker archive to content-addressed keys in the existing private
S3 bucket. It then conditionally updates a separate `catalog` row in the
existing DynamoDB table. Activation takes a snapshot of the selected
contract digest, archive digest, cookie allowance, and lifecycle limits
in the existing `host` lease row. Publication, unpublication, and rollback
change future selections. Active sessions keep the original snapshot.

The catalog carries a separate public opt-in for each release. A project
subdomain selects one published app by hostname. A visible launcher page
sends a same-origin launch POST through the same atomic lease as the
administrative launcher. Passive reads report recorded readiness and
lifecycle state. The visitor proxy also requires the hostname's current public release
to match the active lease. Public cookies use host-only `__Host-` names,
so each project has its own browser origin and cookie scope.

## Production execution

The managed systemd service reads the lease and verifies the exact contract.
On a cache miss it verifies the archive, image, and source pin before loading.
On a hit, an owner-only record binds the exact contract and archive digests
to the immutable image ID in Docker. The cache lives on the existing encrypted
root volume alongside Docker. It retains up to three images and 2 GiB of
aggregate Docker-reported image size, with a free-space reserve. Eviction
removes only matching cache tags and receipts. Older releases can still be
verified and loaded from S3. Application data and tmpfs secrets are separate. The shared Docker runtime
uses a read-only filesystem, UID/GID 1000, resource limits, and a loopback-only
Docker network namespace. A PHM bridge connects the app to a private Unix
socket. Approved outbound releases share a dedicated loopback namespace
with a PHM relay. The relay serves only approved DNS records and forwards
accepted sockets to a host process that can connect to approved public IPv4
addresses and TCP ports. Address refresh happens independently of startup
and visitor activity. A production storage opt-in mounts one app-specific
directory on the existing encrypted volume.

App settings come from the approved contract. Declared SecureStrings are
mounted read-only from a host tmpfs. The host role receives exact-parameter
access. The host records startup stages on its activation lease and reports
phase timings in the systemd journal. Once the authenticated private origin
passes readiness, the host conditionally records it for the same activation.
The scheduled sweep still reconciles readiness and lease expiration.

The proxy sends managed requests to the new private origin on port 8081, with
a release and activation identity. The compatibility bootstrap and its recovery listener on port 8080 remain available. A stopped,
expired, mismatched, or unhealthy managed session fails closed. The
administrative hostname retains its existing shared `/app` route.
The HTTP proxy bounds request and response bodies to 1 MiB and restricts
managed cookies to approved names and scope.

API Gateway throttling, the single-host lease, boot and stop fences, 20-minute
idle and 60-minute runtime ceilings, and the one-minute sweep apply. Contracts
can request shorter limits. A separate systemd timer requests guest poweroff
at 65 minutes from boot. EC2 maps guest poweroff to a stop, and the sweep
then reconciles the lease. Only successful application responses refresh the idle deadline. Visitor and
Console status reads preserve it. See the
[operations guide](operations.md#publish-a-managed-application) for onboarding
a Linux x86-64 HTTP container and the [cost scenarios](../infra/README.md#cost-estimate)
for the shared host.
