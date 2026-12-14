/**
 * How a run was triggered, for actor logging (issue #205): read from the
 * dispatch shape when the caller didn't set it explicitly (the cron
 * manual-fire and API routes do).
 */
import { isTriggerActorType, type TriggerActorType } from "../state/user-store.js";

export function triggerActorTypeFor(d: {
  /** An explicit `triggerActorType` on the context; untrusted, so membership-checked. */
  explicit: unknown;
  triggerId: unknown;
  source: unknown;
  triggerType: unknown;
}): TriggerActorType {
  if (isTriggerActorType(d.explicit)) return d.explicit;
  const trigger = typeof d.triggerId === "string" ? d.triggerId : "";
  if (trigger.startsWith("jira:") || d.source === "jira") return "jira";
  if (trigger.startsWith("slack:") || d.source === "slack") return "slack";
  if (d.triggerType === "cron") return "cron";
  if (d.triggerType === "api") return "cli";
  if (d.triggerType === "chat") return "slack";
  return "github";
}
