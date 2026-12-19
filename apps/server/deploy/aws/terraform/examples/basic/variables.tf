variable "region" {
  description = "AWS region to deploy into."
  type        = string
  default     = "eu-west-1"
}

variable "zone_name" {
  description = "An existing Route 53 public hosted zone, e.g. example.com."
  type        = string
}

variable "subdomain" {
  description = "Last Light is served at <subdomain>.<zone_name>."
  type        = string
  default     = "lastlight"
}

variable "overlay_repo_owner" {
  description = "GitHub owner (user or organisation) of the overlay repository that deploys this instance."
  type        = string
}

variable "overlay_repo_name" {
  description = "Name of the overlay repository."
  type        = string
}

# The deploy role trusts GitHub's immutable-id OIDC subject, so it needs both numeric ids:
#   gh api repos/<owner>/<repo> --jq '.owner.id, .id'
variable "overlay_repo_owner_id" {
  description = "Numeric id of the overlay repository's owner (the first line of the gh command above)."
  type        = string
}

variable "overlay_repo_id" {
  description = "Numeric id of the overlay repository (the second line of the gh command above)."
  type        = string
}

variable "alarm_topic_arn" {
  description = "SNS topic for the alarms. null: no notifications (the instance still self-recovers)."
  type        = string
  default     = null
}
