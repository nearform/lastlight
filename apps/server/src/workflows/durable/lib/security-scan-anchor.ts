/**
 * The security scan's prior-scan anchor, read by the harness.
 *
 * Each `security-review` run files one summary issue labelled
 * `security-scan`, whose body records the commit it scanned up to
 * (`<!-- lastlight-security-scan-sha: … -->`) and when
 * (`<!-- lastlight-security-scan-ts: … -->`); the next run scans only what
 * changed since. A label proves nothing about who wrote an issue, so the
 * anchor is taken from the newest `security-scan` issue the BOT opened —
 * asked of GitHub with `creator`, then checked again here — and handed to the
 * scan turn as `priorScanSha` / `priorScanTs`. The turn never looks it up.
 */
import type { AppEffect, Json } from "lastlight-workflow-engine/durable";
import type { LoggerPort } from "lastlight-workflow-engine";

/** Read the run repo's prior-scan anchor: answers a {@link SecurityScanAnchorResult}. */
export const SECURITY_SCAN_ANCHOR_EFFECT = "github:security-scan-anchor";

/** The label every scan summary issue carries. */
export const SECURITY_SCAN_LABEL = "security-scan";

/** One issue as the anchor lookup reads it. */
export interface ScanIssue {
  number: number;
  author: string;
  createdAt: string;
  body: string;
}

export interface SecurityScanAnchor {
  priorScanSha?: string;
  priorScanTs?: string;
  priorScanIssueNumber?: number;
}

export type SecurityScanAnchorResult = ({ ok: true } & SecurityScanAnchor) | { ok: false; error: string };

const SHA_RE = /<!--\s*lastlight-security-scan-sha:\s*([0-9a-f]{40})\s*-->/;
const TS_RE = /<!--\s*lastlight-security-scan-ts:\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s*-->/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * The anchor from `issues` (newest first): the first one `botLogin` opened
 * (compared case-insensitively). Its sha and time markers are kept only when
 * well-formed; a summary without a time marker anchors at its creation time.
 * No issue from the bot: no anchor.
 */
export function securityScanAnchor(issues: readonly ScanIssue[], botLogin: string): SecurityScanAnchor {
  const bot = botLogin.toLowerCase();
  const own = issues.find((i) => i.author.toLowerCase() === bot);
  if (!own) return {};
  const sha = SHA_RE.exec(own.body)?.[1];
  const ts = TS_RE.exec(own.body)?.[1] ?? (ISO_RE.test(own.createdAt) ? own.createdAt : undefined);
  return {
    ...(sha ? { priorScanSha: sha } : {}),
    ...(ts && !Number.isNaN(Date.parse(ts)) ? { priorScanTs: ts } : {}),
    priorScanIssueNumber: own.number,
  };
}

export interface SecurityScanAnchorDeps {
  github:
    | {
        /** Issues (not PRs) carrying `label`, newest first, opened by `creator`. */
        listIssuesByLabel(owner: string, repo: string, label: string, opts: { creator: string }): Promise<ScanIssue[]>;
      }
    | null
    | undefined;
  botLogin: string;
  log: LoggerPort;
}

export function securityScanAnchorEffects(deps: SecurityScanAnchorDeps): Record<string, AppEffect> {
  return {
    [SECURITY_SCAN_ANCHOR_EFFECT]: async ({ runId, input }) => {
      const { owner, repo } = input.vars;
      let result: SecurityScanAnchorResult;
      if (typeof owner !== "string" || typeof repo !== "string" || !owner || !repo) result = { ok: false, error: "no repository" };
      else if (!deps.github) result = { ok: false, error: "no GitHub client" };
      else {
        try {
          const issues = await deps.github.listIssuesByLabel(owner, repo, SECURITY_SCAN_LABEL, { creator: deps.botLogin });
          result = { ok: true, ...securityScanAnchor(issues, deps.botLogin) };
        } catch (err) {
          result = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      if (!result.ok) deps.log.warn("Could not read the prior security scan; scanning from the bootstrap floor", { runId, error: result.error });
      return result as unknown as Json;
    },
  };
}
