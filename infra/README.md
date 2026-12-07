# AWS deployment and recovery

## Verification status

- **AWS operator smoke test** exercised the HTTPS launcher, token-gated
  activation, readiness, public `/app`, and Stop through `offline`.
  EC2 was independently confirmed stopped.
- **Local checks** cover the fixture's `/app/check` POST and cookie handling,
  conditional lease writes, launcher polling, artifact permissions, and
  disposable project onboarding. The Terraform mock checks watchdog
  wiring, among other stack invariants.
- **Standalone production** exercised registration through publication,
  managed HTTPS GET and POST with scoped cookies, and automatic idle and
  maximum-runtime stops.
- **Independent watchdog** powered off the guest using the installed timer
  and service with a shortened single-boot deadline. The persistent
  65-minute interval stays in place.
- **SecureString delivery** passed on EC2 with an exact parameter grant and
  a read-only file backed by memory. Missing or denied parameters prevented
  the app from starting and left the public route unavailable.
- **Public demos** passed browser launch, refresh recovery, and automatic
  navigation with a disposable release. A separate request through the
  temporary DNS CNAME verified the selected app over HTTPS at `/app`.
  A failed-readiness release produced a visitor error and operator
  diagnostics, then stopped at the startup deadline. Unknown projects,
  tokenless administrative actions and duplicate launches were exercised.

## Architecture

The regional HTTP API and ACM certificate keep the configured launcher
(for example, `https://demo.example.com/`) available while EC2 is stopped.
The launcher routes activation and shutdown to a controller Lambda. A VPC
Lambda proxies the selected host service under `/app`. It uses a private
subnet and a free DynamoDB gateway endpoint. The single Ubuntu 24.04
T3 instance has no internet ingress. The rollout configuration selects a
`t3.small` in Standard mode. Its auto-assigned public IPv4 is released
when stopped and supplies egress for bootstrap and optional Session Manager
access. EC2 and the proxy share an AZ. The host bootstrap and compatibility fixture
live in a private S3 bucket. The instance role reads their exact objects.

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

Shared mode stores independent application sessions and reservations in one
conditional DynamoDB item. Legacy deployments retain an exclusive lease.
API Gateway
throttles launches. Administrative activation and stop require a high-entropy
token and a same-origin POST. Public activation requires a same-origin
browser POST for a published project. The lease keeps start counts for diagnostics.
Boot gets five minutes, application inactivity gets 20 minutes from readiness,
and maximum runtime gets 60 minutes from activation. Successful app requests
can refresh idle at most once a minute. EventBridge Scheduler invokes the
sweep every minute. The managed host publishes initial readiness after the
authenticated private origin passes its health check. It writes conditionally
for the same activation and deadline. During an unready lease, the sweep
can still queue a recovery probe in the existing VPC proxy. Requests to
`/app` wait for recorded readiness. A scheduled probe cannot extend idle
time or reopen a stopped session. Sweeps reconcile unexpected EC2 stops
after readiness.
The legacy host watchdog requests poweroff after 65 minutes. With the
shared managed host installed, the watchdog checks shared shutdown
eligibility every minute and bounds prolonged state-read outages. EC2 CPU credits are in Standard mode. The three functions share
the AWS account's regional Lambda concurrency pool. API Gateway targets
8 requests/s with burst 10 on each app route for page, asset, and API requests. It targets
1 request/s with burst 2 for launcher/status,
and 0.1 requests/s with burst 1 for start, stop, and maintenance. The
launcher asks the operator to wait on API throttling. POST retries remain an operator decision.
These are best-effort limits. Public traffic can exhaust shared Lambda capacity and
delay the sweep. Each minute brings a fresh sweep. The independent systemd
watchdog can request local poweroff, which EC2 maps to stop. A host or cloud-init failure before the timer is enabled
can defeat that fallback. Check the active timer and stop behavior in the
first approved deployment. Logs expire after seven days. Authorized direct
starts are reconciled by the lease sweep.
The token authorizes activation and shutdown. During a ready session,
`/app` is public. Only route applications intended for public access.
Before routing an app with many assets, measure 429s, response latency and
sweep completion under representative load. Tune the app routes separately
from the activation limits.
[HTTP API throttling](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-throttling.html)
[T3 Standard credits](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/burstable-performance-instances-standard-mode-concepts.html)

## Enable public project domains

Use the regional HTTP API and the managed catalog. Set `project_domain` to
your base domain (for example, `projects.example.com`). Set
`project_status_origin` only if a specific HTTPS site needs browser access
to the anonymous project status API. The catalog and wildcard API mapping
route each application by hostname.

1. Use the deployed Terraform inputs with `enable_public_projects=true`
   and `map_public_projects=false`. Review the plan for the DNS-validated
   wildcard ACM certificate, Lambda updates, three API routes, route limits,
   and the proxy's catalog grant. The runtime boundary owner adds only
   `ReadPublicProjectCatalog` from the boundary template to the current
   policy and retains the previous default version. Save the previous Lambda
   bundle and deployment inputs for rollback.
2. At your DNS provider, create the CNAME from
   `terraform -chdir=infra output -json project_certificate_dns_records`.
   Keep this record for ACM renewal. Wait for the certificate to become
   `ISSUED`.
3. Set `map_public_projects=true`. Review the plan for certificate
   validation, the regional wildcard domain, and an API mapping to the
   existing stage. Apply it and read `project_gateway_dns_target` from the
   Terraform output. Use an authorized certificate or domain operator if
   the scoped deployer lacks ACM creation or API Gateway wildcard domain
   and tag permissions. Full plans also need `apigateway:GET` on the
   encoded wildcard domain and its mapping.
4. At your DNS provider, point a single `*.<project_domain>` CNAME to that
   target. Check for explicit project records that override the wildcard.
   Verify the answers for an unused label and the published application
   names at authoritative and recursive resolvers. Keep the separate ACM
   validation record for renewal.
5. Publish an approved release with visitor access. Verify HTTPS, launch and
   refresh, application identity at `/app`, and lease shutdown. Publishing and
   unpublishing control availability through the shared wildcard.

The existing private origin, leases, throttling, watchdog, and recovery paths
apply to both hostnames. The ACM certificate for the integrated AWS service
adds no certificate fee. Extra requests and any extra compute time count
toward normal usage charges. [ACM pricing](https://aws.amazon.com/certificate-manager/pricing/)

### Keep existing visitor URLs

Use the installation’s `workspace/public-projects.tfvars.json` to share
visitor hostnames between Terraform and the local Console. Include it after
the ordinary installation inputs with `-var-file=../workspace/public-projects.tfvars.json`
when running Terraform from `infra`. The configured project domain supplies
the suffix. An installation with a custom `PHM_HOME` keeps this file at its
workspace root.

```json
{
  "project_aliases": {
    "notes": {
      "project": "notes-app",
      "preferred": true,
      "paths": { "/": "/app/home", "/home": "/app/home" }
    }
  }
}
```

One alias per project can be preferred. The Console catalog, operator
launcher’s public link, and public status API advertise that entry URL.
Other aliases also redirect. Without a preferred label, public links use
the project ID.

Opening `notes.<project_domain>` redirects to `notes-app.<project_domain>`.
Reserve each alias label for that project. The canonical host owns startup,
session cookies, and application traffic. Both `/` and `/home` open
`/app/home` after readiness. Query parameters travel with the destination
through startup. Check that the application actually serves the configured
path. An alias without a path map opens `/app` from its root.

Links under `/app` on any visitor alias go to the same path and query on
the canonical host. For example, `notes.<project_domain>/app/notes/today`
opens that route directly when the app is ready. If the app is offline,
a browser document navigation goes through the launcher first. The
configured alias entry paths still select their own landing pages. The
existing `/app` and `/app/{proxy+}` gateway routes handle these links.

Rebuild the Lambda bundle and include the alias inputs alongside the current
installation inputs in the reviewed plan. Expect Lambda code and environment
updates and GET routes for the batch status API and any new entry paths.
Single-label aliases reuse the existing wildcard certificate, regional API
mapping and DNS target. Inspect explicit DNS records for each alias first.
If a record points elsewhere, save its value and TTL and coordinate its
cutover to the existing gateway target. Keep the previous DNS values, inputs
and bundle for rollback. Verify both canonical and alias hostnames before
switching consumers. An already published release needs no new image.

## Authentication and preflight

Use Terraform 1.10 or later, AWS CLI v2, and Linux x86-64 Node.js 24
to build and plan the stack.

Use an approved read-only identity for discovery. Check the intended
account's regional quotas and networking inventory before planning. Use
separately approved billing read access for actual recurring spend.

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
isolated S3 backend and a dedicated profile such as `phm-operator`.

Confirm the target account, service quotas, networking restrictions, and
existing DNS records. Terraform checks `account_id` and targets `us-east-1`.
Select an available Canonical Ubuntu 24.04 x86-64 AMI and pin its ID.
Terraform filters the pinned ID by Canonical owner `099720109477`, Noble
image name, architecture and available state. Verify the versioned AWS CLI ZIP
and its detached PGP signature with the published AWS key before recording SHA-256. The host
checks that exact digest before extraction or installation.
[AWS CLI installer verification](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)

The versioned Linux x86-64 ZIP for `2.38.5` passed detached-signature verification
against the published AWS CLI signing key. The verified SHA-256 is
`5def7d1b7e55d892f9a381bb2cb2081a685712464be0d36d5d706af0ac48d0d3`.
For an existing stack, supply its current hostnames explicitly. Fill in
`launcher_host`, and, when visitor access is enabled, `project_domain` and
the existing optional `project_status_origin`. Keep the values in ignored
installation inputs. Review a fresh plan for domain or API replacement
before considering an in-place update.

## Plan and deploy after approval

Follow the [plan review sequence](iam/README.md#plan-review-sequence) for the
certificate request, full preview, empty API bootstrap and final full plan.
Set `launcher_host` to the reviewed launcher hostname. Add the ACM
validation CNAME when approved. After gateway deployment, separately
approve the launcher CNAME pointing to the gateway DNS target.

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
the configured HTTPS launcher and enter the new token in the
launcher password field. Click **Start** once, wait for `ready`, then
re-enter the token and click **Stop**. Verify that status returns to
`offline` and EC2 reaches `stopped`. Retire the old credential after the
new one is verified. Promote a pending local token only after its digest
matches the deployed setting. Keep token material out of terminal output and logs.

### Local verification

Run the [engine checks](../guides/development.md) first. The mock Terraform
tests need local bundle files. Build them with Linux x86-64 Node.js 24,
then set their paths for the test run.

```sh
node infra/prepare.mjs
export TF_VAR_bootstrap_bundle_path="$PWD/workspace/artifacts/phm/host.tar.gz"
export TF_VAR_lambda_bundle_path="$PWD/workspace/artifacts/phm/lambda.zip"
terraform -chdir=infra init -backend=false
terraform -chdir=infra validate
terraform -chdir=infra test
```

The Lambda adapter uses the AWS SDK v3 included in the managed Node.js 24
runtime. Verify this adapter on the first deployment and after runtime updates.
[Node.js Lambda SDK](https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html)

## Read-only diagnostics

Use an authorized reader for CloudWatch Logs, EC2 console output, DynamoDB, and
CloudTrail. The Console and `npm run phm -- production-status` summarize
EC2, catalog, and lease reads. Set `PHM_LEASE_TABLE` and `PHM_INSTANCE_ID` to the current stack values and
`PHM_SINCE_MS` to the incident start in Unix milliseconds. Confirm the account
and region. The launcher's `/__phm/status` route can record first readiness. Use scoped
AWS reads for a strictly read-only investigation.

```sh
aws ec2 describe-instances --instance-ids "$PHM_INSTANCE_ID" \
  --query 'Reservations[0].Instances[0].[State.Name,StateTransitionReason]'
aws cloudtrail lookup-events --lookup-attributes "AttributeKey=ResourceName,AttributeValue=$PHM_INSTANCE_ID" \
  --query 'Events[?EventName==`StartInstances` || EventName==`StopInstances`].[EventTime,EventName]'
aws dynamodb get-item --table-name "$PHM_LEASE_TABLE" --consistent-read \
  --key '{"pk":{"S":"host"}}' --query 'Item.lease.S' --output text |
  python3 -c 'import json,sys; x=json.load(sys.stdin); print({k:x[k] for k in ("phase","day","starts","startedAt","lastActivity","releaseAfter") if k in x})'
for component in control proxy sweep; do
  aws logs filter-log-events --log-group-name "/aws/lambda/phm-prototype-$component" \
    --start-time "$PHM_SINCE_MS" --query 'events[].[timestamp,message]'
done
```

- `activation_reserved` records the lease before EC2 starts. An ambiguous EC2
  response keeps the reservation. Conditional writes fence concurrent
  operations. Counts are grouped by UTC day for diagnostics.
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

The lease row is a mutable snapshot. Use logs and CloudTrail for correlation.
Use the launcher for lifecycle changes so the lease and EC2 stay in sync.

## Select an application

Use the [managed publication workflow](../guides/operations.md#publish-a-managed-application)
to add a Docker release. The catalog can hold several approved releases,
and only one can claim the shared host at a time. The
[local onboarding guide](../guides/development.md#register-an-application)
covers both local runtimes.

## Existing recovery origin

The existing recovery origin listens on private port 8080. Keep its
bootstrap object and service in place when rolling out the managed origin.
The fallback path was checked over HTTPS. The separately pinned SSM
rollback command remains available through the scoped recovery permissions.
A live invocation of the legacy rollback command is deferred. Use the
[standalone engine rollback steps](#deploy-phm-independently) for PHM itself.

## Cost estimate

Us-east-1 on-demand USD, before taxes and without credits or free-tier
allowances. The estimate assumes one t3.small Standard host, a 730-hour
month, one 12-GiB gp3 disk,
0.5 GB of image/host artifacts, 43,800 sweep invocations, 1,000 baseline
launcher requests plus 100 requests per running hour, 1 KiB of logs per
invocation and 16 KiB of outbound traffic per app request. Lambda is budgeted
at 256 MiB and 0.25 seconds per invocation. The estimate includes S3 requests,
DynamoDB I/O, log retention, Scheduler, API requests and data transfer.

| Running hours | EC2 | Ephemeral IPv4 | EBS | Serverless, artifacts, logs and traffic | Total |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | $0.00 | $0.00 | $0.96 | $0.13 | **$1.09** |
| 20 | $0.42 | $0.10 | $0.96 | $0.14 | **$1.62** |
| 100 | $2.09 | $0.50 | $0.96 | $0.17 | **$3.72** |
| 730 | $15.26 | $3.65 | $0.96 | $0.45 | **$20.32** |

These scenarios include boot and shutdown in running hours. There is no fixed
daily activation quota or guaranteed monthly total. Public traffic, outbound
transfer, and retained release artifacts can increase spend independently.
The relay and persistent mount reuse the existing host and disk. Allow host
egress for the approved public TCP service ports. Application destination
enforcement happens in the PHM relay. Startup-stage writes and scheduled
readiness checks add request-based usage. Budget optional snapshots separately.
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

Unpublish individual releases to close their project URLs. For a stack
teardown, remove the deployment CNAMEs and stop the exact PHM instance
through the launcher or the approved deployment profile. If cloud
provisioning fails, stop it through EC2 while assessing. Review
`terraform -chdir=infra plan -destroy -var-file=prototype.tfvars -out=destroy.tfplan`.
Apply that saved destroy plan only after approval, using the original PHM remote state
and account. Retain the separate state bucket. Verify termination and removal of the root disk, S3 artifact,
table, Lambda ENIs, log groups, and schedule. Remove the dedicated validation
CNAME only when the certificate is no longer needed. Scope cleanup to this
stack and retain the deployment record.

## Deploy PHM independently

This in-place rollout uses the existing EC2 instance, private S3 bucket,
DynamoDB table, API, domain, sweep, and watchdog. The engine ZIP contains
an empty initial catalog. The existing port 8080 recovery listener and its
artifacts stay in place. Use an authorized cloud operator only after approval.

1. **Build and retain rollback inputs.** From the checkout root, run
   `npm ci`, `npm run typecheck`, `npm test`, and
   `npm run validate:projects`. Run `node infra/prepare.mjs` with trusted
   Linux x86-64 Node.js 24. The default output is
   `workspace/artifacts/phm/{host.tar.gz,lambda.zip}`. Obtain the byte-exact
   existing bootstrap archive from the current Terraform S3 object if
   it is absent locally. Keep its current Terraform source path, typically
   `.phm/aws/host.tar.gz`. Retain the existing Lambda ZIP and live boundary
   policy version. Record the exact instance, bucket, lease table, domain,
   and private IP from the approved stack.
2. **Render and review the candidate.** Set the variables shown below.
   Generate an SSM Command document for the digest-pinned host revision.
   Its only target should be the existing PHM instance. Render a separate
   catalog publisher policy for the chosen publisher identity.

   ```sh
   umask 077
   export AWS_REGION=us-east-1
   bundle="$PWD/workspace/artifacts/phm"
   digest=$(sha256sum "$bundle/host.tar.gz" | cut -d ' ' -f 1)
   checksum=$(openssl dgst -sha256 -binary "$bundle/host.tar.gz" | openssl base64 -A)
   table=phm-prototype-lease
   node infra/host/render-managed-install.mjs "$bucket" "$digest" "$table" "$public_host" "$private_ip" \
     > "$bundle/install-managed.json"
   node infra/iam/managed-publisher.mjs "$account" "$bucket" > "$bundle/publisher-policy.json"
   export TF_VAR_lambda_bundle_path="$bundle/lambda.zip"
   export TF_VAR_enable_managed_catalog=true
   export TF_VAR_managed_host_bundle_sha256="$digest"
   terraform -chdir=infra plan -out="$bundle/phm.tfplan"
   terraform -chdir=infra show "$bundle/phm.tfplan"
   ```

   Use the initialized S3 backend and the existing private stack inputs.
   Preserve the existing `bootstrap_bundle_path` setting if it was
   overridden. The default uses the original source path.
   The expected plan updates Lambda code and control settings, enables the
   narrowly scoped host read policy, and adds proxy-only ingress and egress
   on TCP 8081. Reject EC2 changes, replacements, deletions, DNS changes,
   or modifications to the original bootstrap and recovery artifacts.
3. **Apply the approved PHM rollout.** Add the three named managed
   statements from `infra/iam/runtime-boundary.json` to the actual live
   boundary with the account ID substituted. Preserve its existing
   compatibility recovery and SSM statements. Use an operator policy that
   permits the exact engine object's create-only upload and an installer
   policy scoped to the exact instance and custom Command document.

   ```sh
   aws s3api put-object --bucket "$bucket" --key "host/engine/$digest.tar.gz" \
     --body "$bundle/host.tar.gz" --checksum-sha256 "$checksum" \
     --if-none-match '*' --server-side-encryption AES256
   document="phm-install-managed-${digest:0:16}"
   aws ssm create-document --name "$document" --document-type Command \
     --document-format JSON --content "file://$bundle/install-managed.json"
   terraform -chdir=infra apply "$bundle/phm.tfplan"
   ```
4. **Install the host service.** With the catalog empty, confirm the
   launcher is reachable and rejects a tokenless start. Verify the
   instance is stopped and check the lease state
   through an authorized reader. Use one separately approved launcher
   activation of the existing recovery path to bring the instance online.
   Wait for the SSM agent and verify the pinned document version and hash.

   ```sh
   document_hash=$(aws ssm describe-document --name "$document" --document-version 1 \
     --query Document.Hash --output text)
   command_id=$(aws ssm send-command --instance-ids "$instance" \
     --document-name "$document" --document-version 1 \
     --document-hash "$document_hash" --document-hash-type Sha256 \
     --query 'Command.CommandId' --output text)
   aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance"
   ```

   Confirm the command succeeds, `phm-managed.service` starts, and the
   watchdog remains enabled. Verify the existing recovery site responds,
   then stop and independently confirm EC2 is stopped. If SSH or Session
   Manager is approved in place of Run Command, the same install uses
   `sudo bash infra/host/install-managed.sh "$bucket" "$digest" "$table" "$public_host" "$private_ip"`
   with the reviewed script present on the host.
5. **Exercise generic production startup after approval.** Publish a
   disposable application with the
   [managed workflow](../guides/operations.md#publish-a-managed-application).
   Verify token enforcement, readiness, `/app`, Stop, idle reconciliation,
   and EC2 shutdown. Unpublish the fixture.
   Schedule separate approved exercises for maximum runtime and independent
   watchdog poweroff. Record live evidence before marking the rollout verified.

For subsequent plans on the installed stack, use the existing private stack
inputs, including the deployed hostnames, and pass the ignored tfvars file
containing the release settings. Record the active Lambda ZIP, managed catalog setting,
and host digest. Supply the current activation hash through the existing
private input path.

For engine rollback, stop any active lease and restore the previous Lambda
ZIP and catalog setting through a reviewed plan. Disable
`phm-managed.service` through authorized host access. Port 8080 continues
to use the prior compatibility recovery path. Restore the previous IAM boundary
version only after removing managed grants. The host installer keeps prior
engine versions under `/opt/phm-managed/` and restores the prior service
configuration if a switch fails. To roll back one application, republish
its prior approved contract and archive from storage.
