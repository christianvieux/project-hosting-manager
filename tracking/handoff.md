# PHM handoff

The November 22, 2026 baseline is PHM commit
`52b3f3a6d84e5198270835b78124f8660674d95b`. GitHub `main` and the existing
portfolio feature branch both resolved to that commit. The Company Website
and its original fixture are retained.

## Portfolio review

| Product and exact source | Runtime and data | Deployment evidence and gate |
| --- | --- | --- |
| Company Website · `christianvieux/company-web-site-lab` at `0af787fefad659ef3c26ba78394571f0e009c363` | Node.js 24, existing 256 MiB container limit. Static assets and in-image data. No external database or app secrets. | **Verified live** in the prior session at [the lease application URL](https://phm-demo.christianvieuxdev.com/app). Home, history, staff, projects, contact, links, CSS, expected 404s, denied activation, and shutdown were verified. The local archive SHA-256 still matches `081319fff017b3f9aac854e26c283033534af63be67532c13c24194473574897`. |
| Recipe · `christianvieux/GA_Project_2_Recipe` at `fa550bc3aed0f21145d509f813d821d73e4d8d64` | Node.js 24 and MongoDB, one web process with sessions and records in the same database. Upstream npm manifest declares ISC. | **Verified local** through PHM forwarding. Public delivery requires issuer-side rotation of exposed values and approved, independently scoped MongoDB storage, session secret retrieval, network egress, and service selection. Verify HTTPS cookies and browser assets under the deployed API throttling before cutover. |
| Famous Quotes · `zackaryoconnor/Famous-Quotes` at `6d3a345851136283d1e832c6817f2398a1302174`, `Cwan7/famous-quotes-api` at `52b45dae01dafab75d2b4c08764d98a821be1fb6` | Pinned Vite/React, Express/Mongoose and local disposable MongoDB. | **Verified local** by Chromium and HTTP. Production settings, TLS MongoDB, secret replacement and installer approval are pending. |
| Chapterlist · `zackaryoconnor/Reading-Tracker-Front-End` at `89bb55aad499c520de2eae436f67b48703e6ab9b`, `ajungers-ga/unit-4-collaboration-project-BackEnd` at `4e52addf1b1a75e5e002e121f1ac292e834a2757` | Pinned React, Python 3.12, Django 5.2.19, Gunicorn and disposable SQLite. | **Verified local** in Chromium, including persistence after a SQLite restore. Public release requires approved durable storage, signing key, scoped cookies, rate limits, a data seed, and reviewed host installation. |
| File Sharing · `christianvieux/file-sharing-frontend` at `f766ad225ca4938fea1f83c2380f368695ab408d`, `christianvieux/file-sharing-api` at `2c57c521c3b755ae344c17f61503a386f53a1828` | .NET 10 API compatibility overlay. S3 and DynamoDB integration requires approval. | **Verified local** using the original frontend and disposable disk adapter. Public direct transfers still need approved identity, storage adapters, lifecycle controls, and confirmation of credential retirement. [Microsoft support policy](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core) |

The other pinned trees lacked standalone license files. Confirm permission to
publish collaborator-owned projects before a public release. The audit did
not use the historical environment values or the tracked Chapterlist database.
RAM and disk use for the unbuilt service groups need measurement before
scheduling them on the shared `t3.micro` and encrypted 12 GiB gp3 root disk.
No production database or storage approval was established for these apps.

## Recipe acceptance

The disposable MongoDB test covered home, CSS and JavaScript, signup, login,
logout, recipe create/read/edit/delete, owner denials, likes, comments,
cross-origin write denial, request limits, and expected 404s. Recipes and
sessions survived recreation of both containers with the same test volume.
The test processes and data were removed. Peak fixture memory, including
the test processes, was 97 MiB for Recipe and 422 MiB for MongoDB, with
160 MiB and 512 MiB limits respectively.

Two Docker exports under different umasks produced the same image and
88,221,880-byte archive. The image ID is
`sha256:ad8be7495aa73fb4c83f642bf7b56ca18e2e74d21d60efa8c7239d31fcb3cbb9`.
The local archive under `.phm/recipe-artifacts/` has SHA-256
`9c1d88c378350dbfb7b2d725ce86c7ab40d79852d538b22bbfb9f27a539a7f98`.
The production dependency lock returned zero npm audit findings.
Acceptance used HTTP on loopback through the forwarding code. Public HTTPS,
Parameter Store, and production MongoDB require a live exercise.

## Operations

- The launcher returned HTTP 200, status reported `offline`, and `/app`
  returned HTTP 503. EC2 independently reported `stopped`. This session
  used zero activations. The scoped AWS role could not read the DynamoDB
  lease row or CloudWatch reservation events, so the UTC-day usage and lease
  row phase remain unconfirmed.
- EventBridge Scheduler reported `ENABLED` at one minute. EC2 user data
  contains the enabled 65-minute poweroff timer. IMDS requires v2 tokens
  with hop limit one. The Company rollback function passed with mocked
  systemd and a disposable fixture. Live watchdog firing and live rollback
  are pending.
- Live IAM reads confirmed the host's runtime boundary attachment and the
  Company delivery policy limited to the instance, SSM control channel and
  Company artifact. The active profile could not read the boundary version,
  the operator role policies, or the SSM document content. The Company
  boundary v3 and retained v2 are recorded in the prior verified baseline.
- The full PHM Terraform plan against the initialized S3 backend proposed
  zero changes and no replacements or deletions. Refresh reported the
  existing Company inline host policy and the sweep role's existing proxy
  invocation grant. No Terraform apply, S3 upload, IAM change, DNS change,
  or application cutover occurred.

See [backlog](backlog.md) for issuer actions, approval gates, and local work.

## Recipe draft and deployment follow-up

Draft PR #1 contains the Recipe package, its local verification command,
and a single root README link. The exact staged snapshot passed the PHM
suite and disposable MongoDB acceptance including filtered pagination. The
branch is `feat/recipe-local-acceptance` at
`b950bf840059f142cc85532c3e1cccea4d3b717a`. Its Recipe archive has SHA-256
`ba3d9ca006d92faea59b244c76fff3232a64e9fa5257c3ce1d10246eb9b67d52`.
[Draft PR #1](https://github.com/christianvieux/project-hosting-manager/pull/1)

The local follow-up adds the launcher selector and an opt-in release catalog.
An authorized activation reserves one shared lease and pins a project and a
release digest. The private origin verifies that binding before sending a
request to the selected loopback service. The proxy confines session cookies
to the selected app and discards responses from the wrong release or a
stopping lease. An empty catalog preserves the legacy Company workflow.

The local archive verifier passed against the reviewed Recipe archive and
the follow-up archive. The follow-up archive has SHA-256
`b97776374404ab5c89f0caaf0a14d9d251941a9db333134243ca15c4f876fedd`.
The TLS acceptance used isolated disposable MongoDB, a database-scoped
user, and a generated CA. Recipe rejected an untrusted CA and passed
Secure-cookie login and logout, database writes, restart persistence, and
fixture cleanup through the managed origin. Neither archive is approved
for a live install. On November 22 at 9:06 p.m. ET, EC2 independently
reported `stopped`, PHM reported `offline`, and `/app` returned HTTP 503.

- The MongoDB owner must retire the exposed Recipe user and provision a
  fresh user scoped to an approved durable Recipe database. Provide the
  verified TLS endpoint and database name, permitted network source, and
  backup and restore policy. The host installer requires a single-host TLS
  URI and an approved fixed database IPv4 address and port.
- Use the approved secret registration channel for
  `/phm/apps/recipe-app/MONGODB_URI` and
  `/phm/apps/recipe-app/SESSION_SECRET`. Recipe expects a fresh 32-byte
  session secret encoded as 64 lowercase hexadecimal characters. Have the
  authorized PHM operator confirm the reader's exact parameter and KMS
  permissions and the host's approved MongoDB egress before any start.
- Keep the release catalog empty on the live stack until the Recipe
  install document, the artifact permissions, and Company restoration
  have been reviewed and separately approved. Confirm quota through an
  authorized read before an approved live HTTPS, stop, and recovery exercise.

## Host delivery and portfolio checkpoint

- Recipe's scoped SSM document renders from the reviewed archive and
  non-secret endpoint settings. It checks exact lease identity and archive,
  refuses plaintext or unapproved database settings, records restoration
  before stopping Company, and runs Recipe with Docker networking
  disabled. Its Unix relay connects to the approved IPv4 endpoint only.
  The installer caps Recipe at 192 MiB and 0.5 CPU, requires 1 GiB free
  in the Docker and download paths, and checks 256 MiB available memory
  before launch. The retained archive is 88,222,262 bytes. The local
  transport fixture measured 89 MiB peak for Recipe, including its test
  process, and verified authenticated TLS and restart. The fixture
  database ran locally. Recipe uses an external database in the reviewed
  host configuration.
- Local tests covered invalid or substituted SecureStrings, a stale
  activation, incorrect release digest, startup and readiness failure,
  interruption, restoration sequencing, and fixture shutdown. The
  dedicated Lambda build can include a reviewed catalog without changing
  the existing host archive. Policy and document rendering stayed local.
  The current Company archive, existing AWS bundle, fixture, and bootstrap
  remain available. Live Recipe install and live Company restoration are
  unverified. See [the delivery review instructions](../guides/operations.md#prepare-a-public-release-for-review).
- Live preflight confirmed the PHM host role has the Company delivery
  grants and the host's current IPv4 egress allows only TCP 80 and 443.
  The scoped profile could not describe the Recipe SSM document or
  parameters, read the managed-node agent version, or read the lease row.
  An authorized reader must confirm the existing agent supports
  `ENV_VAR` interpolation and confirm the UTC budget and active lease key.
- The full read-only Terraform baseline plan reported zero planned
  actions. It refreshed the earlier IAM host and sweep drift. Recipe
  permissions, publication, and any database egress change require a
  separately approved candidate plan and rollout.
- The final read-only check on November 22 at 9:49 p.m. ET reported EC2
  `stopped`, PHM `offline`, and HTTP 503 from `/app`. No activation was
  submitted, and UTC quota usage remained unavailable to the scoped reader.
- Famous Quotes image
  `sha256:a60a476a7254564625bcada17b7f65f94317d5eabda152af193ccf70fe3c969f`
  passed Chromium signup, invalid login, mobile navigation and stylesheet
  loading, owner/non-owner quote changes, restart persistence, and logout.
  The HTTP suite verified password-hash exclusion, fail-closed startup
  without a signing key, same-origin writes, and the 50-quote cap.
- File Sharing verified a pinned .NET 10 build without NuGet package sources
  and a network-disabled HTTP fixture. Legacy AWS startup and anonymous
  credentialed endpoints are absent from the build. The fixture checked
  invalid metadata, an 8 KiB metadata cap, a size above the PHM proxy cap,
  and fail-closed readiness. No file bytes were sent to S3.

The [public release checklist](../guides/public-release-checklist.md) records
the operator decisions, mandatory security actions, and optional improvements.

## November 23 verification

- The Recipe-only patch at `.phm/review/recipe-host-delivery-b950bf8.patch`
  applies to `b950bf840059f142cc85532c3e1cccea4d3b717a` and passed type
  checking, registry validation, and 114 PHM tests in a disposable snapshot.
  Its SHA-256 is
  `25eb6c81ce99e0bc891ddf35b4e1fa093be11b592f199808aace6f59b03d42cc`.
  The new installer regression covers a service transition and a retry
  with the wrong archive for the same activation. The rendered SSM document
  matched across two umasks. The isolated TLS rerun passed assets,
  owner checks, request limits, database writes, restart, and clean shutdown
  with Docker networking disabled.
- The latest successful full Terraform plan against the PHM backend proposed
  zero actions. Refresh reported existing drift at
  `aws_iam_role.function["sweep"]` and `aws_iam_role.host`.
  No cloud resource changes or EC2 starts were requested.
- `feat/recipe-host-delivery` remains at `b950bf8` with an empty Git index.
  Draft PR #1 remains separate. The review patch excludes the other
  applications, the portfolio documents, and the pre-existing root README
  edits.
- November 23 EC2 verification was blocked by the expired `phm-admin` SSO
  session. The last successful independent EC2 read reported `stopped`.
  An authorized operator can renew the session with
  `aws sso login --profile phm-admin`, then run
  `aws ec2 describe-instances --profile phm-admin --region us-east-1 --instance-ids i-03837b6290c9d7243 --query 'Reservations[0].Instances[0].State.Name' --output text`.

- Chapterlist image
  `sha256:98c8ee4a4044a1881230296af269709b0a75a3a2ae4eabb37b5ff3d5b00da31f`
  passed the Django production settings check and migration drift check.
  Chromium verified catalog and bookshelf navigation, validated writes and
  CSRF, account isolation, reading progress and favorites, and review create,
  edit, and delete. A verified SQLite backup restored the session, reading
  progress, and review after a fresh container started. The production
  backing volume, approved seed, backup owner and release authorization
  remain pending.
- The November 23 public HTTPS check returned `offline` for PHM status and
  HTTP 503 for `/app`. GitHub confirmed PR #1 remains open and draft at
  `b950bf8`. The retained Company archive, host archive, and existing Lambda
  bundle matched their earlier SHA-256 values.

## Local portfolio browser sessions

`node packaging/local.mjs start <app>` starts a pinned image and a
disposable data store without AWS access. `status` checks health and
`stop` stops the containers while retaining the disposable data. Recipe
binds to `127.0.0.1:4311`, Famous Quotes to `127.0.0.1:4312`, Chapterlist
to `127.0.0.1:4313`, and File Sharing to `127.0.0.1:4314`. Open `/app`
on the assigned port. Recipe and Famous Quotes use isolated local MongoDB
data stores. Chapterlist uses SQLite and seeds two sample books.

Famous Quotes now accepts a protected config selected by
`PHM_QUOTES_CONFIG` and supports HTTPS and authenticated TLS MongoDB.
Public host integration and a production database remain prerequisites.

See the [local portfolio guide](../guides/local-portfolio.md) for commands
and runtime settings, and the [public release checklist](../guides/public-release-checklist.md)
for production approvals. No AWS resources, production applications, or
GitHub pull requests changed during the local launch work.

Chromium rendered the three existing packaged apps using their new stable
loopback URLs. File Sharing used the pinned frontend and .NET API to
upload and download 1,100,000 matching bytes, display an unknown-code
error, and retain the upload across a stop and start. The local disk
adapter is explicitly loopback-only. The production direct-object
storage and identity adapters remain separate engineering work.

## Portable runtime migration

The five application packages, source pins, contracts, and app-specific
delivery files moved to `~/.local/share/phm/`. The Recipe review patch
and rollback archives remain in their existing locations. The previous
portfolio launcher is preserved externally. Its compatibility entry point
in the checkout now invokes the shared PHM CLI. Existing live bind mounts
keep their earlier local data paths.

The catalog recognized Recipe on 4311, Famous Quotes on 4312, Chapterlist
on 4313, and File Sharing on 4314 without changing their container IDs.
All four also started from their pinned images and shut down in disposable
sessions on ports 4326–4329.
A disposable Docker contract served the approved image on port 4320 and
was cleaned up. A trusted native HTTP fixture served on port 4315, emitted
a diagnostic log, and shut down via its private control socket.

A filesystem mirror verified archive length and SHA-256 before caching.
An offline AWS CLI fixture exercised the private S3 contract reader. A
disposable Lambda bundle included the reviewed external Recipe release
binding. Both offline SSM delivery renderers consumed the external contract
and the retained local archive. The engine suite passed 110 tests and the
separate Recipe installer suite passed seven. The AWS provider and bounded cache are available for an approved
host rollout. The deployed SSM document and its current cache and recovery
paths were preserved. Production remains unverified.

The local milestone is reviewed on `feat/recipe-host-delivery` in a separate
draft targeting `feat/recipe-local-acceptance`. PR #1 retains its original
scope. No infrastructure, deployments, or recurring resources changed. The
light usage cost target remains approximately $3 per month.

## Local workspace completion

The current catalog and app packages live under the ignored `workspace/`.
The former `~/.local/share/phm/` catalog was removed after its files,
approvals, and verification scripts were checked in the new layout.
The active bind source moved to `workspace/state/portfolio/` using a
same-filesystem rename. The `.phm/local` alias preserves the paths
recorded by the live containers. Docker retains the two MongoDB volumes.

All four original containers retained their IDs and returned HTTP 200
from their existing app URLs. A separate File Sharing instance used the
new workspace layout to upload and retrieve matching bytes across a clean
restart. It shut down and the test data was removed. The trusted native
fixture launched from a different shell directory without Docker on the
process path, emitted logs, and removed its control socket after cleanup.
The moved Recipe installer tests passed, and the Lambda and both SSM
delivery candidates rendered offline from the workspace.

The README and focused guides now describe local setup, contracts,
workspace storage, CLI use, recovery, and the AWS approval boundary.
Only the workspace README and ignore rules are eligible for ordinary
staging. No live AWS operation was performed. The existing Company
deployment, rollback files, activation limits, and cost target remain in
place. See the [public release checklist](../guides/public-release-checklist.md)
for the separate publication milestone.
