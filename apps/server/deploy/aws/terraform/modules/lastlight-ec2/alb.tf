# The ALB: internet-facing in the public subnets, TLS on 443 (HTTP 80 redirects to it), forwarding to
# the instance's port. With CloudFront on (edge.tf), only CloudFront's origin-facing ranges may reach
# it, and only requests carrying the secret X-Origin-Verify header are forwarded; anything else gets
# a 403.

locals {
  cloudfront_enabled = var.cloudfront.enabled
  create_alb_cert    = var.certificate_arn == null
  alb_cert_arn       = local.create_alb_cert ? aws_acm_certificate_validation.alb[0].certificate_arn : var.certificate_arn
}

# -----------------------------------------------------------------------------
# Certificate: the caller's, or one DNS-validated in the Route 53 zone.
# -----------------------------------------------------------------------------

resource "aws_acm_certificate" "alb" {
  count = local.create_alb_cert ? 1 : 0

  domain_name       = var.hostname
  validation_method = "DNS"
  tags              = { Name = var.name }

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = var.zone_id != null
      error_message = "The module can only create the ALB certificate with a Route 53 zone: set zone_id, or pass certificate_arn."
    }
  }
}

# Keyed on the hostname, which is known at plan time; the record itself is only known after the
# certificate is created.
resource "aws_route53_record" "alb_cert_validation" {
  for_each = local.create_alb_cert ? toset([var.hostname]) : toset([])

  zone_id         = var.zone_id
  name            = one([for o in aws_acm_certificate.alb[0].domain_validation_options : o.resource_record_name if o.domain_name == each.key])
  type            = one([for o in aws_acm_certificate.alb[0].domain_validation_options : o.resource_record_type if o.domain_name == each.key])
  records         = [one([for o in aws_acm_certificate.alb[0].domain_validation_options : o.resource_record_value if o.domain_name == each.key])]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "alb" {
  count = local.create_alb_cert ? 1 : 0

  certificate_arn         = aws_acm_certificate.alb[0].arn
  validation_record_fqdns = [for r in aws_route53_record.alb_cert_validation : r.fqdn]
}

# -----------------------------------------------------------------------------
# Security group: 80/443 in (from anywhere, or from CloudFront only), the instance port out.
# -----------------------------------------------------------------------------

resource "aws_security_group" "alb" {
  name        = "${var.name}-alb"
  description = "${var.name} ALB: HTTPS in, the instance port out"
  vpc_id      = local.vpc_id
  tags        = { Name = "${var.name}-alb" }
}

data "aws_ec2_managed_prefix_list" "cloudfront" {
  count = local.cloudfront_enabled ? 1 : 0

  name = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_vpc_security_group_ingress_rule" "alb_cloudfront" {
  count = local.cloudfront_enabled ? 1 : 0

  security_group_id = aws_security_group.alb.id
  description       = "HTTPS from CloudFront"
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  for_each = local.cloudfront_enabled ? toset([]) : toset(var.alb_ingress_cidrs)

  security_group_id = aws_security_group.alb.id
  description       = "HTTPS"
  cidr_ipv4         = each.value
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  for_each = local.cloudfront_enabled ? toset([]) : toset(var.alb_ingress_cidrs)

  security_group_id = aws_security_group.alb.id
  description       = "HTTP, redirected to HTTPS"
  cidr_ipv4         = each.value
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
}

resource "aws_vpc_security_group_egress_rule" "alb_to_instance" {
  security_group_id            = aws_security_group.alb.id
  description                  = "To the instance"
  referenced_security_group_id = aws_security_group.instance.id
  ip_protocol                  = "tcp"
  from_port                    = var.port
  to_port                      = var.port
}

# -----------------------------------------------------------------------------
# The load balancer, its target group and listeners.
# -----------------------------------------------------------------------------

resource "aws_lb" "this" {
  name               = var.name
  load_balancer_type = "application"
  internal           = false
  subnets            = local.public_subnet_ids
  security_groups    = [aws_security_group.alb.id]

  idle_timeout               = var.alb_idle_timeout
  drop_invalid_header_fields = true

  tags = { Name = var.name }
}

resource "aws_lb_target_group" "this" {
  name                 = "${var.name}-tg"
  vpc_id               = local.vpc_id
  target_type          = "instance"
  protocol             = "HTTP"
  port                 = var.port
  deregistration_delay = 15

  health_check {
    path                = var.health_path
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_target_group_attachment" "this" {
  target_group_arn = aws_lb_target_group.this.arn
  target_id        = aws_instance.this.id
  port             = var.port
}

resource "aws_lb_listener" "http" {
  count = local.cloudfront_enabled ? 0 : 1

  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"

    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = local.alb_cert_arn

  # Without CloudFront everything goes to the instance. With it, only requests that carry the secret
  # header (the rule below) do; anything else that reaches the ALB is refused.
  default_action {
    type             = local.cloudfront_enabled ? "fixed-response" : "forward"
    target_group_arn = local.cloudfront_enabled ? null : aws_lb_target_group.this.arn

    dynamic "fixed_response" {
      for_each = local.cloudfront_enabled ? [1] : []

      content {
        content_type = "text/plain"
        message_body = "Forbidden"
        status_code  = "403"
      }
    }
  }
}

resource "aws_lb_listener_rule" "root_redirect" {
  count = var.root_redirect_path == null ? 0 : 1

  listener_arn = aws_lb_listener.https.arn
  priority     = 10

  action {
    type = "redirect"

    redirect {
      path        = var.root_redirect_path
      port        = "443"
      protocol    = "HTTPS"
      query       = "#{query}"
      status_code = "HTTP_302"
    }
  }

  condition {
    path_pattern {
      values = ["/"]
    }
  }

  dynamic "condition" {
    for_each = local.cloudfront_enabled ? [1] : []

    content {
      http_header {
        http_header_name = "X-Origin-Verify"
        values           = [random_password.origin_verify[0].result]
      }
    }
  }
}

resource "aws_lb_listener_rule" "from_cloudfront" {
  count = local.cloudfront_enabled ? 1 : 0

  listener_arn = aws_lb_listener.https.arn
  priority     = 20

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this.arn
  }

  condition {
    http_header {
      http_header_name = "X-Origin-Verify"
      values           = [random_password.origin_verify[0].result]
    }
  }
}
