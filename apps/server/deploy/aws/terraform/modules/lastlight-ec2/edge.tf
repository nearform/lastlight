# Optional CloudFront in front of the ALB (var.cloudfront.enabled): one origin, uncached, with every
# header, cookie and query string passed through. The viewer's Host header reaches the ALB, which is
# what lets CloudFront validate the ALB's certificate for the hostname. Off by default: the ALB alone
# serves HTTPS, and CloudFront mostly adds HTTP/3 and edge TLS.
#
# And the DNS records: an alias to CloudFront when it is on, else to the ALB, when zone_id is set.

locals {
  cache_policy_caching_disabled    = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # Managed-CachingDisabled
  origin_request_policy_all_viewer = "216adef6-5c7f-47e4-b989-5492eafa07d3" # Managed-AllViewer
  cloudfront_hosted_zone_id        = "Z2FDTNDATAQYW2"

  create_cloudfront_cert = local.cloudfront_enabled && var.cloudfront.certificate_arn == null
  cloudfront_cert_arn = !local.cloudfront_enabled ? null : (
    local.create_cloudfront_cert ? aws_acm_certificate_validation.cloudfront[0].certificate_arn : var.cloudfront.certificate_arn
  )
}

# The secret header CloudFront adds and the ALB requires (alb.tf).
resource "random_password" "origin_verify" {
  count = local.cloudfront_enabled ? 1 : 0

  length  = 48
  special = false
}

resource "aws_acm_certificate" "cloudfront" {
  count    = local.create_cloudfront_cert ? 1 : 0
  provider = aws.us_east_1

  domain_name       = var.hostname
  validation_method = "DNS"
  tags              = { Name = "${var.name}-cloudfront" }

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = var.zone_id != null
      error_message = "The module can only create the CloudFront certificate with a Route 53 zone: set zone_id, or pass cloudfront.certificate_arn (a us-east-1 certificate)."
    }
  }
}

# The same name and value as the ALB certificate's validation record when both exist (ACM derives
# it from the domain and the account), hence allow_overwrite.
resource "aws_route53_record" "cloudfront_cert_validation" {
  for_each = local.create_cloudfront_cert ? toset([var.hostname]) : toset([])

  zone_id         = var.zone_id
  name            = one([for o in aws_acm_certificate.cloudfront[0].domain_validation_options : o.resource_record_name if o.domain_name == each.key])
  type            = one([for o in aws_acm_certificate.cloudfront[0].domain_validation_options : o.resource_record_type if o.domain_name == each.key])
  records         = [one([for o in aws_acm_certificate.cloudfront[0].domain_validation_options : o.resource_record_value if o.domain_name == each.key])]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "cloudfront" {
  count    = local.create_cloudfront_cert ? 1 : 0
  provider = aws.us_east_1

  certificate_arn         = aws_acm_certificate.cloudfront[0].arn
  validation_record_fqdns = [for r in aws_route53_record.cloudfront_cert_validation : r.fqdn]
}

resource "aws_cloudfront_distribution" "this" {
  count = local.cloudfront_enabled ? 1 : 0

  enabled         = true
  comment         = var.name
  aliases         = [var.hostname]
  http_version    = "http2and3"
  is_ipv6_enabled = true
  price_class     = var.cloudfront.price_class

  origin {
    origin_id   = "alb"
    domain_name = aws_lb.this.dns_name

    custom_origin_config {
      http_port                = 80
      https_port               = 443
      origin_protocol_policy   = "https-only"
      origin_ssl_protocols     = ["TLSv1.2"]
      origin_read_timeout      = var.cloudfront.origin_read_timeout
      origin_keepalive_timeout = 5
    }

    custom_header {
      name  = "X-Origin-Verify"
      value = random_password.origin_verify[0].result
    }
  }

  default_cache_behavior {
    target_origin_id         = "alb"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = local.cache_policy_caching_disabled
    origin_request_policy_id = local.origin_request_policy_all_viewer
    compress                 = true
  }

  viewer_certificate {
    acm_certificate_arn      = local.cloudfront_cert_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }
}

# -----------------------------------------------------------------------------
# DNS: the hostname aliased to CloudFront, or to the ALB.
# -----------------------------------------------------------------------------

locals {
  dns_target_name = local.cloudfront_enabled ? aws_cloudfront_distribution.this[0].domain_name : aws_lb.this.dns_name
  dns_target_zone = local.cloudfront_enabled ? local.cloudfront_hosted_zone_id : aws_lb.this.zone_id

  # The ALB is IPv4 only, so AAAA only behind CloudFront.
  dns_record_types = var.zone_id == null ? [] : (local.cloudfront_enabled ? ["A", "AAAA"] : ["A"])
}

resource "aws_route53_record" "this" {
  for_each = toset(local.dns_record_types)

  zone_id = var.zone_id
  name    = var.hostname
  type    = each.key

  alias {
    name                   = local.dns_target_name
    zone_id                = local.dns_target_zone
    evaluate_target_health = false
  }
}
