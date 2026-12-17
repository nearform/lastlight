output "dns_target" {
  description = "Point the hostname here (CNAME)."
  value       = module.lastlight.dns_target
}

output "deploy" {
  description = "The overlay repository's AWS_DEPLOY_* variables."
  value       = module.lastlight.deploy
}
