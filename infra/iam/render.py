import argparse
import json
from pathlib import Path
import re
from tempfile import NamedTemporaryFile


DIRECTORY = Path(__file__).resolve().parent
PLACEHOLDER = re.compile(r"\{\{([A-Z0-9_]+)\}\}")


def render(account_id, ami_id, api_id, boundary=False, vpc_id=None, lambda_read=False, launcher_host=None):
    if boundary:
        name, limit = "runtime-boundary", 6144
    elif vpc_id is not None:
        name, limit = "network-deployment-policy", 6144
    elif lambda_read:
        name, limit = "lambda-read-policy", 6144
    elif api_id is not None:
        name, limit = "api-deployment-policy", 6144
    else:
        name, limit = "deployment-permission-set", 10240
    policy = json.loads((DIRECTORY / f"{name}.json").read_text())
    values = {"ACCOUNT_ID": account_id, "AMI_ID": ami_id, "API_ID": api_id, "VPC_ID": vpc_id,
              "LAUNCHER_HOST": launcher_host}
    content = json.dumps(policy, indent=2)
    if boundary:
        content = content.replace("ACCOUNT_ID", account_id)
    content = PLACEHOLDER.sub(lambda match: values.get(match[1]) or match[0], content)
    if re.search(r"\{\{|\}\}|ACCOUNT_ID|AMI_ID|API_ID|VPC_ID", content):
        raise ValueError(f"Unresolved placeholder in {name}")
    resolved = json.loads(content)
    for stmt in resolved["Statement"]:
        resources = stmt["Resource"]
        for arn in [resources] if isinstance(resources, str) else resources:
            if arn.startswith("arn:aws:ec2:"):
                _, _, _, region, account, resource = arn.split(":", 5)
                expected_account = "" if resource.startswith(("image/", "snapshot/")) else account_id
                if region != "us-east-1" or account != expected_account:
                    raise ValueError(f"Unexpected EC2 ARN scope: {arn}")
    if len(json.dumps(resolved, separators=(",", ":")).encode()) > limit:
        raise ValueError(f"{name} exceeds its IAM policy size limit")
    return DIRECTORY.parent / f"{name}.rendered.json", content + "\n"


def main():
    parser = argparse.ArgumentParser(description="Render a PHM inline policy, runtime boundary, or customer-managed deployment policy.")
    parser.add_argument("--account-id", required=True)
    parser.add_argument("--ami-id", required=True)
    parser.add_argument("--launcher-host", help="exact PHM launcher DNS hostname for the deployment policies")
    policy = parser.add_mutually_exclusive_group()
    policy.add_argument("--api-id", help="render only the customer-managed policy scoped to this HTTP API")
    policy.add_argument("--runtime-boundary", action="store_true")
    policy.add_argument("--vpc-id", help="render the customer-managed network policy for this VPC")
    policy.add_argument("--lambda-read", action="store_true", help="render the customer-managed Lambda version read policy")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9]{12}", args.account_id):
        parser.error("--account-id must contain 12 digits")
    if not re.fullmatch(r"ami-[a-f0-9]{17}", args.ami_id):
        parser.error("--ami-id must be a full AMI ID")
    if args.api_id is not None and not re.fullmatch(r"[a-z0-9]+", args.api_id):
        parser.error("--api-id must be a provisioned HTTP API ID")
    if args.vpc_id is not None and not re.fullmatch(r"vpc-[a-f0-9]{17}", args.vpc_id):
        parser.error("--vpc-id must be a full VPC ID")
    if args.launcher_host is not None and not re.fullmatch(
        r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}", args.launcher_host
    ):
        parser.error("--launcher-host must be a lowercase DNS name")
    if not (args.runtime_boundary or args.lambda_read or args.vpc_id) and args.launcher_host is None:
        parser.error("--launcher-host is required for the deployment policy")
    try:
        path, content = render(args.account_id, args.ami_id, args.api_id,
                               boundary=args.runtime_boundary, vpc_id=args.vpc_id, lambda_read=args.lambda_read,
                               launcher_host=args.launcher_host)
    except ValueError as error:
        parser.error(str(error))
    with NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temporary:
        temp_path = Path(temporary.name)
        try:
            temporary.write(content)
            temporary.close()
            temp_path.replace(path)
        finally:
            temp_path.unlink(missing_ok=True)
    print(f"Rendered policy: {path}")


if __name__ == "__main__":
    main()
