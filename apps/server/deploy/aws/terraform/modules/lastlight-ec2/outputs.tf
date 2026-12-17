output "url" {
  description = "Where Last Light is served."
  value       = "https://${var.hostname}"
}

output "instance_id" {
  description = "EC2 instance id: the target for Session Manager and SSH."
  value       = aws_instance.this.id
}

output "data_volume_id" {
  description = "The data volume (Docker's data, /home)."
  value       = aws_ebs_volume.data.id
}

output "dns_target" {
  description = "What the hostname must resolve to: CloudFront's domain when it is on, else the ALB's. The module creates the record itself when zone_id is set."
  value       = local.dns_target_name
}

output "alb_dns_name" {
  description = "The ALB's DNS name."
  value       = aws_lb.this.dns_name
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution id, or null when CloudFront is off."
  value       = local.cloudfront_enabled ? aws_cloudfront_distribution.this[0].id : null
}

output "vpc_id" {
  description = "The VPC: the one the module created, or var.vpc's."
  value       = local.vpc_id
}

output "nat_public_ip" {
  description = "The NAT gateway's public IP, the instance's outbound address (for allowlists). null with var.vpc."
  value       = local.create_vpc ? aws_eip.nat[0].public_ip : null
}

output "instance_security_group_id" {
  description = "The instance's security group."
  value       = aws_security_group.instance.id
}

output "deploy" {
  description = "The overlay repository's settings: its AWS_DEPLOY_ROLE_ARN, AWS_DEPLOY_DOCUMENT, AWS_DEPLOY_INSTANCE and AWS_REGION variables. null without var.deploy."
  value = local.deploy_enabled ? {
    role_arn    = aws_iam_role.deploy[0].arn
    document    = aws_ssm_document.deploy[0].name
    instance_id = aws_instance.this.id
    region      = data.aws_region.current.region
  } : null
}

output "alarm_arns" {
  description = "The CloudWatch alarms."
  value       = [for a in aws_cloudwatch_metric_alarm.this : a.arn]
}
