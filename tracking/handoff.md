# PHM handoff

Standalone PHM is operational on the
[production launcher](https://phm-demo.christianvieuxdev.com/). An approved
Docker app can be published and selected without rebuilding or redeploying
PHM. See [operations](../guides/operations.md) for the workflow and the
[backlog](backlog.md) for remaining verification.

## Production evidence

| Check | Result |
| --- | --- |
| Generic onboarding | A disposable app was registered, reviewed, approved by digest, and published through S3 and DynamoDB. The launcher discovered it, and onboarding left the engine code hashes unchanged. |
| HTTPS and isolation | The fixture became ready and served GET and POST through `/app`. The proxy scoped cookies and stripped authorization. The managed origin bound to the private address on port 8081. The container used UID/GID 1000, a read-only filesystem, and disabled networking. |
| Startup diagnosis | The first fixture image copied its entry file as root-owned mode 0600. Running it as UID 1000 reproduced EACCES. Setting `COPY --chmod=0644` in the ignored fixture Dockerfile resolved the failure. The engine and network rules stayed in place. |
| Automatic shutdown | The production sweep recorded `maximum_runtime` and `idle_timeout` in separate disposable leases. EC2 stopped and the leases returned to idle. |
| Independent watchdog | The installed timer and poweroff service stopped the instance using a shortened, single-boot deadline under `/run`. EC2 reported `Client.InstanceInitiatedShutdown`, and the sweep reconciled the lease. The persistent interval remains 65 minutes. |
| Company recovery | The existing Company listener responded over HTTPS after installation. Its original bootstrap, artifacts, and recovery permissions were retained. |

The November 23 final check at 10:48 p.m. EST found EC2 stopped, the lease
idle, the launcher offline, and `/app` returning HTTP 503. The original
two-start UTC limit was active. The ledger retained all six starts for
that UTC day, including four authorized maintenance starts. Temporary IAM
grants and disposable catalog entries, S3 objects, host caches, and local
runnable artifacts were removed. The final Terraform plan reported zero
changes.

The verified AWS footprint uses the existing instance, bucket, lease table,
API, and DNS. The managed runtime keeps its private port and the original
recovery path. The target is about $3 per month under light use. Storage,
requests, and runtime affect the actual bill.

## Local evidence and retained materials

The unchanged engine passed 114 standard tests, the opt-in native and
Docker workflow, both Terraform mock tests, type checking, registry
validation, and whitespace checks. The local Docker test used a mock
provider for SecureString. It complements the production disposable run.

Keep the verified host archive and Lambda ZIP under
`workspace/artifacts/phm/` and the prior bootstrap and Lambda artifacts
for rollback. Use the [AWS runbook](../infra/README.md#deploy-phm-independently)
for the deployed Terraform inputs and rollback sequence. The repo's earlier
portfolio records remain in history. Portfolio packaging and credentials
belong in the local workspace.

## Remaining checks

A full 65-minute watchdog wait, live SecureString delivery, and invocation
of the separate legacy fixture rollback command remain untested. Schedule
those only when a future approved release or recovery exercise needs them.
The standalone milestone is complete for the verified production workflow.
Individual portfolio onboarding is separate and remains paused.
