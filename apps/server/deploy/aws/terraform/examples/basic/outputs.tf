output "url" {
  description = "Where Last Light is served."
  value       = module.lastlight.url
}

output "instance_id" {
  description = "The instance: aws ssm start-session --target <this>."
  value       = module.lastlight.instance_id
}

output "nat_public_ip" {
  description = "The instance's outbound IP."
  value       = module.lastlight.nat_public_ip
}

output "overlay_repo_variables" {
  description = "Set these as GitHub Actions variables on the overlay repository."
  value = {
    AWS_DEPLOY_ROLE_ARN = module.lastlight.deploy.role_arn
    AWS_DEPLOY_DOCUMENT = module.lastlight.deploy.document
    AWS_DEPLOY_INSTANCE = module.lastlight.deploy.instance_id
    AWS_REGION          = module.lastlight.deploy.region
  }
}
