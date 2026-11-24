# Architecture

PHM runs approved applications and owns startup, readiness, diagnostics, and
shutdown. Local operators choose a JSON contract. Public traffic uses the
existing token-gated launcher and one DynamoDB lease for the shared EC2 host.

| Responsibility | Location |
| --- | --- |
| Shared JSON contract validation and release approval | [Catalog engine](../src/catalog.ts) |
| Native and Docker lifecycle | [Local runtime](../src/portable.ts) and [existing Docker runtime](../src/local-runtime.ts) |
| File and S3 provider, archive verification, bounded cache | [Artifact provider](../src/artifacts.ts) and [host archive verifier](../infra/host/verify-release.ts) |
| Source pins, packaging, app overlays, release definitions | Ignored `workspace/catalog/`, `workspace/packaging/`, and `workspace/artifacts/` |
| Lease, activation, isolation, and HTTP forwarding | [Lambda runtime](../infra/runtime) |

PHM resolves its default workspace from the checkout even if you invoke
the CLI from a different directory. Set an absolute `PHM_HOME` to use
another workspace. A managed Linux host can set `PHM_HOME=/var/lib/phm`
without a source checkout.

- The [workspace layout](../workspace/README.md) separates reviewed inputs
  from runtime state, logs, and owner-only secret files. Keeping app files
  outside the tracked engine lets the operator update an app without
  changing PHM.
- Version 1 contracts identify services, source or image pins, loopback
  startup and health settings, lifecycle, secret references, and optional
  release metadata. The filesystem provider loads local contracts. The
  S3 provider reads a content-addressed contract or artifact from the
  existing private bucket.
- PHM checks the approved contract and entry digest before running a local
  driver. Native mode runs a reviewed Node entry as the current user with
  argument arrays, a private stop socket, bounded logs, and a Node heap
  limit. It relies on the reviewed code to honor loopback binding. Docker
  runs pinned images and remains the production runtime.
- Simple Docker contracts can start directly. Reviewed drivers configure
  existing multi-service apps and disposable databases. Docker stores
  MongoDB in named volumes. The other local state lives under
  `workspace/state/portfolio/`. Production secrets come from SSM
  Parameter Store.

The AWS launcher pins a selected release to the existing atomic lease. API
Gateway and Lambda forward `/app` to the matching private origin. The
1 MiB proxy cap remains. File Sharing will send production file bytes directly
to approved object storage. The daily limit remains two starts per UTC day,
with a 20-minute idle timeout, a 60-minute maximum, a one-minute sweep, and an
independent host watchdog.

See [operations](operations.md) for the CLI and release workflow.
