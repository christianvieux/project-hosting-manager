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

The Company Website release can be recovered through the pinned SSM
document. Its rollback mode restores the original fixture. The release
archive, fixture, and recovery permissions are retained. Live rollback
and independent watchdog firing are pending.

See the [handoff](../tracking/handoff.md) for the latest observed state and
the gates for the next deployment.
[Public release checklist](public-release-checklist.md)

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

The migrated data lives under `workspace/state/portfolio/`. Docker retains
the existing MongoDB volumes. The `.phm/local` alias keeps the recorded
bind paths usable for the running containers. New starts bind workspace
paths. Local manual Docker starts stay up until stopped. The native
supervisor and legacy foreground Docker workflow use their configured
lifecycle limits.

Native fixture acceptance uses `native-fixture` at
`http://127.0.0.1:4315/app`. The four portfolio URLs stay on ports 4311
through 4314. Their native deployments would need installed locked runtime
dependencies, local entry points, and equivalent database and storage settings.

## Prepare a public release for review

Use a separately approved set of version 1 Docker contracts in a JSON array.
Run the Lambda bundle renderer with a disposable output directory and the
reviewed snapshot. This only produces a local artifact.

```sh
export PHM_HOME="${PHM_HOME:-$PWD/workspace}"
export PHM_BUNDLE_DIR="$(mktemp -d)"
node infra/prepare.mjs --lambda-only "$PHM_HOME/artifacts/releases/recipe-review.json"
```

The file contains a Recipe release candidate. The Company legacy path remains
available independently. Recipe and Company delivery renderers are now under
`$PHM_HOME/packaging/delivery/host/` and the Recipe IAM renderer is under
`$PHM_HOME/packaging/delivery/iam/`. Use the retained rollback archive and the existing
authorization gates for any future delivery. No host update is part of
rendering or review.

On an approved host, configure `PHM_HOME=/var/lib/phm`. Set
`PHM_ARTIFACT_BUCKET` to the approved existing private bucket and use
`phm s3-contract <sha256>` to validate a content-addressed object under
`contracts/`. Use `phm artifact <id>` to cache the reviewed archive from
`host/apps/<id>/<sha256>.tar.gz`. An offline file mirror can instead use
`PHM_ARTIFACT_DIR` with the same hierarchy. The cache in `artifacts/cache/` caps archives at
512 MiB and requires 1 GiB of free disk after download. Before eviction, set
`PHM_CACHE_PROTECTED` to the active and rollback digests, comma-separated.
Reserve `none` for an isolated empty environment with no protected files.
The currently deployed SSM document and its recovery paths stay intact.

The target remains approximately $3 per month under light usage. No new paid
resources are needed for this migration. Public rollout still requires
separate approval and the [operator checklist](public-release-checklist.md).
