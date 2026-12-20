variable "name" {
  description = "Name for every resource (security groups, ALB, instance, roles). Lowercase letters, digits and hyphens."
  type        = string
  default     = "lastlight"

  validation {
    # The ALB and its target group allow 32 characters; "-tg" is appended to the latter.
    condition     = can(regex("^[a-z][a-z0-9-]{0,27}$", var.name))
    error_message = "name must start with a letter, use only a-z, 0-9 and '-', and be at most 28 characters."
  }
}

variable "hostname" {
  description = "Public hostname Last Light is served on, e.g. lastlight.example.com."
  type        = string
}

variable "zone_id" {
  description = <<-EOT
    Route 53 hosted zone for the hostname. When set, the module creates the A/AAAA alias records and
    DNS-validates the certificates it creates. null: create the DNS record yourself, pointing at the
    `dns_target` output, and pass certificate_arn (plus cloudfront.certificate_arn when CloudFront is on).
  EOT
  type        = string
  default     = null
}

variable "certificate_arn" {
  description = "ACM certificate for the ALB, in the ALB's region, covering the hostname. null: the module creates one (needs zone_id)."
  type        = string
  default     = null
}

# -----------------------------------------------------------------------------
# Network
# -----------------------------------------------------------------------------

variable "vpc" {
  description = <<-EOT
    An existing VPC to deploy into. null (the default): the module creates one, with a public and a
    private subnet in each of two availability zones and one NAT gateway.

    Bring your own: the public subnets (at least two, in different AZs) need a route to an internet
    gateway; the private subnets need outbound internet through NAT. The instance goes in the first
    private subnet.
  EOT
  type = object({
    vpc_id             = string
    public_subnet_ids  = list(string)
    private_subnet_ids = list(string)
  })
  default = null

  validation {
    condition     = var.vpc == null ? true : (length(var.vpc.public_subnet_ids) >= 2 && length(var.vpc.private_subnet_ids) >= 1)
    error_message = "vpc needs at least two public subnets (the ALB) and one private subnet (the instance)."
  }
}

variable "vpc_cidr" {
  description = "CIDR of the VPC the module creates. Ignored with var.vpc."
  type        = string
  default     = "10.40.0.0/16"
}

variable "availability_zones" {
  description = "Two availability zones for the VPC the module creates. null: the region's first two. Ignored with var.vpc."
  type        = list(string)
  default     = null

  validation {
    condition     = var.availability_zones == null ? true : length(var.availability_zones) == 2
    error_message = "availability_zones takes exactly two zones."
  }
}

variable "alb_ingress_cidrs" {
  description = "IPv4 ranges allowed to reach the ALB on 80 and 443. Ignored when CloudFront is on: only CloudFront may reach the ALB then."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "alb_idle_timeout" {
  description = "Seconds the ALB keeps an idle connection open. The dashboard holds server-sent event streams open, so keep it well above 60."
  type        = number
  default     = 300
}

# -----------------------------------------------------------------------------
# The instance
# -----------------------------------------------------------------------------

variable "instance_type" {
  description = <<-EOT
    EC2 instance type. x86_64 only: the user data installs amd64 packages and the AMI is amd64.
    Each sandboxed run may take up to 8 GB and a PR review fans out to several at once; see the
    README for sizing.
  EOT
  type        = string
  default     = "m7i.xlarge"
}

variable "root_volume_gb" {
  description = "Root volume size in GiB (the OS and the swap file)."
  type        = number
  default     = 40
}

variable "data_volume_gb" {
  description = "Data volume size in GiB. Holds /var/lib/docker, /var/lib/containerd and /home: every image, container and docker volume, and the service user's checkout."
  type        = number
  default     = 150
}

variable "swap_gb" {
  description = "Swap file on the root volume, in GiB. 0 for none."
  type        = number
  default     = 8
}

variable "service_user" {
  description = "Unprivileged OS user that runs Last Light. Created by the user data, in the docker group."
  type        = string
  default     = "lastlight"

  validation {
    # Interpolated into the root user-data script and the deploy command.
    condition     = can(regex("^[a-z_][a-z0-9_-]{0,31}$", var.service_user))
    error_message = "service_user must be a plain Linux user name: lowercase letters, digits, '_' and '-'."
  }
}

variable "port" {
  description = "Port the ALB reaches the instance on. Publish the agent on it in the overlay's docker-compose.override.yml."
  type        = number
  default     = 3001
}

variable "health_path" {
  description = "Path the ALB health check requests; it must answer 200 without signing in."
  type        = string
  default     = "/health"
}

variable "root_redirect_path" {
  description = "If set, the ALB answers GET / with a 302 to this path. null: / goes to the instance."
  type        = string
  default     = "/admin/"
}

variable "disable_api_termination" {
  description = "Termination protection on the instance. Turn it off (and apply) before replacing or destroying the instance."
  type        = bool
  default     = true
}

# -----------------------------------------------------------------------------
# Edge, monitoring, backup
# -----------------------------------------------------------------------------

variable "cloudfront" {
  description = <<-EOT
    An optional CloudFront distribution in front of the ALB: uncached, with every header, cookie and
    query string passed through. When enabled, the ALB only accepts requests from CloudFront's
    origin-facing ranges that carry a secret header. certificate_arn: a us-east-1 certificate for the
    hostname; null creates one through the aws.us_east_1 provider (needs zone_id).
  EOT
  type = object({
    enabled             = optional(bool, false)
    certificate_arn     = optional(string)
    price_class         = optional(string, "PriceClass_100")
    origin_read_timeout = optional(number, 60)
  })
  default  = {}
  nullable = false
}

variable "alarm_topic_arn" {
  description = "SNS topic the CloudWatch alarms notify. null: the alarms still recover and reboot the instance, but notify nobody."
  type        = string
  default     = null
}

variable "backup" {
  description = "AWS Backup of the data volume: a vault, a plan and a selection of that volume. schedule is a cron expression in UTC."
  type = object({
    enabled        = optional(bool, true)
    schedule       = optional(string, "cron(0 3 * * ? *)")
    retention_days = optional(number, 14)
  })
  default  = {}
  nullable = false
}

# -----------------------------------------------------------------------------
# Deploys from the overlay repository
# -----------------------------------------------------------------------------

variable "deploy" {
  description = <<-EOT
    Push-to-deploy from the overlay repository's GitHub Actions workflow: an SSM document that runs
    `command` on the instance with one parameter, `mode` (one of `modes`), and an OIDC role that may
    only run that document on this instance. null: no deploy role.

    By default (subject = "immutable") the role trusts GitHub's immutable-id subject,
    `repo:<owner>@<owner_id>/<repo>@<repo_id>:environment:<environment>`, which a deleted or renamed
    repository's new owner cannot reproduce; owner_id and repo_id are then required
    (`gh api repos/<owner>/<repo> --jq '.owner.id, .id'`). It only matches once the repository's OIDC
    subject claim uses immutable ids (see the README). subject = "name" opts in to the name-based
    subject `repo:<owner>/<repo>:environment:<environment>`, for a repository that can't turn
    immutable ids on; it follows the repository's name.

    command runs as root; {{ mode }} is substituted by SSM. null: the overlay template's ci-deploy.sh
    in the service user's home directory, run as that user.
  EOT
  type = object({
    github = object({
      owner       = string
      repo        = string
      environment = optional(string, "production")
      owner_id    = optional(string)
      repo_id     = optional(string)
      subject     = optional(string, "immutable")
    })
    command = optional(string)
    modes   = optional(list(string), ["fast", "full"])
  })
  default = null

  validation {
    condition     = var.deploy == null ? true : contains(["immutable", "name"], var.deploy.github.subject)
    error_message = "deploy.github.subject must be \"immutable\" (the default) or \"name\"."
  }

  validation {
    condition = var.deploy == null ? true : (
      var.deploy.github.subject != "immutable" ? true : (
        var.deploy.github.owner_id != null && var.deploy.github.repo_id != null
      )
    )
    error_message = "deploy.github.owner_id and repo_id are required for the default immutable-id subject (gh api repos/<owner>/<repo> --jq '.owner.id, .id'). Set deploy.github.subject = \"name\" to trust the name-based subject instead."
  }
}

variable "create_github_oidc_provider" {
  description = <<-EOT
    Create the account's GitHub Actions OIDC provider (token.actions.githubusercontent.com). An
    account holds only one, so the default looks up an existing one; set true in an account that has
    none. Only used with var.deploy.
  EOT
  type        = bool
  default     = false
}
