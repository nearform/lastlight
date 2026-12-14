/**
 * What the Jira warning strip says (#501 plan §11): one line per credential
 * failure the server has counted since it started, with the fix. Nothing when
 * Jira is off or both counts are zero, so the strip stays out of the way.
 */
import type { JiraHealth } from "../api";

export interface JiraHealthWarning {
  /** The token failure is the more serious: nothing from Jira works. */
  severity: "error" | "warning";
  text: string;
  fix: string;
}

export function jiraHealthWarnings(h: JiraHealth, formatTime: (iso: string) => string): JiraHealthWarning[] {
  if (!h.enabled) return [];
  const out: JiraHealthWarning[] = [];
  const last = (iso: string | null) => (iso ? `, last at ${formatTime(iso)}` : "");
  if (h.tokenRejected.count > 0) {
    out.push({
      severity: "error",
      text: `Jira rejected the runtime token${last(h.tokenRejected.lastAt)}: it may be expired, revoked or wrong.`,
      fix: "check JIRA_EMAIL, update JIRA_API_TOKEN (issuing a new token if necessary) and recreate the container",
    });
  }
  const n = h.signatureRejected.count;
  if (n > 0) {
    out.push({
      severity: "warning",
      text: `Jira: ${n} webhook ${n === 1 ? "delivery" : "deliveries"} rejected for a bad signature${last(h.signatureRejected.lastAt)}.`,
      fix: "re-run `lastlight jira webhook sync`, which sets the secret from JIRA_WEBHOOK_SECRET",
    });
  }
  return out;
}
