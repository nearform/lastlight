/**
 * `security-feedback` on the durable engine (#435 Phase 2).
 *
 * One agent step, `feedback`, on the `security-feedback` skill with a
 * `repo-write` token, and no marker, messages or output: the turn's success
 * is the run's.
 * `repo-write`: the skill may open a PR updating SECURITY.md.
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { securityScanSummary, modelFor, variantFor, type DurableConfigView } from "lastlight-core/workflows";

export const options = z.object({
  /** The `feedback` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `feedback` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type SecurityFeedbackOptions = z.output<typeof options>;

/**
 * `models.security`, falling back (`modelFor`) to the step's own key
 * (`models.feedback || models.default`); the variant is
 * `variants.feedback || variants.default`.
 */
export function configLayer(cfg: DurableConfigView): Partial<SecurityFeedbackOptions> {
  return {
    model: modelFor(cfg, "security", "feedback"),
    variant: variantFor(cfg, undefined, "feedback"),
  };
}

export async function run(ctx: WorkflowContext<SecurityFeedbackOptions>, opts: SecurityFeedbackOptions = ctx.options): Promise<WorkflowOutcome> {
  const feedback = await ctx.agent("feedback", {
    skills: ["security-feedback"],
    context: ["owner", "repo", "issueNumber", "sender", "botMention", "contextSnapshot"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "repo-write",
  });
  if (!feedback.success) return { success: false, summary: feedback.error || `feedback failed (${feedback.stopReason ?? "unknown"})` };
  return { success: true, summary: "Security feedback handled" };
}

export const definition = defineWorkflow({
  name: "security-feedback",
  version: "1",
  description:
    "Process maintainer feedback on a security-labelled issue, usually a scan summary. Classifies the comment and acts: break selected findings out into their own issues (the primary flow), update SECURITY.md via PR to suppress a finding as accepted-risk or a false positive, ask for a re-run, or simply reply. The scan-summary grammar it parses is defined in `skills/security-review/SKILL.md § Issue format` and version-checked on entry.",
  options,
  policy: { gitAccess: "repo-write", workspace: "per-run" },
  // Every intent on a security-scan SUMMARY issue is feedback on the scan
  // ("create issues for the highs" reads as build), so it claims the comment.
  on: [{ intent: "*", in: ["issue"], tier: "claim", guard: securityScanSummary }],
  assets: { prompts: [], skills: ["security-feedback"] },
  run: (ctx) => run(ctx),
});
