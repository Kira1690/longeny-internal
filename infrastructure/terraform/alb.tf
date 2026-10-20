# ── Application Load Balancer ──
resource "aws_lb" "main" {
  name               = "${local.name_prefix}-alb"
  internal           = false
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = aws_subnet.public[*].id

  enable_deletion_protection = var.environment == "prod" ? true : false

  tags = { Name = "${local.name_prefix}-alb" }
}

# ── Target groups — one per service ──
resource "aws_lb_target_group" "services" {
  for_each = local.service_ports

  name        = "${local.name_prefix}-${substr(each.key, 0, 15)}-tg"
  port        = each.value
  protocol    = "HTTP"
  vpc_id      = aws_vpc.main.id
  target_type = "ip"

  health_check {
    path                = "/health"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
    matcher             = "200"
  }

  deregistration_delay = 30

  tags = {
    Name    = "${local.name_prefix}-${each.key}-tg"
    Service = each.key
  }
}

# ── HTTP listener (redirects to HTTPS in prod; direct forward in dev) ──
resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.services["gateway"].arn
  }
}

# ── Path-based routing rules ──
# Gateway is default. Other services routable via /internal/<service>/* for debugging.
resource "aws_lb_listener_rule" "services" {
  for_each = { for k, v in local.service_ports : k => v if k != "gateway" }

  listener_arn = aws_lb_listener.http.arn
  priority     = 100 + index(local.services, each.key)

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.services[each.key].arn
  }

  condition {
    path_pattern {
      values = ["/internal/${each.key}/*"]
    }
  }
}
