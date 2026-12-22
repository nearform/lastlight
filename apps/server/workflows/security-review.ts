/**
 * `security-review` on the durable engine (#435 Phase 2).
 *
 * The harness first reads the prior-scan anchor (`anchor`: the newest
 * `security-scan` issue the bot itself opened), then one agent step, `scan`,
 * on the `security-review` skill with an `issues-write` token, given that
 * anchor and no marker, messages or output: the turn's success is the run's.
 * The skill files the one summary issue itself.
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import {
  SECURITY_SCAN_ANCHOR_EFFECT,
  slackRepoTarget,
  modelFor,
  variantFor,
  type DurableConfigView,
  type SecurityScanAnchorResult,
} from "lastlight-core/workflows";

export const options = z.object({
  /** The `scan` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `scan` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type SecurityReviewOptions = z.output<typeof options>;

/**
 * `models.security` and `variants.security`, each falling back (`modelFor` /
 * `variantFor`) to the step's own key, then the default.
 */
export function configLayer(cfg: DurableConfigView): Partial<SecurityReviewOptions> {
  return {
    model: modelFor(cfg, "security", "scan"),
    variant: variantFor(cfg, "security", "scan"),
  };
}

export async function run(ctx: WorkflowContext<SecurityReviewOptions>, opts: SecurityReviewOptions = ctx.options): Promise<WorkflowOutcome> {
  // Read by the harness, never by the turn: a label is no proof of who opened
  // an issue, so only the bot's own summaries can move the scan's start.
  const anchor = (await ctx.effect("anchor", SECURITY_SCAN_ANCHOR_EFFECT, {})) as unknown as SecurityScanAnchorResult;
  const prior = anchor.ok
    ? {
        ...(anchor.priorScanSha ? { priorScanSha: anchor.priorScanSha } : {}),
        ...(anchor.priorScanTs ? { priorScanTs: anchor.priorScanTs } : {}),
        ...(anchor.priorScanIssueNumber ? { priorScanIssueNumber: anchor.priorScanIssueNumber } : {}),
      }
    : {};
  const scan = await ctx.agent("scan", {
    skills: ["security-review"],
    context: ["owner", "repo", "issueDir", "botMention", "priorScanSha", "priorScanTs", "priorScanIssueNumber"],
    vars: prior,
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "issues-write",
  });
  if (!scan.success) return { success: false, summary: scan.error || `scan failed (${scan.stopReason ?? "unknown"})` };
  return { success: true, summary: "Security scan done" };
}

export const definition = defineWorkflow({
  name: "security-review",
  version: "1",
  description:
    "Scan the repository for security issues with open-source tools (npm audit, semgrep, gitleaks) plus AI review, and file ONE summary issue per run: a task list of every finding grouped by Critical / High / Medium / Low. Honours SECURITY.md for known false positives and accepted risks.",
  options,
  policy: { gitAccess: "issues-write", workspace: "per-run" },
  // What the classifier and router read for this workflow (`catalog.ts`).
  classification: {
    intent: "security",
    description: "SECURITY — The user wants a security scan/review of a repo: \"security review cliftonc/repo\", \"scan for vulnerabilities\", \"check security\", \"can you do a security review of <repo>?\".\n",
    examples: [
      "\"run a security review on cliftonc/lastlight\" → INTENT: SECURITY, REPO: cliftonc/lastlight, ISSUE: NONE, REASON: NONE",
      "\"can you do a security review of https://github.com/cliftonc/lastlight\" → INTENT: SECURITY, REPO: cliftonc/lastlight, ISSUE: NONE, REASON: NONE",
      "\"scan https://github.com/cliftonc/lastlight for vulnerabilities\" → INTENT: SECURITY, REPO: cliftonc/lastlight, ISSUE: NONE, REASON: NONE",
    ],
  },
  chat: {
    trigger: "security review owner/repo",
    summary: "Security-scan a repo",
    deflect: ["security review", "scan for vulnerabilities", "check security of <repo>"],
  },
  on: [
    { command: "security-review", in: ["issue", "pr"] },
    { intent: "security", in: ["slack"], guard: slackRepoTarget({ missing: "Which repo should I scan? e.g. `security review cliftonc/repo`" }) },
  ],
  assets: { prompts: [], skills: ["security-review"] },
  run: (ctx) => run(ctx),
});
