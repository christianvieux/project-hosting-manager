resource "aws_dynamodb_table" "lease" {
  name         = "${local.name}-lease"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  attribute {
    name = "pk"
    type = "S"
  }
}

locals {
  projects_domain = coalesce(var.project_domain, "projects.example.com")
  functions       = toset(["control", "sweep", "proxy"])
  lease_key       = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["host"] } }
  proxy_arn       = "arn:aws:lambda:us-east-1:${var.account_id}:function:${local.name}-proxy"
  proxy_eni_actions = [
    "ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets",
    "ec2:DeleteNetworkInterface", "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"
  ]
}

resource "aws_cloudwatch_log_group" "function" {
  for_each          = local.functions
  name              = "/aws/lambda/${local.name}-${each.key}"
  retention_in_days = 7
}

resource "aws_iam_role" "function" {
  for_each             = local.functions
  name                 = "${local.name}-${each.key}"
  path                 = "/phm/"
  permissions_boundary = var.runtime_boundary_arn
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" }
  }] })
}

resource "aws_iam_role_policy" "function" {
  for_each = local.functions
  role     = aws_iam_role.function[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.function[each.key].arn}:*" },
      { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:PutItem"], Resource = aws_dynamodb_table.lease.arn, Condition = local.lease_key },
      ], [
      for statement in [
        { Effect = "Allow", Action = local.proxy_eni_actions, Resource = "*" },
        { Effect = "Deny", Action = local.proxy_eni_actions, Resource = "*", Condition = { ArnEquals = {
          "lambda:SourceFunctionArn" = local.proxy_arn
        } } },
      ] : statement if each.key == "proxy"
      ], [
      for statement in [
        { Effect = "Allow", Action = "ec2:DescribeInstances", Resource = "*" },
        { Effect = "Allow", Action = each.key == "control" || var.enable_shared_host ? ["ec2:StartInstances", "ec2:StopInstances"] : ["ec2:StopInstances"], Resource = aws_instance.host.arn },
      ] : statement if each.key != "proxy"
      ], [
      for statement in [
        { Effect = "Allow", Action = ["lambda:InvokeFunction"], Resource = local.proxy_arn },
      ] : statement if each.key == "sweep"
      ], [
      for statement in [
        { Effect    = "Allow", Action = "dynamodb:GetItem", Resource = aws_dynamodb_table.lease.arn,
          Condition = { "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["catalog"] } }
        },
      ] : statement if(each.key == "control" && var.enable_managed_catalog) || (each.key == "proxy" && var.enable_public_projects)
    ])
  })
}

resource "aws_lambda_function" "phm" {
  for_each         = local.functions
  function_name    = "${local.name}-${each.key}"
  role             = aws_iam_role.function[each.key].arn
  handler          = "handler.${each.key}"
  runtime          = "nodejs24.x"
  filename         = local.lambda_zip
  source_code_hash = filebase64sha256(local.lambda_zip)
  timeout          = 15
  memory_size      = 256
  # The ten-execution regional quota can only be used as a shared pool.
  reserved_concurrent_executions = -1
  environment {
    variables = merge({ TABLE = aws_dynamodb_table.lease.name, PROJECT_HOST = local.host },
      each.key == "proxy" ? { PRIVATE_IP = local.private_ip } : { INSTANCE = aws_instance.host.id },
      each.key == "sweep" ? { PROXY_FUNCTION = local.proxy_arn } : {},
      var.enable_shared_host ? { PHM_SHARED_HOST = "1", PHM_HOST_MEMORY_MIB = tostring(coalesce(var.host_application_memory_mib, var.host_instance_type == "t3.small" ? 1408 : 640)) } : {},
      each.key == "control" || (each.key == "proxy" && var.enable_shared_host) ? { ACTIVATE_HASH = var.activation_hash } : {},
      (each.key == "control" && var.enable_managed_catalog) || (each.key == "proxy" && var.enable_public_projects) ? { PHM_MANAGED_CATALOG = "1" } : {},
      each.key == "control" && var.enable_public_projects && length(var.project_aliases) > 0 ? { PHM_PROJECT_ALIASES = jsonencode(var.project_aliases) } : {},
      each.key != "sweep" && var.enable_public_projects ? { PHM_PROJECT_DOMAIN = local.projects_domain } : {},
    each.key == "control" && var.enable_public_projects && var.project_status_origin != null ? { PHM_PORTFOLIO_ORIGIN = var.project_status_origin } : {})
  }
  dynamic "vpc_config" {
    for_each = each.key == "proxy" ? [1] : []
    content {
      subnet_ids         = [aws_subnet.proxy.id]
      security_group_ids = [aws_security_group.proxy.id]
    }
  }
  depends_on = [aws_iam_role_policy.function, aws_vpc_endpoint.dynamodb]
  lifecycle {
    precondition {
      condition     = !var.enable_shared_host || (var.enable_managed_catalog && var.managed_host_bundle_sha256 != null)
      error_message = "Concurrent sessions require the managed catalog and a reviewed shared host bundle."
    }
  }
}

resource "aws_iam_role" "schedule" {
  name                 = "${local.name}-schedule"
  path                 = "/phm/"
  permissions_boundary = var.runtime_boundary_arn
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "scheduler.amazonaws.com" },
    Condition = { StringEquals = { "aws:SourceAccount" = var.account_id }, ArnEquals = {
      "aws:SourceArn" = "arn:aws:scheduler:us-east-1:${var.account_id}:schedule-group/${local.name}"
    } }
  }] })
}

resource "aws_iam_role_policy" "schedule" {
  role = aws_iam_role.schedule.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.phm["sweep"].arn },
  ] })
}

resource "aws_scheduler_schedule_group" "phm" {
  name = local.name
}

resource "aws_lambda_function_event_invoke_config" "sweep" {
  function_name                = aws_lambda_function.phm["sweep"].function_name
  maximum_event_age_in_seconds = 60
  maximum_retry_attempts       = 0
}

resource "aws_lambda_function_event_invoke_config" "proxy" {
  function_name                = aws_lambda_function.phm["proxy"].function_name
  maximum_event_age_in_seconds = 60
  maximum_retry_attempts       = 0
}

resource "aws_scheduler_schedule" "sweep" {
  name                = "${local.name}-sweep"
  group_name          = aws_scheduler_schedule_group.phm.name
  schedule_expression = "rate(1 minute)"
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_lambda_function.phm["sweep"].arn
    role_arn = aws_iam_role.schedule.arn
    input    = "{}"
    retry_policy {
      maximum_event_age_in_seconds = 60
      maximum_retry_attempts       = 0
    }
  }
  depends_on = [aws_iam_role_policy.schedule, aws_lambda_function_event_invoke_config.sweep]
}

resource "aws_apigatewayv2_api" "phm" {
  name                         = local.name
  protocol_type                = "HTTP"
  disable_execute_api_endpoint = true
}

resource "aws_apigatewayv2_stage" "phm" {
  api_id      = aws_apigatewayv2_api.phm.id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = 2
    throttling_rate_limit  = 1
  }
  dynamic "route_settings" {
    for_each = { for key, integration in local.routes : key => startswith(key, "POST /__phm/")
    if(startswith(key, "POST /__phm/") && key != "POST /__phm/logs") || startswith(key, "ANY /app") }
    content {
      route_key              = route_settings.key
      throttling_burst_limit = route_settings.value ? 1 : 10
      throttling_rate_limit  = route_settings.value ? 0.1 : 8
    }
  }
  depends_on = [aws_apigatewayv2_route.phm]
}

resource "aws_apigatewayv2_integration" "phm" {
  for_each               = toset(["control", "proxy"])
  api_id                 = aws_apigatewayv2_api.phm.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.phm[each.key].invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 16000
}

locals {
  routes = merge({
    "GET /"                                          = "control"
    "POST /__phm/start"                              = "control"
    "POST /__phm/maintenance"                        = "control"
    "POST /__phm/stop"                               = "control"
    "GET /__phm/status"                              = "proxy"
    "ANY /app"                                       = "proxy"
    "ANY /app/{proxy+}"                              = "proxy"
    }, var.enable_shared_host ? { "POST /__phm/logs" = "proxy" } : {}, var.enable_public_projects ? {
    "POST /__phm/launch"                             = "control"
    "GET /__phm/project"                             = "control"
    "GET /favicon.ico"                               = "control"
    "GET /__phm/projects"                            = "control"
    "GET /__phm/projects/{id}"                       = "control"
    } : {}, var.enable_public_projects ? {
    for path in toset(flatten([for alias in values(var.project_aliases) : keys(alias.paths)])) :
    "GET ${path}" => "control" if path != "/"
  } : {})
}

resource "aws_apigatewayv2_route" "phm" {
  for_each  = local.routes
  api_id    = aws_apigatewayv2_api.phm.id
  route_key = each.key
  target    = "integrations/${aws_apigatewayv2_integration.phm[each.value].id}"
}

resource "aws_lambda_permission" "gateway" {
  for_each      = toset(["control", "proxy"])
  statement_id  = "InvokeFromPhmApi"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.phm[each.key].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.phm.execution_arn}/*/*/*"
}

resource "aws_acm_certificate" "phm" {
  domain_name       = local.host
  validation_method = "DNS"
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_apigatewayv2_domain_name" "phm" {
  domain_name = local.host
  domain_name_configuration {
    certificate_arn = aws_acm_certificate.phm.arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
}

resource "aws_apigatewayv2_api_mapping" "phm" {
  api_id      = aws_apigatewayv2_api.phm.id
  domain_name = aws_apigatewayv2_domain_name.phm.id
  stage       = aws_apigatewayv2_stage.phm.id
}

output "certificate_dns_records" {
  value = aws_acm_certificate.phm.domain_validation_options
}

output "certificate_arn" {
  value = aws_acm_certificate.phm.arn
}

output "gateway_dns_target" {
  value = aws_apigatewayv2_domain_name.phm.domain_name_configuration[0].target_domain_name
}

output "api_id" {
  value = aws_apigatewayv2_api.phm.id
}

output "prototype_url" {
  value = "https://${local.host}/"
}

output "instance_id" {
  value = aws_instance.host.id
}


variable "project_domain" {
  type        = string
  default     = null
  description = "Base DNS domain for visitor URLs. PHM requests a wildcard certificate for this domain."
  validation {
    condition     = var.project_domain == null || can(regex("^[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.project_domain))
    error_message = "Supply a lowercase DNS hostname without the wildcard prefix."
  }
}

variable "project_aliases" {
  description = "Additional visitor labels under project_domain and optional legacy paths served under /app."
  type = map(object({
    project   = string
    paths     = optional(map(string), {})
    preferred = optional(bool, false)
  }))
  default = {}
  validation {
    condition = length(distinct([for alias in values(var.project_aliases) : alias.project if alias.preferred])) == length([
      for alias in values(var.project_aliases) : alias.project if alias.preferred
    ])
    error_message = "Choose at most one preferred hostname per project."
  }
  validation {
    condition = alltrue([for label, alias in var.project_aliases :
      can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", label)) &&
      can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", alias.project)) &&
      !contains(keys(var.project_aliases), alias.project) &&
      alltrue([for path, target in alias.paths :
        (path == "/" || can(regex("^(/[A-Za-z0-9_-][A-Za-z0-9._~-]*)+$", path))) &&
        can(regex("^/app(/[A-Za-z0-9_-][A-Za-z0-9._~-]*)*/?$", target)) && length(target) <= 512 &&
        !contains(["app", "__phm", "favicon.ico"], try(split("/", path)[1], "")) && length(path) <= 508
      ])
    ])
    error_message = "Use distinct DNS labels for aliases and canonical projects, with simple absolute entry paths outside reserved routes."
  }
}

variable "project_status_origin" {
  type        = string
  default     = null
  description = "Optional exact HTTPS origin allowed to read project status via CORS."
  validation {
    condition     = var.project_status_origin == null || can(regex("^https://[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.project_status_origin))
    error_message = "Supply an HTTPS origin without a trailing slash, port, or path."
  }
}

variable "enable_public_projects" {
  type        = bool
  default     = false
  description = "Enable public project routing and request the wildcard certificate."
  validation {
    condition     = !var.enable_public_projects || (var.enable_managed_catalog && var.project_domain != null)
    error_message = "Public projects require the managed release catalog and an explicit project_domain."
  }
}

variable "map_public_projects" {
  type        = bool
  default     = false
  description = "Map the wildcard domain after its DNS validation record is published."
  validation {
    condition     = !var.map_public_projects || var.enable_public_projects
    error_message = "Enable public projects before mapping the domain."
  }
}

resource "aws_acm_certificate" "projects" {
  count             = var.enable_public_projects ? 1 : 0
  domain_name       = "*.${local.projects_domain}"
  validation_method = "DNS"
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "projects" {
  count                   = var.map_public_projects ? 1 : 0
  certificate_arn         = aws_acm_certificate.projects[0].arn
  validation_record_fqdns = [for option in aws_acm_certificate.projects[0].domain_validation_options : option.resource_record_name]
}

resource "aws_apigatewayv2_domain_name" "projects" {
  count       = var.map_public_projects ? 1 : 0
  domain_name = "*.${local.projects_domain}"
  domain_name_configuration {
    certificate_arn = aws_acm_certificate_validation.projects[0].certificate_arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
}

resource "aws_apigatewayv2_api_mapping" "projects" {
  count       = var.map_public_projects ? 1 : 0
  api_id      = aws_apigatewayv2_api.phm.id
  domain_name = aws_apigatewayv2_domain_name.projects[0].id
  stage       = aws_apigatewayv2_stage.phm.id
}

output "project_certificate_dns_records" {
  value = try(aws_acm_certificate.projects[0].domain_validation_options, null)
}

output "project_gateway_dns_target" {
  value = try(aws_apigatewayv2_domain_name.projects[0].domain_name_configuration[0].target_domain_name, null)
}
