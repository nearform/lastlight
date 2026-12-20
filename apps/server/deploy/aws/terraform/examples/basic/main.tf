# Last Light on AWS: a new VPC, its own ALB with a certificate validated in a Route 53 zone, and
# push-to-deploy from the overlay repository. Copy this directory into your own infrastructure
# repository, point `source` at the module (a git URL, or a vendored copy), and fill in the
# variables. See apps/server/deploy/aws/README.md.

terraform {
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  # Keep state somewhere shared and durable, not on a laptop. For example:
  # backend "s3" {
  #   bucket       = "my-terraform-state"
  #   key          = "lastlight/terraform.tfstate"
  #   region       = "eu-west-1"
  #   use_lockfile = true
  # }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = { Service = "lastlight" }
  }
}

# Only used for a CloudFront certificate (CloudFront requires us-east-1). Nothing is created
# through it while CloudFront is off, but the module needs it passed either way.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = { Service = "lastlight" }
  }
}

data "aws_route53_zone" "this" {
  name = var.zone_name
}

module "lastlight" {
  # In your own repository:
  #   source = "git::https://github.com/nearform/lastlight.git//apps/server/deploy/aws/terraform/modules/lastlight-ec2?ref=vX.Y.Z"
  source = "../../modules/lastlight-ec2"

  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  hostname = "${var.subdomain}.${data.aws_route53_zone.this.name}"
  zone_id  = data.aws_route53_zone.this.zone_id

  alarm_topic_arn = var.alarm_topic_arn

  deploy = {
    github = {
      owner    = var.overlay_repo_owner
      repo     = var.overlay_repo_name
      owner_id = var.overlay_repo_owner_id
      repo_id  = var.overlay_repo_id
    }
  }
}
