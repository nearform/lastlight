# Deploys from the overlay repository's GitHub Actions workflow, without SSH: the workflow assumes
# an OIDC role that may only run one SSM document on this instance. The document runs a fixed
# command with one parameter (the mode, from a fixed list), so even a leaked role can trigger a
# deploy and nothing else: the SSM equivalent of an SSH key locked to a forced command. All the
# deploy logic lives in ci-deploy.sh on the host (overlay/ci-deploy.sh), which the role cannot
# write.

locals {
  deploy_enabled = var.deploy != null

  deploy_command = !local.deploy_enabled ? null : coalesce(
    var.deploy.command,
    "sudo -u ${var.service_user} -H /home/${var.service_user}/ci-deploy.sh {{ mode }}",
  )

  # The immutable-id subject by default (survives a rename, can't be claimed by whoever takes over
  # a freed name); the name-based subject only when deploy.github.subject = "name". The variable's
  # validation guarantees both ids are set for the default.
  github_repo_subject = !local.deploy_enabled ? null : (
    var.deploy.github.subject == "name"
    ? "repo:${var.deploy.github.owner}/${var.deploy.github.repo}"
    : "repo:${var.deploy.github.owner}@${var.deploy.github.owner_id}/${var.deploy.github.repo}@${var.deploy.github.repo_id}"
  )

  # GitHub environment names are case-insensitive, IAM conditions are not. Accept both spellings.
  github_environments = local.deploy_enabled ? distinct([var.deploy.github.environment, title(var.deploy.github.environment)]) : []

  github_oidc_provider_arn = !local.deploy_enabled ? null : (
    var.create_github_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : data.aws_iam_openid_connect_provider.github[0].arn
  )
}

resource "aws_iam_openid_connect_provider" "github" {
  count = local.deploy_enabled && var.create_github_oidc_provider ? 1 : 0

  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_openid_connect_provider" "github" {
  count = local.deploy_enabled && !var.create_github_oidc_provider ? 1 : 0

  url = "https://token.actions.githubusercontent.com"
}

resource "aws_ssm_document" "deploy" {
  count = local.deploy_enabled ? 1 : 0

  name            = "${var.name}-deploy"
  document_type   = "Command"
  document_format = "JSON"

  content = jsonencode({
    schemaVersion = "2.2"
    description   = "Deploy ${var.name}"
    parameters = {
      mode = {
        type          = "String"
        description   = "Deploy mode"
        allowedValues = var.deploy.modes
      }
    }
    mainSteps = [{
      action = "aws:runShellScript"
      name   = "deploy"
      inputs = {
        timeoutSeconds = "3600"
        runCommand     = [local.deploy_command]
      }
    }]
  })
}

resource "aws_iam_role" "deploy" {
  count = local.deploy_enabled ? 1 : 0

  name                 = "${var.name}-deploy"
  description          = "Deploy workflow of ${var.deploy.github.owner}/${var.deploy.github.repo}, ${var.deploy.github.environment} environment"
  max_session_duration = 3600

  # Only jobs in the overlay repository's deploy environment may assume it.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.github_oidc_provider_arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = [for e in local.github_environments : "${local.github_repo_subject}:environment:${e}"]
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "deploy" {
  count = local.deploy_enabled ? 1 : 0

  name = "deploy"
  role = aws_iam_role.deploy[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # SendCommand needs both the document and the target; listing both is what limits it to
        # this pair.
        Sid      = "RunDeployDocument"
        Effect   = "Allow"
        Action   = "ssm:SendCommand"
        Resource = [aws_ssm_document.deploy[0].arn, aws_instance.this.arn]
      },
      {
        # Reading a command's result has no resource-level permissions.
        Sid      = "ReadResults"
        Effect   = "Allow"
        Action   = ["ssm:GetCommandInvocation", "ssm:ListCommandInvocations", "ssm:ListCommands"]
        Resource = "*"
      },
    ]
  })
}

