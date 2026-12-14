/**
 * Two Jira credential failures that would otherwise look like Jira simply going
 * quiet (#501 plan §11): webhook deliveries failing the signature check, and
 * Jira rejecting the runtime token. Each is counted, with the time of the last
 * one, for the admin dashboard, and logged on the first occurrence and then at
 * most once per interval, so a broken setup can't flood the log. Counts are
 * since the server started: both fixes end with recreating the container.
 */
import { logger } from "../../logging/logger.js";

const log = logger("jira");

/** At most one log line per failure kind in this window. */
export const JIRA_HEALTH_LOG_INTERVAL_MS = 15 * 60_000;

export interface JiraFailureCount {
  count: number;
  /** ISO time of the most recent one; null if none yet. */
  lastAt: string | null;
}

export interface JiraHealthSnapshot {
  signatureRejected: JiraFailureCount;
  tokenRejected: JiraFailureCount;
}

export class JiraHealth {
  private readonly signature = new Failure();
  private readonly token = new Failure();

  constructor(private readonly now: () => number = Date.now) {}

  /** A delivery was rejected for a missing or bad `X-Hub-Signature`. */
  signatureRejected(): void {
    if (this.signature.record(this.now())) {
      log.warn(
        "Jira webhook deliveries are being rejected for a missing or bad signature: the webhook's secret in Jira " +
          "doesn't match JIRA_WEBHOOK_SECRET. Re-run `lastlight jira webhook sync`, which sets it.",
        { rejected: this.signature.count },
      );
    }
  }

  /** Jira answered the runtime token with a 401. */
  tokenRejected(): void {
    if (this.token.record(this.now())) {
      log.error(
        "Jira rejected the runtime token: it may be expired, revoked or wrong. Check JIRA_EMAIL and update " +
          "JIRA_API_TOKEN, issuing a new token if necessary, then recreate the container.",
        { rejected: this.token.count },
      );
    }
  }

  snapshot(): JiraHealthSnapshot {
    return { signatureRejected: this.signature.view(), tokenRejected: this.token.view() };
  }
}

class Failure {
  count = 0;
  private lastAt: number | null = null;
  private loggedAt: number | null = null;

  /** Count one; true when it should be logged (the first, or the first after the interval). */
  record(now: number): boolean {
    this.count++;
    this.lastAt = now;
    if (this.loggedAt !== null && now - this.loggedAt < JIRA_HEALTH_LOG_INTERVAL_MS) return false;
    this.loggedAt = now;
    return true;
  }

  view(): JiraFailureCount {
    return { count: this.count, lastAt: this.lastAt === null ? null : new Date(this.lastAt).toISOString() };
  }
}
