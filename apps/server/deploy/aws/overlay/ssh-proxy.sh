#!/usr/bin/env bash
# SSH to the Last Light instance through SSM Session Manager: no public IP, no port 22 open.
# Pushes your public key to the instance for 60 seconds with EC2 Instance Connect, then tunnels
# SSH over an SSM session. Needs the AWS CLI and the Session Manager plugin, and credentials that
# may call ec2-instance-connect:SendSSHPublicKey and ssm:StartSession on the instance.
#
# ~/.ssh/config:
#   Host lastlight-aws
#     HostName lastlight            # the instance's Name tag (the module's `name`) or its i-… id
#     User lastlight                # the service user
#     IdentityFile ~/.ssh/id_ed25519
#     ProxyCommand ~/bin/ssh-proxy.sh %h %r %p
#
# Set AWS_PROFILE / AWS_REGION as you normally would; nothing here is account-specific.
set -euo pipefail

target="$1"
user="$2"
port="${3:-22}"
pubkey="${SSH_PROXY_PUBKEY:-$HOME/.ssh/id_ed25519.pub}"

# An instance id is i- plus 8 or 17 hex digits; anything else (a Name tag such
# as i-prod included) is looked up by tag.
if [[ "$target" =~ ^i-([0-9a-f]{8}|[0-9a-f]{17})$ ]]; then
  instance="$target"
else
  instance=$(aws ec2 describe-instances \
    --filters "Name=tag:Name,Values=$target" "Name=instance-state-name,Values=running" \
    --query 'Reservations[].Instances[].InstanceId' --output text)
  if [ -z "$instance" ] || [ "$(wc -w <<<"$instance")" -ne 1 ]; then
    echo "ssh-proxy: expected one running instance tagged Name=$target, found: ${instance:-none}" >&2
    exit 1
  fi
fi

aws ec2-instance-connect send-ssh-public-key \
  --instance-id "$instance" \
  --instance-os-user "$user" \
  --ssh-public-key "file://$pubkey" >/dev/null

exec aws ssm start-session \
  --target "$instance" \
  --document-name AWS-StartSSHSession \
  --parameters "portNumber=$port"
