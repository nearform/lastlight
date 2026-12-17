# CloudWatch alarms: down, 5xx, and the instance's own status checks. A failed system check (the host
# underneath) recovers the instance onto new hardware; a failed instance check (a kernel wedged, e.g.
# out of memory with no way out) reboots it. Both keep the instance id, its private IP and its
# volumes. They act whether or not var.alarm_topic_arn is set; the topic only adds a notification.

locals {
  alarm_actions = var.alarm_topic_arn == null ? [] : [var.alarm_topic_arn]

  tg_dimensions = {
    TargetGroup  = aws_lb_target_group.this.arn_suffix
    LoadBalancer = aws_lb.this.arn_suffix
  }

  instance_dimensions = {
    InstanceId = aws_instance.this.id
  }

  alarms = {
    down = {
      description = "${var.name}: no healthy target behind the ALB for 3 minutes. The site is down."
      namespace   = "AWS/ApplicationELB"
      metric      = "HealthyHostCount"
      dimensions  = local.tg_dimensions
      stat        = "Minimum"
      operator    = "LessThanThreshold"
      threshold   = 1
      period      = 60
      periods     = 3
      missing     = "breaching"
      actions     = local.alarm_actions
    }
    "5xx" = {
      description = "${var.name}: 5 or more 5xx in each of two 5-minute periods."
      namespace   = "AWS/ApplicationELB"
      metric      = "HTTPCode_Target_5XX_Count"
      dimensions  = local.tg_dimensions
      stat        = "Sum"
      operator    = "GreaterThanOrEqualToThreshold"
      threshold   = 5
      period      = 300
      periods     = 2
      missing     = "notBreaching"
      actions     = local.alarm_actions
    }
    system-check = {
      description = "${var.name}: the EC2 system status check failed for 2 minutes. Recovering the instance."
      namespace   = "AWS/EC2"
      metric      = "StatusCheckFailed_System"
      dimensions  = local.instance_dimensions
      stat        = "Maximum"
      operator    = "GreaterThanOrEqualToThreshold"
      threshold   = 1
      period      = 60
      periods     = 2
      missing     = "notBreaching"
      actions     = concat(local.alarm_actions, ["arn:aws:automate:${data.aws_region.current.region}:ec2:recover"])
    }
    instance-check = {
      description = "${var.name}: the EC2 instance status check failed for 5 minutes. Rebooting the instance."
      namespace   = "AWS/EC2"
      metric      = "StatusCheckFailed_Instance"
      dimensions  = local.instance_dimensions
      stat        = "Maximum"
      operator    = "GreaterThanOrEqualToThreshold"
      threshold   = 1
      period      = 60
      periods     = 5
      missing     = "notBreaching"
      actions     = concat(local.alarm_actions, ["arn:aws:automate:${data.aws_region.current.region}:ec2:reboot"])
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "this" {
  for_each = local.alarms

  alarm_name          = "${var.name}-${each.key}"
  alarm_description   = each.value.description
  namespace           = each.value.namespace
  metric_name         = each.value.metric
  dimensions          = each.value.dimensions
  statistic           = each.value.stat
  period              = each.value.period
  evaluation_periods  = each.value.periods
  comparison_operator = each.value.operator
  threshold           = each.value.threshold
  treat_missing_data  = each.value.missing
  alarm_actions       = each.value.actions
  ok_actions          = local.alarm_actions
}
