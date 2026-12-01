# Architecture

PHM validates and runs approved application contracts. PHM Console and the CLI
use the same catalog, runtime, and publisher. AWS operators use the token-gated
launcher. A public project hostname can launch its approved application.

| Responsibility | Implementation |
| --- | --- |
| Loopback operator UI, authentication, and progress | [PHM Console](../src/console/server.ts) |
| Production status and operator requests | [Production client](../src/production.ts) |
| Contract validation, registration, and exact-byte approval | [Catalog](../src/catalog.ts) |
| Local native execution and Docker | [Local runtime](../src/portable.ts) |
| Docker construction and HTTP health checks | [Shared Docker runtime](../src/contract-docker.ts) |
| Publication and immutable artifacts | [Publisher](../src/publication.ts) |
| Production containers and private origin | [Managed host](../infra/host/managed.ts) |
| Admission, cleanup, and compute fencing | [Shared host controller](../infra/runtime/shared-host.ts) |
| HTTPS launcher, sweep, and forwarding | [Control plane](../infra/runtime/handler.mjs) |

## Application and host lifecycles

API Gateway serves the launcher while EC2 is off. The Lambda control plane
stores a versioned `host` item in the existing DynamoDB table. In shared mode
this contains the host phase, capacity budget, and independent application
sessions. The controller reserves space only if the record is still current.
The first successful reservation claims the host startup so competing requests
cannot start it again. Repeat requests for the same revision reuse the
reservation. A session keeps the selected contract and archive digests,
cookie policy, resource metadata, and lifecycle limits for that activation.

The managed host polls the record and starts one worker per activation.
Readiness, failures, and successful request activity update only that session.
Application shutdown or restart retains its reservation through cleanup.
A restart reserves sufficient space for both revisions' individual needs
and activates the replacement after cleanup. Publication and rollback update
future selections. Unpublishing closes the public route for that app.

The one-minute sweep expires individual sessions and retries uncertain compute
operations. The last cleanup makes EC2 eligible for shutdown. Changing the
host record to stopping prevents new reservations during shutdown. A cleanup
that remains unresolved after two minutes can trigger a host stop once all
other sessions have ended. An independent guest timer checks the same rules
and requests poweroff after 65 minutes without a successful check or a
known live session. Each application has up to five minutes to start,
20 minutes of inactivity, and 60 minutes total. Contracts can request
shorter deadlines.
Successful app responses extend only that app's idle deadline. Launcher
polls and Console reads preserve the deadline.

## Routing and operator boundary

A project subdomain selects its application by hostname. A visible launcher
page sends a same-origin launch POST. The visitor proxy verifies that the
current public selection matches the running activation and forwards to a
single private listener on port 8081. The listener routes by release and
activation identity to the application's Unix socket. Public cookies use
host-only `__Host-` names. PHM bounds forwarded bodies to 1 MiB.
The visitor proxy limits browser caching of explicitly public raster
images to one hour. Responses with cookies, authorization-dependent
variation, or changing URLs use no-store.

The administrative hostname retains its shared `/app` URL and serves the
earliest live managed session. The compatibility origin on port 8080 retains
its exclusive workflow. Managed and compatibility sessions start separately.
The Console uses a loopback server with a host-only session cookie, origin
validation, and CSRF checks. AWS CLI profile credentials and the launcher
activation file stay with the local process.

## Resource limits and isolation

The shared controller reserves memory, CPU, and disk together. Each app
reserves its Docker memory limit, 24 MiB for its bridge, and another 72 MiB
when it uses outbound relays. CPU reservations are 0.55 vCPU per app and
0.125 vCPU per outbound relay, including the corresponding host-side work.
Docker caps the app at 0.5 vCPU and the relay container at 0.1 vCPU. The
default budget is 1,408 MiB on t3.small and 640 MiB on t3.micro. Both use
a budget of 1.9 vCPU and 3 GiB of working space. These limits leave room
for the operating system and Docker. Capacity counts starting, ready, and
stopping applications. Older catalog entries reserve the full managed
profile until republished.

The managed host verifies the exact contract against the release metadata.
It verifies an archive, image, and source pin on a cache miss. Owner-only
receipts map the verified content to an immutable Docker image ID. Image
preparation is serialized and eviction protects active images. The cache
retains up to three images and 2 GiB of Docker-reported image size. Each app
reserves 768 MiB toward image work and disk checks maintain a 2 GiB free
space floor. Persistent opt-ins reserve a separate preallocated 256 MiB
encrypted-volume filesystem. Existing data is copied on first shared-mode
start. See the [migration and rollback procedure](operations.md#enable-shared-production-sessions).

Applications use read-only container filesystems, app-specific names, private
Unix sockets, and independent loopback-only network namespaces. Each approved
outbound app gets its own relay for approved DNS records and public IPv4 and
TCP destinations. Ordinary settings come from the approved contract. Exact
SecureString references are mounted read-only from an activation-specific
tmpfs directory. Secret-bearing applications use startup and health
diagnostics with Docker output disabled.

The local workspace retains reviewed sources, settings, packaging, and
artifacts outside Git. Local native and Docker drivers continue to run from
reviewed workspace code. See [Development](development.md) for the visitor
preview and Docker checks.
