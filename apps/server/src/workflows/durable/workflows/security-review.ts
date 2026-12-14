/**
 * `security-review` on the durable engine (#435 Phase 2).
 *
 * The YAML (`workflows/security-review.yaml`) is one agent phase, `scan`, on the
 * `security-review` skill with a `issues-write` token, and no marker, messages or
 * output: the turn's success is the run's. Here it is one `ctx.agent` step.
 * The skill files the one summary issue itself.
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import type { DurableConfigView } from "./config-view.js";

export const options = z.object({
  /** The `scan` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `scan` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type SecurityReviewOptions = z.output<typeof options>;

/**
 * `model: "{{models.security}}"` and `variant: "{{variants.security}}"`, each
 * falling back as the YAML engine does to the phase's own key, then the default.
 */
export function configLayer(cfg: DurableConfigView): Partial<SecurityReviewOptions> {
  return {
    model: cfg.models.security || cfg.models.scan || cfg.models.default || "",
    variant: cfg.variants.security || cfg.variants.scan || cfg.variants.default || "",
  };
}

export async function run(ctx: WorkflowContext<SecurityReviewOptions>, opts: SecurityReviewOptions = ctx.options): Promise<WorkflowOutcome> {
  const scan = await ctx.agent("scan", {
    skills: ["security-review"],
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
  // Verbatim from the YAML: the router still reads the YAML's copy until the cut-over.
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
  run: (ctx) => run(ctx),
});
