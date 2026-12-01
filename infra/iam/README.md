# PHM deployment access and planning

## Account-owner bootstrap

After approval, an account owner uses the existing organization instance of
IAM Identity Center to create a **custom** permission set named `PHM-Deployment`
with a one-hour session and the rendered inline policy below. Attach it to a
dedicated deployer group in the approved account only. Under **AWS accounts**,
select that account, choose **Assign users or groups**, select the group and
permission set, then wait for provisioning to succeed. The deployment identity
needs no Identity Center administration privileges or access keys.
[Create a permission set](https://docs.aws.amazon.com/singlesignon/latest/userguide/howtocreatepermissionset.html)
[Assign account access](https://docs.aws.amazon.com/singlesignon/latest/userguide/assignusers.html)

Before assignment, the owner separately provisions these resources outside
the workload Terraform state.

1. In `us-east-1`, create the exact bucket
   `phm-prototype-state-ACCOUNT_ID-us-east-1`. Enable versioning, SSE-S3,
   bucket-owner-enforced ownership, Block Public Access, and a policy denying
   non-TLS access. Use the default workspace and a single state key. Retain
   this bucket through workload rollback. The deployer can list the state
   prefix, read/write the state object, and create/remove only its lock.
2. In IAM, create a customer-managed policy named `phm-runtime-boundary` at
   path `/phm/` from the rendered boundary document. Leave it under the
   account owner's control. Terraform attaches it to all five PHM execution
   roles. The deployer can edit their inline policies within the boundary and
   pass only the named roles to EC2, Lambda or Scheduler as appropriate.
   Leave `enable_private_smoke = false` for the first deployment. Optional
   SSM needs a separate review of host boundary and attachment permissions.
3. For the permission set, paste the rendered deployment policy as its
   inline policy. It grants Terraform reads and lifecycle operations for the
   regional stack, tag-scoped EC2 writes, named IAM/runtime resources and
   distinct artifact and state buckets. EC2 and CloudWatch metadata reads,
   tagged collection creates and service-created Lambda ENIs have wider
   authorization requirements. The named API Gateway service-linked role may
   be created on first use. Review the rendered policy in IAM policy validation
   before assignment. The templates were reviewed against the provider source,
   and effective permissions still require live verification. Do not widen
   permissions on a failed call until the denied action and resource are known.
[S3 state and locking permissions](https://developer.hashicorp.com/terraform/language/backend/s3)
[API Gateway service-linked role](https://docs.aws.amazon.com/apigateway/latest/developerguide/using-service-linked-roles.html)

### Existing recovery access

Retain the existing recovery document, scoped Run Command grant, and
host access to the original bootstrap object during an in-place upgrade.
Scope the managed installer separately to the exact host and reviewed
SSM document. The [standalone rollout](../README.md#deploy-phm-independently)
describes the review and rollback sequence.

From the repository root, render with the approved account and reviewed AMI.
The file under `infra/iam/` is a template. Paste only the generated
`infra/deployment-permission-set.rendered.json` into IAM Identity Center.
The renderer checks for unresolved tokens, invalid EC2 account fields, and
policy size before replacing the generated file. The image ARN has an empty
account field. Account-owned EC2 resources retain the approved account ID.
The inline policy stays the same through bootstrap. A temporary customer-managed
policy adds tag-on-create authorization. Replace it with the exact API-ID
policy as soon as the empty API exists.
[EC2 resource ARN formats](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ec2.html)

```sh
umask 077
export PHM_ACCOUNT_ID='<approved 12-digit account ID>'
export PHM_AMI_ID='<reviewed Canonical AMI ID>'
export PHM_LAUNCHER_HOST='demo.example.com'
python3 infra/iam/render.py --account-id "$PHM_ACCOUNT_ID" --ami-id "$PHM_AMI_ID" \
  --launcher-host "$PHM_LAUNCHER_HOST"
python3 infra/iam/render.py --account-id "$PHM_ACCOUNT_ID" --ami-id "$PHM_AMI_ID" --runtime-boundary
sed "s/ACCOUNT_ID/$PHM_ACCOUNT_ID/g" infra/phm.s3.tfbackend.example > infra/phm.s3.tfbackend
```

Use `infra/runtime-boundary.rendered.json` to create the separate runtime
permissions boundary.

## Upgrade an existing runtime boundary

For an existing stack upgrading to scheduled readiness, render the runtime
boundary again and have its owner approve a new default policy version before
deploying the reviewed Terraform plan. The only new boundary grant allows the
sweep role to invoke the exact PHM proxy. Terraform manages the matching role
policy and proxy async settings. Keep the prior boundary version for rollback.

```sh
python3 infra/iam/render.py --account-id "$PHM_ACCOUNT_ID" --ami-id "$PHM_AMI_ID" --runtime-boundary
# An authorized IAM owner runs this only after separate approval.
aws --profile "$PHM_IAM_ADMIN_PROFILE" iam create-policy-version \
  --policy-arn "arn:aws:iam::$PHM_ACCOUNT_ID:policy/phm/phm-runtime-boundary" \
  --policy-document file://infra/runtime-boundary.rendered.json --set-as-default
```

For rollback, first restore the prior Lambda code and role policy through a
reviewed plan, then restore the previous boundary default. The deployment
permission set itself stays unchanged.

## Configure the dedicated SSO profile

```sh
aws configure sso --profile phm-operator
aws sso login --profile phm-operator
test "$(aws sts get-caller-identity --profile phm-operator --region us-east-1 --query Account --output text)" = "$PHM_ACCOUNT_ID"
```

In `configure sso`, use the organization’s access portal start URL and
Identity Center region, select the approved account and `PHM-Deployment`,
and set the CLI default region to `us-east-1`. Use the standard
`sso:account:access` registration scope. Confirm the role is the intended
`AWSReservedSSO_PHM-Deployment_…` role. Use a separate profile for deployment.
[SSO credential setup](https://docs.aws.amazon.com/singlesignon/latest/userguide/howtogetcredentials.html)

## Plan review sequence

1. Check the bucket name, account, default workspace and exact state key.
   Use the new PHM backend with `-reconfigure`. Keep any existing Terraform
   backends and states separate and perform no migration or imports from them.
   Ensure no unrelated Terraform or AWS environment overrides are selected.
2. In ignored `infra/prototype.tfvars`, set `account_id` to the approved account,
   `launcher_host` to the same value as `PHM_LAUNCHER_HOST`,
   `host_ami_id` to the approved AMI, `runtime_boundary_arn` to
   `arn:aws:iam::ACCOUNT_ID:policy/phm/phm-runtime-boundary`, and the AWS CLI
   version and SHA-256 from the [runbook](../README.md). Leave the private SSM
   option off. Generate a random 32-byte activation token in a secure store.
   Export only the lowercase SHA-256 of its 64-character hex representation
   without the final newline as `TF_VAR_activation_hash`. Never put the token
   in Terraform. The hash can appear in state or saved plans despite sensitive
   output masking. Keep both private.

```sh
node infra/prepare.mjs
export TF_VAR_bootstrap_bundle_path="$PWD/workspace/artifacts/phm/host.tar.gz"
export TF_VAR_lambda_bundle_path="$PWD/workspace/artifacts/phm/lambda.zip"
terraform -chdir=infra init -reconfigure -backend-config=phm.s3.tfbackend
test "$(terraform -chdir=infra workspace show)" = default
terraform -chdir=infra plan -var-file=prototype.tfvars \
  -target=aws_acm_certificate.phm -out=cert.tfplan
terraform -chdir=infra show -no-color cert.tfplan
```

The certificate target is appropriate only to break the external DNS
validation dependency. Review that it requests only the exact certificate for
the approved `launcher_host`. After separately approved certificate
creation, add only the ACM validation CNAME reported by Terraform and wait for
`ISSUED`. Preserve existing project-domain records. The demo CNAME is
a separate record, added only after gateway deployment and DNS approval.

3. Generate and review a full non-targeted preview after issuance and before
   approving the empty API bootstrap. Verify all managed changes are PHM-owned
   and there are no imports, existing-resource changes, deletes or replacements.
   If approved, separately plan just the empty API. It has its default execute
   endpoint disabled and no routes, integrations, or DNS. Its API ID is needed
   for exact authorization of HTTP API children, which lack V1 tag inheritance.
   Follow the [temporary API tagging grant](#temporary-api-tagging-grant)
   before planning an approved bootstrap or retry.

```sh
terraform -chdir=infra plan -var-file=prototype.tfvars -out=preview.tfplan
terraform -chdir=infra show -no-color preview.tfplan
```

4. Once the API exists in AWS and PHM state, render the separate API policy
   using the actual API ID. If the apply failed after creation, verify the ID
   against the state resource and live API. The root output may be missing.

   ```sh
   PHM_API_ID="$(terraform -chdir=infra output -raw api_id)"
   python3 infra/iam/render.py --account-id "$PHM_ACCOUNT_ID" --ami-id "$PHM_AMI_ID" \
     --launcher-host "$PHM_LAUNCHER_HOST" --api-id "$PHM_API_ID"
   ```

   The command writes `infra/api-deployment-policy.rendered.json`, including
   `apigateway:TagResource` on the exact API's `/stages` collection.
   Stage creation checks this collection separately from the encoded tagging
   paths used for tag operations on existing stages. The same render command
   includes both grants in the customer-managed policy. Validate the rendered
   document and follow [Replace the bootstrap policy](#replace-the-bootstrap-policy)
   after IAM approval. Access Analyzer reports `INVALID_ACTION` for the
   stage collection grant even though the AWS CloudFormation stage create
   handler lists it. Verify its exact scope against the live policy and IAM
   simulation. Deployment remains the live authorization check.
   If the API instance is tainted, stop before proceeding
   with the full deployment plan. Terraform will plan to replace it even if
   the live API is healthy. Once the deployer can read the API and the live
   configuration matches state, obtain separate approval to clear the taint
   with `terraform -chdir=infra untaint aws_apigatewayv2_api.phm` as
   `phm-operator` in the default workspace. Untaint changes Terraform state.
   Then generate and review a fresh full plan. Verify the empty API is kept
   in place. The earlier preview is stale.
[Terraform untaint](https://developer.hashicorp.com/terraform/cli/commands/untaint)

```sh
umask 077
AWS_PROFILE=phm-operator AWS_REGION=us-east-1 terraform -chdir=infra plan \
  -input=false -var-file=prototype.tfvars -out=prototype.tfplan
terraform -chdir=infra show -no-color prototype.tfplan
```

The export paths in the example are for a fresh stack. For an in-place
rollout, keep the existing bootstrap path and follow the
[standalone rollout](../README.md#deploy-phm-independently).

The root module's only existing infrastructure lookup is a pinned public
Canonical AMI. It declares a new PHM VPC, compute, artifacts and control plane.
It declares no Route 53 resources or source-account imports. These facts and
isolated state keep unrelated stacks outside the management scope. A live non-targeted plan is the final
confirmation. Do not apply any of these plans without separate approval.
[Terraform targeting](https://developer.hashicorp.com/terraform/cli/commands/plan#resource-targeting)
[API Gateway tag inheritance](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-tagging-supported-resources.html)
[IAM Identity Center customer-managed policies](https://docs.aws.amazon.com/singlesignon/latest/userguide/howtocmp.html)

## Temporary API tagging grant

API Gateway checks `apigateway:POST` on both the API collection and the
URL-encoded tagging ARN. The inline collection grant requires the
`phm-prototype` name and `Project=PHM`. The separate
[`api-bootstrap-policy.json`](api-bootstrap-policy.json) grants only POST on
the observed `us-east-1` encoded HTTP API tagging path, with exactly the
provider's `Project=PHM` and `Environment=prototype` request tags. The
tagging check has no API name condition and the new ID is unknown, so this
temporary grant can match any HTTP API tagging request with those two tags in
the region. Replace it promptly as described in step 4.
[API Gateway management actions and condition keys](https://docs.aws.amazon.com/service-authorization/latest/reference/list_apigateway.html)

1. After IAM approval, an authorized account owner creates the customer-managed
   policy in the approved account with name `phm-api-bootstrap`, path
   `/phm/`, and the policy document above. Use the following command with the
   authorized IAM setup profile. This identity is for IAM setup only.

   ```sh
   aws --profile "$PHM_IAM_ADMIN_PROFILE" iam create-policy \
     --policy-name phm-api-bootstrap --path /phm/ \
     --policy-document file://infra/iam/api-bootstrap-policy.json
   ```

2. In IAM Identity Center, open **PHM-Deployment** and choose **Attach policies**
   under **Customer managed policies**. Enter
   `phm-api-bootstrap` and `/phm/`, and save. Verify provisioning succeeds
   for the approved account. If the assignment is out of date, select the
   account under **AWS accounts**, open the **Permission sets** tab, select
   `PHM-Deployment`, choose **Update**, and confirm provisioning succeeds.
   Renew `aws sso login --profile phm-operator`.
   [Update an existing permission set](https://docs.aws.amazon.com/singlesignon/latest/userguide/howtoviewandchangepermissionset.html)

3. Before retrying a failed apply, confirm no PHM API was left in AWS or the
   dedicated state. Have an authorized inventory reader list APIs if the
   deployer lacks collection GET. Stop and reconcile any orphan, unexpected
   state change, or active state lock. Use the established backend, default
   workspace and approved variables from steps 1–2. Prepare the activation
   hash privately as described there. Use a fresh filename and keep the
   saved plan private. The example skips locking for read-only planning, so
   run it only when no other Terraform operation can write this state.

   ```sh
   umask 077
   export AWS_PROFILE=phm-operator AWS_REGION=us-east-1
   test "$(aws sts get-caller-identity --query Account --output text)" = "$PHM_ACCOUNT_ID" &&
   test "$(terraform -chdir=infra workspace show)" = default &&
   terraform -chdir=infra plan -input=false -lock=false -var-file=prototype.tfvars \
     -target=aws_apigatewayv2_api.phm -out=api-retry.tfplan
   ```

   On success, inspect only the relevant fields of the saved plan.

   ```sh
   set -o pipefail
   terraform -chdir=infra show -json api-retry.tfplan | python3 -c '
   import json, sys
   plan = json.load(sys.stdin)
   for drift in plan.get("resource_drift", []):
       print("Drift", drift["address"], drift["change"]["actions"])
   for resource in plan.get("resource_changes", []):
       change = resource["change"]
       if change["actions"] == ["no-op"] and not change.get("importing"):
           continue
       after = change.get("after") or {}
       print(resource["address"], change["actions"], "import:", bool(change.get("importing")),
             {key: after.get(key) for key in ("name", "protocol_type", "disable_execute_api_endpoint")})
   '
   ```

   Require a single create of `aws_apigatewayv2_api.phm` with name
   `phm-prototype`, protocol `HTTP`, the default endpoint disabled, and
   no imports. Investigate unexpected drift or any other action before
   requesting separate approval to apply the fresh plan.

## Replace the bootstrap policy

Run these commands only after IAM approval. Set `PHM_IAM_ADMIN_PROFILE` to
the authorized IAM owner profile for `PHM_ACCOUNT_ID`. Set
`PHM_SSO_ADMIN_PROFILE` and `PHM_SSO_REGION` for the existing IAM Identity
Center instance and copy its ARN and the `PHM-Deployment` permission set ARN
into `PHM_SSO_INSTANCE_ARN` and `PHM_PERMISSION_SET_ARN`. Set
`PHM_API_ID` to the verified live and state API ID.

```bash
set -e
test "$(aws --profile "$PHM_IAM_ADMIN_PROFILE" sts get-caller-identity \
  --query Account --output text)" = "$PHM_ACCOUNT_ID"

aws --profile "$PHM_IAM_ADMIN_PROFILE" iam create-policy \
  --policy-name phm-api-deployment --path /phm/ \
  --policy-document file://infra/api-deployment-policy.rendered.json

phm_sso() {
  aws --profile "$PHM_SSO_ADMIN_PROFILE" --region "$PHM_SSO_REGION" sso-admin "$@"
}
phm_provision() {
  phm_sso provision-permission-set --instance-arn "$PHM_SSO_INSTANCE_ARN" \
    --permission-set-arn "$PHM_PERMISSION_SET_ARN" \
    --target-type AWS_ACCOUNT --target-id "$PHM_ACCOUNT_ID" \
    --query 'PermissionSetProvisioningStatus.RequestId' --output text
}
phm_provision_status() {
  phm_sso describe-permission-set-provisioning-status \
    --instance-arn "$PHM_SSO_INSTANCE_ARN" --provision-permission-set-request-id "$1" \
    --query 'PermissionSetProvisioningStatus.[Status,FailureReason]' --output text
}
phm_get_api() {
  aws --profile phm-operator --region us-east-1 apigatewayv2 get-api --api-id "$PHM_API_ID" \
    --query '{Id:ApiId,Name:Name,Protocol:ProtocolType,Disabled:DisableExecuteApiEndpoint,Tags:Tags}'
}

phm_sso attach-customer-managed-policy-reference-to-permission-set \
  --instance-arn "$PHM_SSO_INSTANCE_ARN" --permission-set-arn "$PHM_PERMISSION_SET_ARN" \
  --customer-managed-policy-reference Name=phm-api-deployment,Path=/phm/
PHM_REQUEST_ID="$(phm_provision)"
phm_provision_status "$PHM_REQUEST_ID"
```

Repeat the status command until it reports `SUCCEEDED`. Stop on failure.
Run `aws sso login --profile phm-operator` and `phm_get_api`. Require the expected
ID, `phm-prototype`, protocol `HTTP`, `Disabled: true`, and the PHM tags.
Only then detach the temporary policy and reprovision again.

```bash
phm_sso detach-customer-managed-policy-reference-from-permission-set \
  --instance-arn "$PHM_SSO_INSTANCE_ARN" --permission-set-arn "$PHM_PERMISSION_SET_ARN" \
  --customer-managed-policy-reference Name=phm-api-bootstrap,Path=/phm/
PHM_REQUEST_ID="$(phm_provision)"
phm_provision_status "$PHM_REQUEST_ID"
```

Wait for `SUCCEEDED` again, renew `phm-operator`, and repeat `phm_get_api`.
Keep the existing inline policy. The owner can delete the detached bootstrap
policy after confirming it has no other IAM attachments or permission-set
references.

```bash
aws --profile "$PHM_IAM_ADMIN_PROFILE" iam delete-policy \
  --policy-arn "arn:aws:iam::$PHM_ACCOUNT_ID:policy/phm/phm-api-bootstrap"
```
