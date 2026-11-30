terraform {
  required_version = ">= 1.10"
  backend "s3" {}
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region              = "us-east-1"
  profile             = var.aws_profile
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { Project = "PHM", Environment = "prototype" }
  }
}

variable "aws_profile" {
  type    = string
  default = null
}

variable "launcher_host" {
  type        = string
  nullable    = false
  description = "Existing or newly approved regional HTTPS launcher hostname."
  validation {
    condition     = can(regex("^[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.launcher_host))
    error_message = "Supply a lowercase DNS hostname without a scheme, port, or path."
  }
}

variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "Specify the 12-digit target AWS account ID."
  }
}

variable "activation_hash" {
  type      = string
  sensitive = true
  validation {
    condition     = can(regex("^[a-f0-9]{64}$", var.activation_hash))
    error_message = "Supply the lowercase SHA-256 hash of the activation token."
  }
}

variable "enable_private_smoke" {
  type    = bool
  default = false
}

variable "enable_managed_catalog" {
  type    = bool
  default = false
}

variable "enable_shared_host" {
  type        = bool
  default     = false
  description = "Enable concurrent application sessions after installing the shared managed host and watchdog."
}

variable "host_instance_type" {
  type        = string
  default     = "t3.small"
  description = "Instance type for the existing PHM host. Use t3.micro to roll back."
  validation {
    condition     = contains(["t3.micro", "t3.small"], var.host_instance_type)
    error_message = "Choose t3.micro or t3.small."
  }
}

variable "host_application_memory_mib" {
  type        = number
  default     = null
  description = "Override the application memory budget. Defaults to 640 MiB on t3.micro or 1408 MiB on t3.small."
  validation {
    condition     = var.host_application_memory_mib == null ? true : var.host_application_memory_mib >= 352 && var.host_application_memory_mib <= 8192 && floor(var.host_application_memory_mib) == var.host_application_memory_mib
    error_message = "Use a whole application memory budget from 352 to 8192 MiB."
  }
}

variable "lambda_bundle_path" {
  type        = string
  default     = null
  description = "Path to the PHM Lambda ZIP. Keep the existing bootstrap artifact for an in-place rollout."
}

variable "bootstrap_bundle_path" {
  type        = string
  default     = null
  description = "Path to the original bootstrap archive. Use the existing artifact on an installed host."
}

variable "managed_host_bundle_sha256" {
  type    = string
  default = null
  validation {
    condition     = var.managed_host_bundle_sha256 == null || can(regex("^[a-f0-9]{64}$", var.managed_host_bundle_sha256))
    error_message = "Supply the reviewed managed host bundle SHA-256."
  }
}

variable "runtime_boundary_arn" {
  type = string
  validation {
    condition     = var.runtime_boundary_arn == "arn:aws:iam::${var.account_id}:policy/phm/phm-runtime-boundary"
    error_message = "Use the account's independently provisioned /phm/phm-runtime-boundary policy."
  }
}

variable "host_ami_id" {
  type = string
  validation {
    condition     = can(regex("^ami-[a-f0-9]{17}$", var.host_ami_id))
    error_message = "Pin a reviewed Canonical Ubuntu 24.04 x86-64 AMI in us-east-1."
  }
}

variable "aws_cli_version" {
  type = string
  validation {
    condition     = can(regex("^2\\.[0-9]+\\.[0-9]+$", var.aws_cli_version))
    error_message = "Pin an AWS CLI v2 release for the fresh host."
  }
}

variable "aws_cli_sha256" {
  type = string
  validation {
    condition     = can(regex("^[a-f0-9]{64}$", var.aws_cli_sha256))
    error_message = "Supply the SHA-256 of the signature-verified Linux x86-64 AWS CLI release ZIP."
  }
}

locals {
  name       = "phm-prototype"
  host       = var.launcher_host
  private_ip = "10.86.1.10"
  bundle     = var.bootstrap_bundle_path != null ? var.bootstrap_bundle_path : "${path.module}/../.phm/aws/host.tar.gz"
  lambda_zip = var.lambda_bundle_path != null ? var.lambda_bundle_path : "${path.module}/../.phm/aws/lambda.zip"
}

resource "aws_vpc" "phm" {
  cidr_block           = "10.86.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true
}

resource "aws_internet_gateway" "phm" {
  vpc_id = aws_vpc.phm.id
}

resource "aws_subnet" "host" {
  vpc_id            = aws_vpc.phm.id
  cidr_block        = "10.86.1.0/24"
  availability_zone = "us-east-1a"
}

resource "aws_subnet" "proxy" {
  vpc_id            = aws_vpc.phm.id
  cidr_block        = "10.86.2.0/24"
  availability_zone = aws_subnet.host.availability_zone
}

resource "aws_route_table" "host" {
  vpc_id = aws_vpc.phm.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.phm.id
  }
}

resource "aws_route_table" "proxy" {
  vpc_id = aws_vpc.phm.id
}

resource "aws_route_table_association" "host" {
  subnet_id      = aws_subnet.host.id
  route_table_id = aws_route_table.host.id
}

resource "aws_route_table_association" "proxy" {
  subnet_id      = aws_subnet.proxy.id
  route_table_id = aws_route_table.proxy.id
}

resource "aws_vpc_endpoint" "dynamodb" {
  vpc_id            = aws_vpc.phm.id
  service_name      = "com.amazonaws.us-east-1.dynamodb"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.proxy.id]
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Principal = "*", Action = ["dynamodb:GetItem", "dynamodb:PutItem"], Resource = aws_dynamodb_table.lease.arn
  }] })
}

resource "aws_security_group" "host" {
  name   = "${local.name}-host"
  vpc_id = aws_vpc.phm.id
}

resource "aws_security_group" "proxy" {
  name   = "${local.name}-proxy"
  vpc_id = aws_vpc.phm.id
}

resource "aws_vpc_security_group_ingress_rule" "fixture" {
  security_group_id            = aws_security_group.host.id
  referenced_security_group_id = aws_security_group.proxy.id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}

resource "aws_vpc_security_group_egress_rule" "fixture" {
  security_group_id            = aws_security_group.proxy.id
  referenced_security_group_id = aws_security_group.host.id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}

resource "aws_vpc_security_group_ingress_rule" "managed" {
  count                        = var.enable_managed_catalog ? 1 : 0
  security_group_id            = aws_security_group.host.id
  referenced_security_group_id = aws_security_group.proxy.id
  ip_protocol                  = "tcp"
  from_port                    = 8081
  to_port                      = 8081
}

resource "aws_vpc_security_group_egress_rule" "managed" {
  count                        = var.enable_managed_catalog ? 1 : 0
  security_group_id            = aws_security_group.proxy.id
  referenced_security_group_id = aws_security_group.host.id
  ip_protocol                  = "tcp"
  from_port                    = 8081
  to_port                      = 8081
}

resource "aws_vpc_security_group_egress_rule" "lease" {
  security_group_id = aws_security_group.proxy.id
  prefix_list_id    = aws_vpc_endpoint.dynamodb.prefix_list_id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "host" {
  for_each          = toset(["80", "443", "27017"])
  security_group_id = aws_security_group.host.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.value)
  to_port           = tonumber(each.value)
}

resource "aws_s3_bucket" "artifact" {
  bucket_prefix = "${local.name}-artifact-"
}

resource "aws_s3_bucket_public_access_block" "artifact" {
  bucket                  = aws_s3_bucket.artifact.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_object" "bundle" {
  bucket                 = aws_s3_bucket.artifact.id
  key                    = "host/${filesha256(local.bundle)}.tar.gz"
  source                 = local.bundle
  server_side_encryption = "AES256"
  depends_on             = [aws_s3_bucket_public_access_block.artifact]
}

resource "aws_iam_role" "host" {
  name                 = "${local.name}-host"
  path                 = "/phm/"
  permissions_boundary = var.runtime_boundary_arn
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ec2.amazonaws.com" }
  }] })
}

resource "aws_iam_role_policy" "host" {
  role = aws_iam_role.host.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Action = "s3:GetObject", Resource = aws_s3_object.bundle.arn
  }] })
}

resource "aws_iam_role_policy" "managed_host" {
  count = var.enable_managed_catalog ? 1 : 0
  name  = "phm-managed-runtime"
  role  = aws_iam_role.host.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    {
      Effect = "Allow", Action = "s3:GetObject", Resource = concat([
        "${aws_s3_bucket.artifact.arn}/contracts/*.json",
        "${aws_s3_bucket.artifact.arn}/host/apps/*/*.tar.gz",
        ], var.managed_host_bundle_sha256 == null ? [] : [
        "${aws_s3_bucket.artifact.arn}/host/engine/${var.managed_host_bundle_sha256}.tar.gz"
      ]),
      Condition = { StringEquals = { "aws:ResourceAccount" = var.account_id } }
    },
    {
      Effect    = "Allow", Action = ["dynamodb:GetItem", "dynamodb:PutItem"], Resource = aws_dynamodb_table.lease.arn,
      Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["host"] } }
    },
  ] })
}

resource "aws_iam_role_policy_attachment" "private_smoke" {
  count      = var.enable_private_smoke ? 1 : 0
  role       = aws_iam_role.host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "host" {
  name = "${local.name}-host"
  path = "/phm/"
  role = aws_iam_role.host.name
}

data "aws_ami" "host" {
  owners = ["099720109477"]
  filter {
    name   = "image-id"
    values = [var.host_ami_id]
  }
  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd*/ubuntu-noble-24.04-amd64-server-*"]
  }
  filter {
    name   = "architecture"
    values = ["x86_64"]
  }
  filter {
    name   = "state"
    values = ["available"]
  }
}

resource "aws_instance" "host" {
  ami                                  = data.aws_ami.host.id
  instance_type                        = var.host_instance_type
  subnet_id                            = aws_subnet.host.id
  private_ip                           = local.private_ip
  associate_public_ip_address          = true
  vpc_security_group_ids               = [aws_security_group.host.id]
  iam_instance_profile                 = aws_iam_instance_profile.host.name
  instance_initiated_shutdown_behavior = "stop"
  user_data_replace_on_change          = true
  lifecycle {
    # EC2 releases its auto-assigned public IPv4 on stop. Keep the launch
    # setting without replacing an intentionally stopped host on refresh.
    ignore_changes = [associate_public_ip_address]
  }
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  credit_specification {
    cpu_credits = "standard"
  }
  volume_tags = { Project = "PHM", Environment = "prototype" }
  root_block_device {
    volume_type           = "gp3"
    volume_size           = 12
    encrypted             = true
    delete_on_termination = true
  }
  user_data  = "#cloud-config\n${yamlencode(local.cloud_config)}"
  depends_on = [aws_iam_role_policy.host, aws_route_table_association.host, aws_vpc_security_group_egress_rule.host]
}

locals {
  cloud_config = {
    write_files = [
      { path = "/usr/local/sbin/phm-bootstrap", permissions = "0755", content = file("${path.module}/host/bootstrap.sh") },
      { path = "/etc/phm.env", permissions = "0644", content = join("\n", [
        "PHM_BUNDLE=s3://${aws_s3_bucket.artifact.id}/${aws_s3_object.bundle.key}",
        "PHM_PRIVATE_IP=${local.private_ip}",
        "PHM_AWS_CLI_VERSION=${var.aws_cli_version}",
        "PHM_AWS_CLI_SHA256=${var.aws_cli_sha256}", ""
      ]) },
      { path = "/etc/systemd/system/phm-bootstrap.service", content = <<-EOT
        [Unit]
        After=network-online.target
        Wants=network-online.target
        [Service]
        Type=oneshot
        EnvironmentFile=/etc/phm.env
        ExecStart=/usr/local/sbin/phm-bootstrap
        Restart=on-failure
        RestartSec=15s
        TimeoutStartSec=4min
        [Install]
        WantedBy=multi-user.target
        EOT
      },
      { path = "/etc/systemd/system/phm-fixture.service", content = <<-EOT
        [Service]
        DynamicUser=yes
        EnvironmentFile=/etc/phm.env
        ExecStart=/opt/phm/node /opt/phm/fixture.mjs
        NoNewPrivileges=yes
        ProtectSystem=strict
        ProtectHome=yes
        Restart=on-failure
        EOT
      },
      { path = "/etc/systemd/system/phm-watchdog.service", content = "[Service]\nType=oneshot\nExecStart=/usr/bin/systemctl --no-block poweroff\n" },
      { path = "/etc/systemd/system/phm-watchdog.timer", content = "[Timer]\nOnBootSec=65min\nAccuracySec=1s\n[Install]\nWantedBy=timers.target\n" },
    ]
    runcmd = [
      ["systemctl", "daemon-reload"],
      ["systemctl", "enable", "--now", "phm-watchdog.timer"],
      ["systemctl", "enable", "phm-bootstrap.service"],
      ["systemctl", "start", "--no-block", "phm-bootstrap.service"],
    ]
  }
}
