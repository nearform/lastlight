# Last Light in an existing VPC, with a certificate you already have and DNS you manage elsewhere
# (no Route 53). After the apply, point the hostname at the `dns_target` output with a CNAME.
# See apps/server/deploy/aws/README.md.

terraform {
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = var.region
}

provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
}

module "lastlight" {
  source = "../../modules/lastlight-ec2"

  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  hostname        = var.hostname
  certificate_arn = var.certificate_arn

  vpc = {
    vpc_id             = var.vpc_id
    public_subnet_ids  = var.public_subnet_ids
    private_subnet_ids = var.private_subnet_ids
  }

  instance_type  = "r7i.xlarge"
  data_volume_gb = 200

  deploy = {
    github = {
      owner    = var.overlay_repo_owner
      repo     = var.overlay_repo_name
      owner_id = var.overlay_repo_owner_id
      repo_id  = var.overlay_repo_id
    }
  }
}
