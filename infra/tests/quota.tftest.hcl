mock_provider "aws" {
  override_during = plan
  mock_data "aws_ami" {
    defaults = { id = "ami-0a951420c495183dc" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/phm-prototype-function" }
  }
  mock_resource "aws_dynamodb_table" {
    defaults = { arn = "arn:aws:dynamodb:us-east-1:123456789012:table/phm-prototype-lease" }
  }
  mock_resource "aws_instance" {
    defaults = { arn = "arn:aws:ec2:us-east-1:123456789012:instance/i-00000000000000000" }
  }
}

variables {
  account_id           = "123456789012"
  activation_hash      = "0000000000000000000000000000000000000000000000000000000000000000"
  host_ami_id          = "ami-0a951420c495183dc"
  aws_cli_version      = "2.38.5"
  aws_cli_sha256       = "0000000000000000000000000000000000000000000000000000000000000000"
  runtime_boundary_arn = "arn:aws:iam::123456789012:policy/phm/phm-runtime-boundary"
}

run "quota_and_throttling" {
  command = plan

  assert {
    condition = length(aws_lambda_function.phm) == 3 && alltrue([
      for fn in aws_lambda_function.phm : fn.reserved_concurrent_executions == -1
    ])
    error_message = "All prototype functions must use shared concurrency."
  }

  assert {
    condition = (
      aws_apigatewayv2_stage.phm.default_route_settings[0].throttling_rate_limit == 1 &&
      aws_apigatewayv2_stage.phm.default_route_settings[0].throttling_burst_limit == 2 &&
      toset([for route in aws_apigatewayv2_stage.phm.route_settings : route.route_key]) ==
      toset(["POST /__phm/start", "POST /__phm/stop", "ANY /app", "ANY /app/{proxy+}"]) &&
      alltrue([
        for route in aws_apigatewayv2_stage.phm.route_settings :
        startswith(route.route_key, "POST")
        ? route.throttling_rate_limit == 0.1 && route.throttling_burst_limit == 1
        : route.throttling_rate_limit == 2 && route.throttling_burst_limit == 4
      ])
    )
    error_message = "Activation routes must have stricter throttles than the other routes."
  }

  assert {
    condition = (
      aws_acm_certificate.phm.domain_name == "phm-demo.christianvieuxdev.com" &&
      aws_apigatewayv2_domain_name.phm.domain_name == aws_acm_certificate.phm.domain_name
    )
    error_message = "The prototype must use only its explicit demo hostname."
  }

  assert {
    condition     = aws_instance.host.associate_public_ip_address
    error_message = "A new prototype host must request a public IPv4 address for bootstrap egress."
  }

  assert {
    condition = (
      aws_lambda_function.phm["sweep"].environment[0].variables.PROXY_FUNCTION == local.proxy_arn &&
      length([for statement in jsondecode(aws_iam_role_policy.function["sweep"].policy).Statement : statement
      if contains(statement.Action, "lambda:InvokeFunction") && statement.Resource == local.proxy_arn]) == 1 &&
      aws_lambda_function_event_invoke_config.proxy.maximum_event_age_in_seconds == 60 &&
      aws_lambda_function_event_invoke_config.proxy.maximum_retry_attempts == 0
    )
    error_message = "Scheduled readiness must target only the PHM proxy, with bounded age and no retries."
  }

  assert {
    condition = (
      aws_instance.host.instance_initiated_shutdown_behavior == "stop" &&
      strcontains(one([for file in local.cloud_config.write_files : file.content if endswith(file.path, "phm-watchdog.timer")]), "OnBootSec=65min") &&
      strcontains(one([for file in local.cloud_config.write_files : file.content if endswith(file.path, "phm-watchdog.service")]), "/usr/bin/systemctl --no-block poweroff") &&
      index([for command in local.cloud_config.runcmd : join(" ", command)], "systemctl enable --now phm-watchdog.timer") <
      index([for command in local.cloud_config.runcmd : join(" ", command)], "systemctl start --no-block phm-bootstrap.service")
    )
    error_message = "The host watchdog must request an EC2 stop independently of Lambda and before provisioning starts."
  }
}
