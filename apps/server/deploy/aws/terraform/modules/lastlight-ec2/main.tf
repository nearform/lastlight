# Last Light on one EC2 instance, in a private subnet behind its own ALB (alb.tf), with optional
# CloudFront in front (edge.tf). Last Light is a Docker Compose stack whose agent starts a sandbox
# container per run through the docker socket, so it needs a whole machine: ECS Fargate cannot host
# it.
#
# - No public IP and no port 22. People reach it with SSH over SSM Session Manager (README); deploys
#   go through an SSM document (deploy.tf).
# - Outbound leaves through the NAT gateway: AI providers, GitHub, container and package registries.
# - Its data lives on a separate EBS volume, bound over /var/lib/docker, /var/lib/containerd and
#   /home. The volume outlives the instance: replacing the instance (a new AMI, a new type) keeps
#   every docker volume, the service user's checkout and its secrets.
# - The user data (user-data.sh.tftpl) prepares the host only: the data volume, swap, Docker, Node
#   and the service user. Installing and running Last Light is `lastlight server setup` (README).

locals {
  # The data volume must be in the instance's availability zone; both use the first private subnet.
  instance_subnet_id = local.private_subnet_ids[0]
  instance_az        = local.create_vpc ? local.azs[0] : data.aws_subnet.instance[0].availability_zone
}

data "aws_region" "current" {}

data "aws_subnet" "instance" {
  count = local.create_vpc ? 0 : 1

  id = local.instance_subnet_id
}

# -----------------------------------------------------------------------------
# Network: the service port from the ALB only, anything out.
# -----------------------------------------------------------------------------

resource "aws_security_group" "instance" {
  name        = "${var.name}-instance"
  description = "${var.name}: the service port from the ALB only"
  vpc_id      = local.vpc_id
  tags        = { Name = "${var.name}-instance" }
}

resource "aws_vpc_security_group_ingress_rule" "instance_from_alb" {
  security_group_id            = aws_security_group.instance.id
  description                  = "Service port from the ALB"
  referenced_security_group_id = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = var.port
  to_port                      = var.port
}

# Outbound anywhere: AI providers, GitHub, container registries, package registries, telemetry.
resource "aws_vpc_security_group_egress_rule" "instance_all" {
  security_group_id = aws_security_group.instance.id
  description       = "All outbound"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

# -----------------------------------------------------------------------------
# Instance role: Session Manager (shell, SSH, Run Command) and nothing else.
# -----------------------------------------------------------------------------

resource "aws_iam_role" "instance" {
  name        = "${var.name}-instance"
  description = "${var.name} EC2 instance: Session Manager only"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ec2.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "instance_ssm" {
  role       = aws_iam_role.instance.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "this" {
  name = var.name
  role = aws_iam_role.instance.name
}

# -----------------------------------------------------------------------------
# The instance and its data volume.
# -----------------------------------------------------------------------------

# Ubuntu 24.04 LTS, amd64, as Canonical publishes it. The SSM agent and EC2 Instance Connect come
# preinstalled. Read at create time only (ignore_changes below): a newer AMI must not replace the
# instance on an unrelated apply.
data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

resource "aws_ebs_volume" "data" {
  availability_zone = local.instance_az
  size              = var.data_volume_gb
  type              = "gp3"
  encrypted         = true

  tags = { Name = "${var.name}-data" }

  # The database, transcripts, workspaces and the overlay's secrets are on this volume. Removing it
  # takes a deliberate edit here first.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_instance" "this" {
  ami                    = data.aws_ssm_parameter.ubuntu.insecure_value
  instance_type          = var.instance_type
  subnet_id              = local.instance_subnet_id
  vpc_security_group_ids = [aws_security_group.instance.id]
  iam_instance_profile   = aws_iam_instance_profile.this.name

  associate_public_ip_address = false
  disable_api_termination     = var.disable_api_termination
  monitoring                  = true

  # IMDSv2 only, and one hop: containers on the docker bridge (another hop) cannot reach the
  # instance role's credentials.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_size = var.root_volume_gb
    volume_type = "gp3"
    encrypted   = true
  }

  user_data = templatefile("${path.module}/user-data.sh.tftpl", {
    # The NVMe serial of an EBS volume is its id without the dash.
    data_volume_serial = replace(aws_ebs_volume.data.id, "-", "")
    swap_gb            = var.swap_gb
    service_user       = var.service_user
  })

  tags = { Name = var.name }

  lifecycle {
    # The AMI and the user data are for the first boot. Changing either must not stop or replace a
    # running instance on an unrelated apply; replace it deliberately (README "Replacing the
    # instance").
    ignore_changes = [ami, user_data]
  }
}

resource "aws_volume_attachment" "data" {
  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.data.id
  instance_id = aws_instance.this.id
}
