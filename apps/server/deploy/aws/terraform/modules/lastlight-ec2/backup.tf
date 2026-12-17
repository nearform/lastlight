# AWS Backup of the data volume (var.backup): a vault, a plan with one daily rule, and a selection of
# that one volume. The data volume holds everything that matters (the database, transcripts, the
# overlay checkout and its secrets); the root volume is rebuilt by the user data, so it is not
# backed up.

locals {
  backup_enabled = var.backup.enabled
}

resource "aws_backup_vault" "this" {
  count = local.backup_enabled ? 1 : 0

  name = var.name
}

resource "aws_backup_plan" "this" {
  count = local.backup_enabled ? 1 : 0

  name = var.name

  rule {
    rule_name         = "scheduled"
    target_vault_name = aws_backup_vault.this[0].name
    schedule          = var.backup.schedule

    lifecycle {
      delete_after = var.backup.retention_days
    }
  }
}

resource "aws_iam_role" "backup" {
  count = local.backup_enabled ? 1 : 0

  name        = "${var.name}-backup"
  description = "AWS Backup of the ${var.name} data volume"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "backup.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "backup" {
  for_each = local.backup_enabled ? toset([
    "arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup",
    "arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForRestores",
  ]) : toset([])

  role       = aws_iam_role.backup[0].name
  policy_arn = each.value
}

resource "aws_backup_selection" "data" {
  count = local.backup_enabled ? 1 : 0

  name         = "${var.name}-data"
  plan_id      = aws_backup_plan.this[0].id
  iam_role_arn = aws_iam_role.backup[0].arn
  resources    = [aws_ebs_volume.data.arn]
}
