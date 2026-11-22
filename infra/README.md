# AWS prototype

## Verification status

- **AWS operator smoke test** exercised the HTTPS launcher, token-gated
  activation, readiness, public `/app`, and Stop through `offline`.
  EC2 was independently confirmed stopped.
- **Local checks** cover the fixture's `/app/check` POST and cookie handling,
  conditional lease writes, launcher polling, artifact permissions, and
  disposable project onboarding. The Terraform mock checks watchdog
  wiring, among other stack invariants.
- **Live verification pending** for the independent 65-minute watchdog
  firing and for the extended `/app/check` smoke test. Keep the sweep and
  watchdog enabled. A sweep-driven stop does not exercise the watchdog.

## Architecture

The regional HTTP API and ACM certificate keep
`https://phm-demo.christianvieuxdev.com/` available while EC2 is stopped.
The launcher routes activation and shutdown to a controller Lambda. A VPC
Lambda proxies only the harmless fixture under `/app`. It uses a private
subnet and a free DynamoDB gateway endpoint. The single Ubuntu 24.04
`t3.micro` has no internet ingress. Its auto-assigned public IPv4 is released
when stopped and supplies egress for bootstrap and optional Session Manager
access. EC2 and the proxy share an AZ. The host artifact lives in a private S3
bucket and the instance role can read only its exact object.

API Gateway payload v2 carries POST bodies, ordinary Authorization headers and
cookies to the proxy. The proxy returns separate Set-Cookie values, limits
request and response bodies to 1 MiB, and returns a bounded 503 for an
unavailable origin. The browser waits for readiness before sending an app
request. There is no automatic replay of POSTs. The prototype supports
buffered HTTP with simple paths, including binary payloads. Streaming,
WebSockets, and applications that need generalized URL or redirect rewriting
are outside its scope.
[HTTP API Lambda proxy integration](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-lambda.html)

CloudFront VPC origins support EC2 but add an origin deployment and
distribution. CloudFront origin failover only covers GET, HEAD and OPTIONS.
The API Gateway path keeps the launcher independent and provides an explicit
failure response for every supported method. The design uses no NAT gateway,
load balancer, interface endpoint, Elastic IP, ECR repository or extra hosting
platform.
[VPC origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html)
[CloudFront failover](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/high_availability_origin_failover.html)

A conditional DynamoDB lease permits one launch at a time and two activations
per UTC day. Activation and stop require a high-entropy operator token and a
same-origin POST. The table keeps the quota through successive sessions.
Boot gets five minutes, application inactivity gets 20 minutes from readiness,
and maximum runtime gets 60 minutes from activation. Successful app requests
can refresh idle at most once a minute. EventBridge Scheduler invokes the
sweep every minute. During a live startup lease, the sweep queues a probe in
the existing VPC proxy. The proxy checks the lease version and deadline,
requires HTTP 200, and conditionally records first readiness. Browser status
can record it sooner. Requests to `/app` wait for that first successful
probe. A scheduled probe cannot extend idle time or reopen a stopped session.
Sweeps reconcile unexpected EC2 stops after readiness.
The host is configured to request a local poweroff after 65 minutes, even
if the controller is unavailable. EC2 CPU credits are in Standard mode. The three functions share
the account's ten regional Lambda executions. API Gateway targets 2 requests/s
with burst 4 on each app route, 1 request/s with burst 2 for launcher/status,
and 0.1 requests/s with burst 1 for start and stop. The launcher asks the
operator to wait on API throttling and identifies the UTC daily startup cap
separately. POST retries remain an operator decision. These are
best-effort limits. Public traffic can exhaust shared Lambda capacity and
delay the sweep. Each minute brings a fresh sweep. The 65-minute systemd
timer is enabled before provisioning and requests a local poweroff, which
EC2 maps to stop. A host or cloud-init failure before the timer is enabled
can defeat that fallback. Check the active timer and stop behavior in the
first approved deployment. Logs expire after seven days. Authorized direct
starts bypass the lease cap.
The token authorizes activation and shutdown. During a ready session,
`/app` is public. Only route applications intended for public access.
Before routing an app with many assets, measure 429s, response latency and
sweep completion under representative load. Tune the app routes separately
from the activation limits.
[HTTP API throttling](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-throttling.html)
[T3 Standard credits](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/burstable-performance-instances-standard-mode-concepts.html)

## Authentication and preflight

Use an approved read-only identity for discovery. The prior account inventory
used `trackfusionweb-admin` in `us-east-1` and confirmed a Lambda quota of ten.
Actual billing remains unverified. A read-only operator can inspect EC2 instance
counts/types/states, VPCs, NAT gateways, IPv4 addresses, load balancers, EBS
volumes and snapshots, and S3 buckets using the relevant EC2, ELBv2, and S3
list/describe actions. Use the Billing console with separately approved
billing read access for actual recurring spend.

```sh
# Set AWS_PROFILE to the approved read-only profile for this shell.
export AWS_REGION=us-east-1 AWS_PAGER=""
aws ec2 describe-instances --query 'Reservations[].Instances[].[InstanceType,State.Name]'
aws ec2 describe-volumes --query 'Volumes[].[VolumeType,Size,State]'
aws ec2 describe-vpcs --query 'length(Vpcs)'
aws ec2 describe-nat-gateways --query 'length(NatGateways[?State==`available`])'
aws ec2 describe-addresses --query 'length(Addresses)'
aws elbv2 describe-load-balancers --query 'length(LoadBalancers)'
aws ec2 describe-snapshots --owner-ids self --query 'length(Snapshots)'
aws s3api list-buckets --query 'length(Buckets)'
```

Use the [deployment access and planning guide](iam/README.md) to prepare the
PHM-Deployment permission set, runtime permissions boundary, versioned
isolated S3 backend and `phm-admin` profile.

Confirm the target account, service quotas, networking restrictions and IONOS
records. Terraform checks `account_id` and pins the region. The inventory
found Canonical Ubuntu 24.04 x86-64 `ami-0a951420c495183dc` available in
`us-east-1`, with an 8 GiB root snapshot. Recheck availability at plan time.
Terraform filters the pinned ID by Canonical owner `099720109477`, Noble
image name, architecture and available state. Use a trusted Node.js 24 Linux
x86-64 installation on WSL. Verify the versioned AWS CLI ZIP and its detached
PGP signature with the published AWS key before recording SHA-256. The host
checks that exact digest before extraction or installation.
[AWS CLI installer verification](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)

The versioned Linux x86-64 ZIP for `2.38.5` passed detached-signature verification
against the published AWS CLI signing key. The verified SHA-256 is
`5def7d1b7e55d892f9a381bb2cb2081a685712464be0d36d5d706af0ac48d0d3`.
The prototype hostname is already deployed. Preserve its DNS and the portfolio
wildcard during normal updates.

## Plan and deploy after approval

Follow the [plan review sequence](iam/README.md#plan-review-sequence) for the
certificate request, full preview, empty API bootstrap and final full plan.
The existing IONOS wildcard under `projects` stays in place. Add the ACM
validation CNAME when approved. After gateway deployment, add the separate
`phm-demo` CNAME to the gateway DNS target only with DNS approval.

New EC2 hosts request an auto-assigned public IPv4 address for bootstrap egress.
EC2 releases it on stop and assigns a new address on start. The provider reads
the missing association as `false`, which would otherwise plan a host
replacement. Terraform ignores changes to `associate_public_ip_address` on
the existing host, including genuine association drift or an intentional
configuration change to that flag. Verify the address directly in EC2 if a
running host loses egress. Other instance attributes remain managed.
[EC2 instance state changes](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-lifecycle.html)
[Terraform lifecycle rules](https://developer.hashicorp.com/terraform/language/meta-arguments/lifecycle#ignore_changes)

After deployment, open the launcher while EC2 is stopped. An unauthenticated
POST must return 403 and leave it stopped. After explicit approval for one
paid start, enter the token and start the host. Close or hide the launcher,
then look for a scheduled `readiness_recorded` event with `source: sweep`.
Reopen the launcher and verify `ready`. Load `/app` and test
`/app/check` with a POST body, a fixture-only Authorization header and a cookie
jar. Check for a 503 when the origin is offline and verify shutdown at the
idle and maximum deadlines. Check `systemctl list-timers phm-watchdog.timer`
through an approved host diagnostics path. Verify the watchdog separately
in an approved isolated exercise. Keep the sweep and watchdog enabled on
the live stack. Inspect the EC2 console and Lambda logs if setup fails.

### Rotate the activation token

Generate 32 random bytes and store their lowercase hex text in a private
credential store or an ignored mode-0600 file. The canonical local file is
`.phm/aws/activation-token`. Keep the current credential
until cutover. Hash the exact hex text as UTF-8 without a trailing newline
and pass only the digest through `TF_VAR_activation_hash`. Keep this
variable out of tfvars so a file cannot override the rotation. Keep the
saved plan private because it contains the digest.

Review a fresh full plan. Rotation should update only the control Lambda's
activation setting in place. After separate approval and deployment, wait
for its configuration update to succeed and verify EC2 is stopped. Open
`https://phm-demo.christianvieuxdev.com/` and enter the new token in the
launcher password field. Click **Start** once, wait for `ready`, then
re-enter the token and click **Stop**. Verify that status returns to
`offline` and EC2 reaches `stopped`. Retire the old credential after the
new one is verified. Promote a pending local token only after its digest
matches the deployed setting. Keep token material out of terminal output and logs.

### Local verification

Local checks use `npm test`, `npm run typecheck`,
`npm run validate:projects`, `(umask 077; node infra/prepare.mjs)` and
`terraform -chdir=infra fmt -check -recursive` followed by
`terraform -chdir=infra init -backend=false` and
`terraform -chdir=infra validate`. Run `terraform -chdir=infra test` with
Terraform 1.11 or later to check concurrency, routes and the explicit hostname
using a mock provider.
The Lambda adapter uses the AWS SDK v3 included in the managed Node.js 24
runtime. Verify this adapter on the first deployment and after runtime updates.
[Node.js Lambda SDK](https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html)

## Read-only diagnostics

Use an authorized reader for CloudWatch Logs, EC2 console output, DynamoDB, and
CloudTrail. Set `PHM_INSTANCE_ID` to the current stack output and
`PHM_SINCE_MS` to the incident start in Unix milliseconds. Confirm the account
and region. Public status is outside a strictly read-only investigation
because it can record first readiness.

```sh
aws ec2 describe-instances --instance-ids "$PHM_INSTANCE_ID" \
  --query 'Reservations[0].Instances[0].[State.Name,StateTransitionReason]'
aws cloudtrail lookup-events --lookup-attributes "AttributeKey=ResourceName,AttributeValue=$PHM_INSTANCE_ID" \
  --query 'Events[?EventName==`StartInstances` || EventName==`StopInstances`].[EventTime,EventName]'
aws dynamodb get-item --table-name phm-prototype-lease --consistent-read \
  --key '{"pk":{"S":"host"}}' --query 'Item.lease.S' --output text |
  python3 -c 'import json,sys; x=json.load(sys.stdin); print({k:x[k] for k in ("phase","day","starts","startedAt","lastActivity","releaseAfter") if k in x})'
for component in control proxy sweep; do
  aws logs filter-log-events --log-group-name "/aws/lambda/phm-prototype-$component" \
    --start-time "$PHM_SINCE_MS" --query 'events[].[timestamp,message]'
done
```

- `activation_reserved` records the daily slot before EC2 starts. An ambiguous
  EC2 response keeps that reservation. Conditional writes fence concurrent
  operations. The next accepted activation in a new UTC day resets the quota.
- `readiness_failed` separates a timeout, connection error, or unexpected
  HTTP status. Check the EC2 console and fixture logs through an
  approved access path. Systemd's Started message shows process launch.
  `readiness_recorded` shows an HTTP 200 and a committed lease write.
  `readiness_write_skipped` means the lease changed or expired first. The
  public launcher reports broad states because the proxy cannot describe EC2.
- `lease_stopping` records the reason. `lease_idle` confirms the fence was
  released after EC2 reported stopped. Check CloudTrail `StopInstances` for
  the caller. A console timer enable message alone cannot verify the watchdog.
- `sweep_failed` with an authorization error during startup warrants checking
  the sweep role and the account-owner boundary. A later sweep can retry
  while the startup window is open.

The lease row is a mutable snapshot. Manual edits can change accounting and
bypass the daily cap. Use logs and CloudTrail for correlation and avoid
editing the item as a troubleshooting shortcut.

## Private application smoke and future projects

`company-website` remains blocked from public deployment. For an approved
private smoke test, locally build its pinned image with
`npm run phm -- build company-website`, prepare with `node infra/prepare.mjs
--include-company`, and set `enable_private_smoke = true` in the reviewed
plan after separately approving its boundary and role attachment. With the
instance awake, use a scoped SSM session to run
`sudo /opt/phm/node /opt/phm/src/cli.ts run company-website`. From a second
session, forward port 3000 using `AWS-StartPortForwardingSession` and test on
localhost. The public Lambda forwards only to the fixture on port 8080.
The operator needs scoped SSM session permissions and the Session Manager
plugin. The reviewed AMI must have a working agent.
[SSM port forwarding](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-sessions-start.html)

Follow the [local onboarding workflow](../README.md#onboard-a-local-project)
for additional local projects. The
[private configuration workflow](../README.md#onboard-an-application-with-private-configuration)
is a separate local-only path. Its Parameter Store policies are rendered for
operator profiles and have not been deployed. The AWS prototype has one fixture and one
shared instance lease. A future multi-project stack needs an explicit
hostname-to-project mapping, per-project leases and quotas, isolated origins,
and a deployment check that honors each registry entry's public status.
Multi-service orchestration and durable application volumes need separate
design.

## Portfolio deployment status

The public [PHM launcher](https://phm-demo.christianvieuxdev.com/) still
activates the fixture. The portfolio deployment review left the EC2 host
stopped and made no AWS changes.

| Application | Status | Deployment requirements |
| --- | --- | --- |
| Company website | Local-only, public deployment blocked | Pinned to `0af787fefad659ef3c26ba78394571f0e009c363` in [company-web-site-lab](https://github.com/christianvieux/company-web-site-lab). Uses `PORT` and `NODE_ENV`, with no database, secrets, or persistent volumes. |
| Recipe app | Blocked | Upstream reads `MONGODB_URI`, `DATABASE`, `PASSWORD`, `SESSION_SECRET`, and `PORT`. It needs verified replacement credentials, a scoped secret reader, and approved database egress. |
| Famous Quotes | Blocked | The frontend reads `VITE_API_URL`. The API reads `MONGODB_URI`, `SESSION_SECRET`, `ALLOWED_ORIGINS`, and `PORT`. The pair needs replacement credentials, a production build, and compatible public routes. |
| Chapterlist and File Sharing | Deployment not attempted | Legacy settings list Python and .NET runtimes. File Sharing also needs separately reviewed access to storage and a database. |

The company build uses a reviewed npm lockfile under
`packaging/company-website/`. It resolves the seven npm findings in the
upstream lockfile and leaves the pinned repository and original
`package.json` intact. PHM exports the approved files into its temporary
build context, then applies the reviewed lockfile before running
`npm ci --omit=dev --ignore-scripts`. Run `npm run phm -- build company-website`,
`npm run phm -- run company-website`, and `npm run phm -- status company-website`
for a local smoke test. Stop with Ctrl-C or `npm run phm -- stop company-website`.
The local Docker smoke test verified readiness, staff and project list
and detail pages, the navigation stylesheet, 404 responses for unknown
records, UID 1000, and container removal. The reviewed lockfile returned
zero findings from `npm audit --omit=dev`.

The live host reads one exact bundle from S3, and its bootstrap imports the
bundle once. A changed bundle key changes EC2 user data, and the Terraform
configuration replaces the instance on a user-data change. The current
deployment also has the optional private SSM smoke attachment disabled.
A public deployment requires an approved in-place artifact delivery path
under the existing IAM boundary and a verified routing strategy for the
company site's navigation and CSS, which use root-relative URLs. The
prototype currently forwards only the fixture's `/app` paths.

The review added no AWS resources or recurring AWS charges. Rotate the
exposed legacy database and session credentials, invalidate affected
sessions, and revoke the historical File Sharing AWS keys at their issuer.

## Cost estimate

Us-east-1 on-demand USD, before taxes and without credits or free-tier
allowances. The estimate assumes a 730-hour month, one 12-GiB gp3 disk,
0.5 GB of image/host artifacts, 43,800 sweep invocations, 1,000 baseline
launcher requests plus 100 requests per running hour, 1 KiB of logs per
invocation and 16 KiB of outbound traffic per app request. Lambda is budgeted
at 256 MiB and 0.25 seconds per invocation. The estimate includes S3 requests,
DynamoDB I/O, log retention, Scheduler, API requests and data transfer.

| Running hours | EC2 | Ephemeral IPv4 | EBS | Serverless, artifacts, logs and traffic | Total |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | $0.00 | $0.00 | $0.96 | $0.13 | **$1.09** |
| 20 | $0.21 | $0.10 | $0.96 | $0.14 | **$1.41** |
| 100 | $1.04 | $0.50 | $0.96 | $0.17 | **$2.67** |
| 730 | $7.59 | $3.65 | $0.96 | $0.45 | **$12.65** |

The 100- and 730-hour rows illustrate demand or guardrail bypass. The
two-start limit normally allows up to about 62 scheduled runtime hours in a
31-day month, plus boot/shutdown and reconciliation overhead. Public request
volume and traffic can increase spend independently. Sharing concurrency adds
no fixed charge. Scheduled readiness normally adds up to five proxy
invocations per activation, with lease reads and a conditional write.
TrackFusionWeb, optional
snapshots and unusual egress are excluded. There is no hard dollar cap.
[EC2](https://aws.amazon.com/ec2/instance-types/t3/)
[IPv4](https://aws.amazon.com/vpc/pricing/)
[EBS](https://aws.amazon.com/ebs/pricing/)
[S3](https://aws.amazon.com/s3/pricing/)
[HTTP API](https://aws.amazon.com/api-gateway/pricing/)
[Lambda](https://aws.amazon.com/lambda/pricing/)
[DynamoDB](https://aws.amazon.com/dynamodb/pricing/on-demand/)
[Scheduler](https://aws.amazon.com/eventbridge/pricing/)
[CloudWatch](https://aws.amazon.com/cloudwatch/pricing/)
[ACM](https://aws.amazon.com/certificate-manager/pricing/)

## Rollback

Use a fresh full plan for routine updates or rollbacks. Saved deployment and
recovery plans describe historical state and may contain sensitive values.
Keep them private and avoid applying them after the deployment they describe.

Disable access by removing the PHM application CNAME and stop the exact PHM
instance through the launcher or the approved deployment profile. If cloud
provisioning fails, stop it through EC2 while assessing. Review
`terraform -chdir=infra plan -destroy -var-file=prototype.tfvars -out=destroy.tfplan`.
Apply that saved destroy plan only after approval, using the original PHM remote state
and account. Retain the separate state bucket. Verify termination and removal of the root disk, S3 artifact,
table, Lambda ENIs, log groups, and schedule. Remove the dedicated validation
CNAME only when the certificate is no longer needed. Scope cleanup to this
stack and retain the deployment record.
