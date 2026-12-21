/**
 * `pr-comment` on the durable engine (#435 Phase 2): the PR-side twin of
 * `issue-comment` (same reply process, the `pr-comment` skill, which reads the
 * diff and has a higher file-read cap).
 *
 * One agent step, `respond`, on the `pr-comment` skill. Since #501's 1c-0a
 * the agent does not post its reply: its final message IS the reply and the
 * harness posts it, or one short note when the run fails. That is what lets a Jira mention share this reply
 * process: the message goes through `ctx.notify`, which core delivers through
 * `transportFor` (#501 §10), so it lands wherever the run's subject is.
 *
 * An empty reply gets the failure note, not silence (#501 1c-0a): the executor
 * already reclassifies an empty final message as a failed turn, and the port
 * says so itself rather than relying on it.
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { modelFor, variantFor, type DurableConfigView } from "lastlight-core/workflows";

export const options = z.object({
  /** The `respond` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `respond` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type PrCommentOptions = z.output<typeof options>;

/**
 * `models.comment`, falling back (`modelFor`) to the step's own key
 * (`models.respond || models.default`); the variant is
 * `variants.respond || variants.default`.
 */
export function configLayer(cfg: DurableConfigView): Partial<PrCommentOptions> {
  return {
    model: modelFor(cfg, "comment", "respond"),
    variant: variantFor(cfg, undefined, "respond"),
  };
}

/** The note posted when the run fails. */
export const FAILURE_NOTE = "I couldn't put together a reply — see the logs for details.";

export async function run(ctx: WorkflowContext<PrCommentOptions>, opts: PrCommentOptions = ctx.options): Promise<WorkflowOutcome> {
  const respond = await ctx.agent("respond", {
    skills: ["pr-comment"],
    context: ["owner", "repo", "prNumber", "botMention", "contextSnapshot"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    // The PR's text and diff are its author's: the token only reads. The
    // harness posts the reply.
    access: "read",
  });
  if (!respond.success || !respond.output.trim()) {
    await ctx.notify("failure-note", FAILURE_NOTE);
    return { success: false, summary: respond.error || (respond.success ? "empty reply" : `respond failed (${respond.stopReason ?? "unknown"})`) };
  }
  // Passed as a var, never as the template: the reply is the agent's text, and
  // `{{…}}` inside it must reach the issue as written.
  await ctx.notify("post-reply", "{{reply}}", { reply: respond.output.trim() });
  return { success: true, summary: "Replied" };
}

export const definition = defineWorkflow({
  name: "pr-comment",
  version: "1",
  description:
    "Answer a maintainer's question about an open PR with concrete, code-cited evidence. The harness posts the agent's final message as one comment; a failed run posts a short note.",
  options,
  policy: { gitAccess: "read", workspace: "per-run" },
  // Any other mention on a PR: diff-aware Q&A, when nothing else took it.
  on: [{ intent: "*", in: ["pr"], tier: "fallback" }],
  assets: { prompts: [], skills: ["pr-comment"] },
  run: (ctx) => run(ctx),
});
