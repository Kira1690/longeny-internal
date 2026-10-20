# ── CloudWatch log groups — one per service ──
resource "aws_cloudwatch_log_group" "services" {
  for_each = toset(local.services)

  name              = "/ecs/${local.name_prefix}/${each.value}"
  retention_in_days = var.environment == "prod" ? 30 : 7

  tags = {
    Name    = "${local.name_prefix}-${each.value}-logs"
    Service = each.value
  }
}
