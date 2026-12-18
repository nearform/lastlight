/**
 * `issue-comment` on the durable engine (#435 Phase 2).
 *
 * One agent step, `respond`, on the `issue-comment` skill. Since #501's 1c-0a
 * the agent does not post its reply: its final message IS the reply and the
 * harness posts it, or one short note when the run fails. That is what lets a Jira mention share this reply
 * process: the message goes through `ctx.notify`, which core delivers through
 * `transportFor` (#501 §10), so it lands wherever the run's subject is.
 *
 * A Jira ticket is a subject too (#501): a mention on a ticket that asks or
 * discusses runs this workflow, with the ticket in place of the issue (the
 * router formats it into the run's `body`). On a Jira run the agent gets the
 * `jira` handle instead of the issue's number and labels, and read-only
 * GitHub access (`githubAccess`), so a Jira mention can't close, label or edit
 * anything on GitHub. (This was `ticket-comment`, a near-copy that existed
 * only because the YAML dialect set access per workflow.)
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
import { githubAccess, isJiraRun, modelFor, variantFor, type DurableConfigView } from "lastlight-core/workflows";

export const options = z.object({
  /** The `respond` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `respond` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type IssueCommentOptions = z.output<typeof options>;

/**
 * `models.comment`, falling back (`modelFor`) to the step's own key
 * (`models.respond || models.default`); the variant is
 * `variants.respond || variants.default`.
 */
export function configLayer(cfg: DurableConfigView): Partial<IssueCommentOptions> {
  return {
    model: modelFor(cfg, "comment", "respond"),
    variant: variantFor(cfg, undefined, "respond"),
  };
}

/** The note posted when the run fails. */
export const FAILURE_NOTE = "I couldn't put together a reply — see the logs for details.";

export async function run(ctx: WorkflowContext<IssueCommentOptions>, opts: IssueCommentOptions = ctx.options): Promise<WorkflowOutcome> {
  const respond = await ctx.agent("respond", {
    skills: ["issue-comment"],
    context: isJiraRun(ctx.vars)
      ? ["owner", "repo", "jira", "botMention", "contextSnapshot"]
      : ["owner", "repo", "issueNumber", "issueLabels", "botMention", "contextSnapshot"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: githubAccess(ctx, "issues-write"),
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
  name: "issue-comment",
  version: "1",
  description:
    "Respond conversationally to a comment on an issue or a Jira ticket, without invoking the full Architect → Executor cycle. The harness posts the agent's final message as one comment; a failed run posts a short note. On a Jira ticket its GitHub access is read-only.",
  options,
  policy: { gitAccess: "issues-write", workspace: "per-run" },
  on: [
    // Any other mention on an issue, when nothing else took it.
    { intent: "*", in: ["issue"], tier: "fallback" },
    // A Jira comment that asks or discusses; any other ask gets the "not from Jira yet" reply.
    { intent: ["chat", "question", "status"], in: ["jira"] },
  ],
  assets: { prompts: [], skills: ["issue-comment"] },
  run: (ctx) => run(ctx),
});
