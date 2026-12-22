# terraform test against a mocked AWS provider: no credentials, no account, nothing created.
#   cd apps/server/deploy/aws/terraform/modules/lastlight-ec2
#   terraform init -backend=false && terraform test
# The runs use `command = apply`: the mock fills computed values in only on apply, and several
# assertions read them (ARNs, policies, the user data). The provider validates ARN arguments even
# under a mock, so every resource whose ARN another resource takes gets an ARN-shaped default.
# Run it with a recent Terraform (CI uses 1.16): 1.11 passes every run but then refuses to tear
# down the mocked data volume, because it honours prevent_destroy even under a mock.

mock_provider "aws" {
  mock_resource "aws_lb" {
    defaults = {
      arn        = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/app/lastlight/0123456789abcdef"
      arn_suffix = "app/lastlight/0123456789abcdef"
      dns_name   = "lastlight-123.eu-west-1.elb.amazonaws.com"
      zone_id    = "Z32O12XQLNTSW2"
    }
  }

  mock_resource "aws_lb_target_group" {
    defaults = {
      arn        = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/lastlight-tg/0123456789abcdef"
      arn_suffix = "targetgroup/lastlight-tg/0123456789abcdef"
    }
  }

  mock_resource "aws_lb_listener" {
    defaults = {
      arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:listener/app/lastlight/0123456789abcdef/0123456789abcdef"
    }
  }

  mock_resource "aws_acm_certificate_validation" {
    defaults = {
      certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::123456789012:role/lastlight-mock"
    }
  }

  mock_resource "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    }
  }

  mock_data "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    }
  }

  mock_resource "aws_ebs_volume" {
    defaults = {
      id  = "vol-0123456789abcdef0"
      arn = "arn:aws:ec2:eu-west-1:123456789012:volume/vol-0123456789abcdef0"
    }
  }

  mock_resource "aws_instance" {
    defaults = {
      id  = "i-0123456789abcdef0"
      arn = "arn:aws:ec2:eu-west-1:123456789012:instance/i-0123456789abcdef0"
    }
  }

  mock_resource "aws_ssm_document" {
    defaults = {
      arn = "arn:aws:ssm:eu-west-1:123456789012:document/lastlight-deploy"
    }
  }

  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      domain_name = "d111111abcdef8.cloudfront.net"
    }
  }

  mock_data "aws_ec2_managed_prefix_list" {
    defaults = {
      id = "pl-3b927c52"
    }
  }

  mock_data "aws_availability_zones" {
    defaults = {
      names = ["eu-west-1a", "eu-west-1b", "eu-west-1c"]
    }
  }

  mock_data "aws_subnet" {
    defaults = {
      availability_zone = "eu-west-1b"
    }
  }

  mock_data "aws_region" {
    defaults = {
      region = "eu-west-1"
    }
  }

  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:eu-west-1:123456789012:certificate/00000000-0000-0000-0000-000000000001"
      domain_validation_options = [{
        domain_name           = "lastlight.example.com"
        resource_record_name  = "_abc.lastlight.example.com."
        resource_record_type  = "CNAME"
        resource_record_value = "_def.acm-validations.aws."
      }]
    }
  }
}

mock_provider "aws" {
  alias = "us_east_1"

  mock_resource "aws_acm_certificate_validation" {
    defaults = {
      certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    }
  }

  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:eu-west-1:123456789012:certificate/00000000-0000-0000-0000-000000000001"
      domain_validation_options = [{
        domain_name           = "lastlight.example.com"
        resource_record_name  = "_abc.lastlight.example.com."
        resource_record_type  = "CNAME"
        resource_record_value = "_def.acm-validations.aws."
      }]
    }
  }
}

mock_provider "random" {}

variables {
  hostname = "lastlight.example.com"
  zone_id  = "Z0000000000EXAMPLE"
}

run "new_vpc_by_default" {
  command = apply

  assert {
    condition     = length(aws_vpc.this) == 1 && length(aws_subnet.public) == 2 && length(aws_subnet.private) == 2
    error_message = "With no var.vpc the module creates a VPC with two public and two private subnets."
  }

  assert {
    condition     = length(aws_nat_gateway.this) == 1
    error_message = "One NAT gateway."
  }

  assert {
    condition     = aws_instance.this.subnet_id == aws_subnet.private[0].id
    error_message = "The instance goes in the first private subnet."
  }

  assert {
    condition     = aws_ebs_volume.data.availability_zone == "eu-west-1a"
    error_message = "The data volume is in the instance's AZ (the first of the region's)."
  }
}

run "instance_hardening" {
  command = apply

  assert {
    condition     = aws_instance.this.associate_public_ip_address == false
    error_message = "The instance has no public IP."
  }

  assert {
    condition     = aws_instance.this.metadata_options[0].http_tokens == "required" && aws_instance.this.metadata_options[0].http_put_response_hop_limit == 1
    error_message = "IMDSv2 only, hop limit 1: containers must not reach the instance role."
  }

  assert {
    condition     = aws_ebs_volume.data.encrypted && aws_instance.this.root_block_device[0].encrypted
    error_message = "Both volumes are encrypted."
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.instance_from_alb.referenced_security_group_id == aws_security_group.alb.id && aws_vpc_security_group_ingress_rule.instance_from_alb.from_port == 3001
    error_message = "The instance accepts only the service port, only from the ALB."
  }

  assert {
    condition     = strcontains(aws_instance.this.user_data, "/var/log/lastlight-user-data.log") && strcontains(aws_instance.this.user_data, "useradd --create-home --shell /bin/bash lastlight")
    error_message = "The user data logs to lastlight-user-data.log and creates the service user."
  }
}

run "bring_your_own_vpc" {
  command = apply

  variables {
    vpc = {
      vpc_id             = "vpc-0123"
      public_subnet_ids  = ["subnet-pub-a", "subnet-pub-b"]
      private_subnet_ids = ["subnet-priv-b"]
    }
  }

  assert {
    condition     = length(aws_vpc.this) == 0 && length(aws_nat_gateway.this) == 0 && length(aws_subnet.public) == 0
    error_message = "With var.vpc the module creates no network."
  }

  assert {
    condition     = aws_instance.this.subnet_id == "subnet-priv-b" && aws_lb.this.subnets == toset(["subnet-pub-a", "subnet-pub-b"])
    error_message = "The instance and the ALB use the given subnets."
  }

  assert {
    condition     = aws_ebs_volume.data.availability_zone == "eu-west-1b"
    error_message = "The data volume follows the given private subnet's AZ."
  }

  assert {
    condition     = output.nat_public_ip == null
    error_message = "No NAT IP to report for a VPC the module did not create."
  }
}

run "alb_without_cloudfront" {
  command = apply

  assert {
    condition     = length(aws_cloudfront_distribution.this) == 0 && length(random_password.origin_verify) == 0 && length(aws_acm_certificate.cloudfront) == 0
    error_message = "CloudFront is off by default."
  }

  assert {
    condition     = aws_lb_listener.https.default_action[0].type == "forward" && length(aws_lb_listener.http) == 1
    error_message = "Without CloudFront the ALB forwards everything on 443 and redirects 80."
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.alb_https) == 1 && length(aws_vpc_security_group_ingress_rule.alb_cloudfront) == 0
    error_message = "The ALB is open on 443 to alb_ingress_cidrs."
  }

  assert {
    condition     = length(aws_acm_certificate.alb) == 1 && length(aws_route53_record.alb_cert_validation) == 1
    error_message = "With zone_id and no certificate_arn the module creates and validates the certificate."
  }

  assert {
    condition     = keys(aws_route53_record.this) == ["A"]
    error_message = "An A alias to the ALB (no AAAA: the ALB is IPv4 only)."
  }

  assert {
    condition     = aws_lb_listener_rule.root_redirect[0].action[0].redirect[0].path == "/admin/"
    error_message = "/ redirects to /admin/ by default."
  }
}

run "cloudfront_enabled" {
  command = apply

  variables {
    cloudfront = { enabled = true }
  }

  assert {
    condition     = length(aws_cloudfront_distribution.this) == 1 && length(aws_acm_certificate.cloudfront) == 1
    error_message = "CloudFront and its us-east-1 certificate are created."
  }

  assert {
    condition     = aws_lb_listener.https.default_action[0].type == "fixed-response" && length(aws_lb_listener.http) == 0
    error_message = "Behind CloudFront the ALB refuses requests without the origin header and has no port 80."
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.alb_cloudfront) == 1 && length(aws_vpc_security_group_ingress_rule.alb_https) == 0
    error_message = "Behind CloudFront only CloudFront's prefix list reaches the ALB."
  }

  assert {
    condition     = contains(flatten([for c in aws_lb_listener_rule.from_cloudfront[0].condition : [for h in c.http_header : h.values if h.http_header_name == "X-Origin-Verify"]]), random_password.origin_verify[0].result)
    error_message = "The forward rule requires the secret origin header."
  }

  assert {
    condition     = toset(keys(aws_route53_record.this)) == toset(["A", "AAAA"])
    error_message = "A and AAAA aliases to CloudFront."
  }
}

run "own_certificate_no_zone" {
  command = apply

  variables {
    zone_id         = null
    certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/abc"
  }

  assert {
    condition     = length(aws_acm_certificate.alb) == 0 && length(aws_route53_record.this) == 0
    error_message = "With a certificate and no zone the module creates neither a certificate nor DNS records."
  }

  assert {
    condition     = aws_lb_listener.https.certificate_arn == "arn:aws:acm:eu-west-1:123456789012:certificate/abc"
    error_message = "The ALB uses the given certificate."
  }
}

run "certificate_needs_zone" {
  command = plan

  variables {
    zone_id = null
  }

  expect_failures = [aws_acm_certificate.alb]
}

run "no_deploy_role_by_default" {
  command = apply

  assert {
    condition     = length(aws_iam_role.deploy) == 0 && length(aws_ssm_document.deploy) == 0 && output.deploy == null
    error_message = "No deploy role or document without var.deploy."
  }
}

run "deploy_role" {
  command = apply

  variables {
    deploy = {
      github = { owner = "my-org", owner_id = "111", repo = "lastlight-instance", repo_id = "222" }
    }
  }

  assert {
    condition     = length(aws_iam_role.deploy) == 1 && length(aws_iam_openid_connect_provider.github) == 0
    error_message = "The deploy role is created; the OIDC provider is looked up, not created, by default."
  }

  assert {
    condition = toset(jsondecode(aws_iam_role.deploy[0].assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"]) == toset([
      "repo:my-org@111/lastlight-instance@222:environment:production",
      "repo:my-org@111/lastlight-instance@222:environment:Production",
    ])
    error_message = "By default the role trusts the immutable-id subject of the overlay repository's production environment only."
  }

  assert {
    condition     = strcontains(aws_ssm_document.deploy[0].content, "sudo -u lastlight -H /home/lastlight/ci-deploy.sh {{ mode }}")
    error_message = "The document runs ci-deploy.sh as the service user."
  }

  assert {
    condition     = jsondecode(aws_ssm_document.deploy[0].content).parameters.mode.allowedValues == ["fast", "full"]
    error_message = "The mode is limited to fast and full."
  }
}

# The default (immutable-id) subject cannot be built without both ids, so the module refuses rather
# than fall back to the name-based subject.
run "deploy_role_requires_ids" {
  command = plan

  variables {
    deploy = {
      github = { owner = "my-org", repo = "lastlight-instance" }
    }
  }

  expect_failures = [var.deploy]
}

run "deploy_role_requires_both_ids" {
  command = plan

  variables {
    deploy = {
      github = { owner = "my-org", owner_id = "111", repo = "lastlight-instance" }
    }
  }

  expect_failures = [var.deploy]
}

run "deploy_role_rejects_unknown_subject" {
  command = plan

  variables {
    deploy = {
      github = { owner = "my-org", repo = "lastlight-instance", subject = "branch" }
    }
  }

  expect_failures = [var.deploy]
}

run "deploy_role_name_subject" {
  command = apply

  variables {
    deploy = {
      github = { owner = "my-org", repo = "lastlight-instance", environment = "prod", subject = "name" }
    }
    create_github_oidc_provider = true
  }

  assert {
    condition     = length(aws_iam_openid_connect_provider.github) == 1
    error_message = "create_github_oidc_provider creates the provider."
  }

  assert {
    condition = toset(jsondecode(aws_iam_role.deploy[0].assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"]) == toset([
      "repo:my-org/lastlight-instance:environment:prod",
      "repo:my-org/lastlight-instance:environment:Prod",
    ])
    error_message = "subject = \"name\" opts in to the name-based subject."
  }
}

run "backup_and_alarms" {
  command = apply

  variables {
    alarm_topic_arn = "arn:aws:sns:eu-west-1:123456789012:alerts"
  }

  assert {
    condition     = length(aws_backup_plan.this) == 1 && one([for r in aws_backup_plan.this[0].rule : r.lifecycle[0].delete_after]) == 14
    error_message = "Daily backup with 14 days retention by default."
  }

  assert {
    condition     = aws_backup_selection.data[0].resources == toset([aws_ebs_volume.data.arn])
    error_message = "The backup selects the data volume."
  }

  assert {
    condition     = contains(aws_cloudwatch_metric_alarm.this["system-check"].alarm_actions, "arn:aws:automate:eu-west-1:ec2:recover") && contains(aws_cloudwatch_metric_alarm.this["down"].alarm_actions, "arn:aws:sns:eu-west-1:123456789012:alerts")
    error_message = "The system check recovers the instance; alarms notify the topic."
  }
}

run "backup_off" {
  command = apply

  variables {
    backup = { enabled = false }
  }

  assert {
    condition     = length(aws_backup_vault.this) == 0 && length(aws_backup_plan.this) == 0
    error_message = "backup.enabled = false creates no backup resources."
  }
}

run "pinned_availability_zones" {
  command = apply

  variables {
    availability_zones = ["eu-west-1b", "eu-west-1c"]
  }

  assert {
    condition     = [for s in aws_subnet.private : s.availability_zone] == ["eu-west-1b", "eu-west-1c"]
    error_message = "availability_zones pins the subnets' zones."
  }
}

run "availability_zones_takes_two" {
  command = plan

  variables {
    availability_zones = ["eu-west-1a"]
  }

  expect_failures = [var.availability_zones]
}

run "byo_vpc_needs_two_public_subnets" {
  command = plan

  variables {
    vpc = {
      vpc_id             = "vpc-0123"
      public_subnet_ids  = ["subnet-pub-a"]
      private_subnet_ids = ["subnet-priv-a"]
    }
  }

  expect_failures = [var.vpc]
}

run "service_user_is_validated" {
  command = plan

  variables {
    service_user = "lastlight; rm -rf /"
  }

  expect_failures = [var.service_user]
}
