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
 * `jira` handle instead of the issue's number and labels, and the harness
 * applies no GitHub action for it, so a Jira mention can't close, label or
 * edit anything on GitHub. (This was `ticket-comment`, a near-copy that existed
 * only because the YAML dialect set access per workflow.)
 *
 * The turn reads the issue's thread, which anyone can write, so its GitHub
 * token only reads on every run. A bounded action the maintainer asked for
 * (labels, close, reopen) is a fenced `issue-actions` block at the end of the
 * final message, which the harness strips from the reply and applies to the
 * run's own issue (`ISSUE_ACTIONS_EFFECT`, step `apply`; never on a Jira run).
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
import {
  isJiraRun,
  modelFor,
  variantFor,
  ISSUE_ACTIONS_EFFECT,
  parseIssueActions,
  hasIssueActions,
  issueActionsArgs,
  type DurableConfigView,
  type IssueActionsResult,
} from "lastlight-core/workflows";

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
    // The thread is anyone's: the token only reads. The harness posts the
    // reply and applies the actions block.
    access: "read",
  });
  const { text: reply, actions } = parseIssueActions(respond.success ? respond.output : "");
  if (!respond.success || !reply) {
    await ctx.notify("failure-note", FAILURE_NOTE);
    return { success: false, summary: respond.error || (respond.success ? "empty reply" : `respond failed (${respond.stopReason ?? "unknown"})`) };
  }
  let summary = "Replied";
  if (hasIssueActions(actions) && !isJiraRun(ctx.vars) && typeof ctx.vars.issueNumber === "number" && ctx.vars.issueNumber > 0) {
    const applied = (await ctx.effect("apply", ISSUE_ACTIONS_EFFECT, issueActionsArgs(actions))) as unknown as IssueActionsResult;
    if (!applied.ok) summary = `Replied; could not apply the issue actions: ${applied.error}`;
  }
  // Passed as a var, never as the template: the reply is the agent's text, and
  // `{{…}}` inside it must reach the issue as written.
  await ctx.notify("post-reply", "{{reply}}", { reply });
  return { success: true, summary };
}

export const definition = defineWorkflow({
  name: "issue-comment",
  version: "1",
  description:
    "Respond conversationally to a comment on an issue or a Jira ticket, without invoking the full Architect → Executor cycle. The harness posts the agent's final message as one comment and applies the labels, close or reopen it asks for; a failed run posts a short note. The agent's GitHub access is read-only.",
  options,
  policy: { gitAccess: "read", workspace: "per-run" },
  on: [
    // Any other mention on an issue, when nothing else took it.
    { intent: "*", in: ["issue"], tier: "fallback" },
    // A Jira comment that asks or discusses; any other ask gets the "not from Jira yet" reply.
    { intent: ["chat", "question", "status"], in: ["jira"] },
  ],
  assets: { prompts: [], skills: ["issue-comment"] },
  run: (ctx) => run(ctx),
});
