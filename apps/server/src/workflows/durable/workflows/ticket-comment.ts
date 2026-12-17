/**
 * `ticket-comment` on the durable engine (#435 Phase 2, #501 plan §10a).
 *
 * `issue-comment` with a Jira ticket as its subject: one agent step,
 * `respond`, on the `issue-comment` skill, whose final message IS the reply,
 * posted by the harness, or one short note when the run fails. The message goes through `ctx.notify`, which core
 * delivers through `transportFor`: the row's `jira` handle and `jira:` trigger
 * id put it on the ticket, in the mention's thread.
 *
 * The ticket itself (summary, description, earlier comments) is NOT read here:
 * the router formats it into the run's `body` and the mention into its
 * `commentBody`, both frozen into the run's vars at dispatch. The difference
 * from `issue-comment` is the token: read-only, so a Jira mention can't close,
 * label or edit anything on GitHub.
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

export type TicketCommentOptions = z.output<typeof options>;

/**
 * `models.comment`, falling back (`modelFor`) to the step's own key
 * (`models.respond || models.default`); no `variant:`, so
 * `variants.respond || variants.default`.
 */
export function configLayer(cfg: DurableConfigView): Partial<TicketCommentOptions> {
  return {
    model: modelFor(cfg, "comment", "respond"),
    variant: variantFor(cfg, undefined, "respond"),
  };
}

/** The note posted when the run fails. */
export const FAILURE_NOTE = "I couldn't put together a reply — see the logs for details.";

export async function run(ctx: WorkflowContext<TicketCommentOptions>, opts: TicketCommentOptions = ctx.options): Promise<WorkflowOutcome> {
  const respond = await ctx.agent("respond", {
    skills: ["issue-comment"],
    context: ["owner", "repo", "jira", "contextSnapshot"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "read",
  });
  if (!respond.success || !respond.output.trim()) {
    await ctx.notify("failure-note", FAILURE_NOTE);
    return { success: false, summary: respond.error || (respond.success ? "empty reply" : `respond failed (${respond.stopReason ?? "unknown"})`) };
  }
  // Passed as a var, never as the template: `{{…}}` in the reply must reach the ticket as written.
  await ctx.notify("post-reply", "{{reply}}", { reply: respond.output.trim() });
  return { success: true, summary: "Replied" };
}

export const definition = defineWorkflow({
  name: "ticket-comment",
  version: "1",
  description:
    "Reply to a mention on a Jira ticket that asks or discusses: the `issue-comment` skill, with the ticket as its subject. The harness posts the agent's final message as one comment on the ticket, with read-only GitHub access; a failed run posts a short note.",
  options,
  policy: { gitAccess: "read", workspace: "per-run" },
  // A Jira comment that asks or discusses; any other ask gets the "not from Jira yet" reply.
  on: [{ intent: ["chat", "question", "status"], in: ["jira"] }],
  assets: { prompts: [], skills: ["issue-comment"] },
  run: (ctx) => run(ctx),
});
