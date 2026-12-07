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
    defaults = { arn = "arn:aws:ec2:us-east-1:123456789012:instance/i-00000000000000000", id = "i-00000000000000000" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::phm-prototype-artifact-test" }
  }
}

variables {
  launcher_host        = "demo.example.com"
  account_id           = "123456789012"
  activation_hash      = "0000000000000000000000000000000000000000000000000000000000000000"
  host_ami_id          = "ami-0a951420c495183dc"
  aws_cli_version      = "2.38.5"
  aws_cli_sha256       = "0000000000000000000000000000000000000000000000000000000000000000"
  runtime_boundary_arn = "arn:aws:iam::123456789012:policy/phm/phm-runtime-boundary"
}

run "launch_throttling" {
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
      toset(["POST /__phm/start", "POST /__phm/stop", "POST /__phm/maintenance", "ANY /app", "ANY /app/{proxy+}"]) &&
      alltrue([
        for route in aws_apigatewayv2_stage.phm.route_settings :
        startswith(route.route_key, "POST")
        ? route.throttling_rate_limit == 0.1 && route.throttling_burst_limit == 1
        : route.throttling_rate_limit == 8 && route.throttling_burst_limit == 10
      ])
    )
    error_message = "Activation routes must have stricter throttles than the other routes."
  }

  assert {
    condition = (
      aws_acm_certificate.phm.domain_name == "demo.example.com" &&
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

run "managed_runtime_wiring" {
  command = plan
  variables {
    enable_managed_catalog     = true
    enable_shared_host         = true
    managed_host_bundle_sha256 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
  assert {
    condition     = aws_instance.host.instance_type == "t3.small" && aws_instance.host.credit_specification[0].cpu_credits == "standard"
    error_message = "The rollout must select t3.small and keep Standard CPU credits."
  }
  assert {
    condition = alltrue([
      for fn in aws_lambda_function.phm :
      fn.environment[0].variables.PHM_SHARED_HOST == "1" && fn.environment[0].variables.PHM_HOST_MEMORY_MIB == "1408"
    ])
    error_message = "Shared mode must configure every control-plane function with the same host budget."
  }
  override_resource {
    target          = aws_security_group.host
    override_during = plan
    values          = { id = "sg-00000000000000001" }
  }
  override_resource {
    target          = aws_security_group.proxy
    override_during = plan
    values          = { id = "sg-00000000000000002" }
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.managed[0].from_port == 8081 &&
      aws_vpc_security_group_egress_rule.managed[0].to_port == 8081 &&
      aws_vpc_security_group_ingress_rule.managed[0].referenced_security_group_id == aws_security_group.proxy.id &&
      aws_vpc_security_group_egress_rule.managed[0].referenced_security_group_id == aws_security_group.host.id &&
      aws_vpc_security_group_ingress_rule.fixture.from_port == 8080 &&
      aws_vpc_security_group_egress_rule.fixture.to_port == 8080
    )
    error_message = "The managed origin must use the private proxy path alongside the original listener."
  }

  assert {
    condition = (
      aws_lambda_function.phm["control"].environment[0].variables.PHM_MANAGED_CATALOG == "1" &&
      alltrue([for name in ["proxy", "sweep"] :
      !contains(keys(aws_lambda_function.phm[name].environment[0].variables), "PHM_MANAGED_CATALOG")]) &&
      length([for statement in jsondecode(aws_iam_role_policy.managed_host[0].policy).Statement :
        statement if try(toset(statement.Action) == toset(["dynamodb:GetItem", "dynamodb:PutItem"]), false) &&
      try(statement.Condition["ForAllValues:StringEquals"]["dynamodb:LeadingKeys"] == ["host"], false)]) == 1
    )
    error_message = "Catalog selection belongs to control. The managed host reads the host row and records startup progress there."
  }
}

run "public_projects_before_dns_cutover" {
  command = plan
  variables {
    enable_managed_catalog = true
    enable_public_projects = true
    project_domain         = "projects.example.com"
    project_status_origin  = "https://www.example.com"
    project_aliases        = { notes = { project = "notes-app", preferred = true, paths = { "/" = "/app/home", "/home" = "/app/home" } } }
  }

  assert {
    condition = (
      aws_acm_certificate.projects[0].domain_name == "*.projects.example.com" &&
      length(aws_apigatewayv2_domain_name.projects) == 0 &&
      aws_apigatewayv2_api.phm.disable_execute_api_endpoint &&
      aws_apigatewayv2_route.phm["POST /__phm/launch"].route_key == "POST /__phm/launch" &&
      jsondecode(aws_lambda_function.phm["control"].environment[0].variables.PHM_PROJECT_ALIASES).notes.preferred &&
      local.routes["GET /home"] == "control" && local.routes["GET /__phm/projects"] == "control" &&
      local.routes["ANY /app"] == "proxy" && local.routes["ANY /app/{proxy+}"] == "proxy" &&
      jsondecode(aws_lambda_function.phm["proxy"].environment[0].variables.PHM_PROJECT_ALIASES).notes.project == "notes-app" &&
      local.routes["GET /favicon.ico"] == "control" &&
      !contains([for route in aws_apigatewayv2_stage.phm.route_settings : route.route_key], "GET /favicon.ico") &&
      aws_lambda_function.phm["control"].environment[0].variables.PHM_PORTFOLIO_ORIGIN == "https://www.example.com"
    )
    error_message = "Request only the wildcard certificate before mapping; keep the administrative API and private origin."
  }
}
