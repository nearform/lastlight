/**
 * `answer` on the durable engine (#435 Phase 2).
 *
 * One agent step, `answer`: `prompts/answer.md` on the `issue-answer` skill,
 * with web search and unrestricted egress (the research reaches third-party
 * docs). Its final message IS the answer, and the harness posts it, to the
 * issue for a GitHub run and into the thread for a Slack one. The start and
 * failure messages are short notes.
 *
 * Every message goes through `ctx.notify`, which core delivers through
 * `transportFor` (#501 §10): a Slack run's answer lands in its thread with its
 * feedback anchor, and a Jira subject needs no change here once the resolver
 * knows it. An empty answer gets the failure note (#501 1c-0a). The turn's
 * GitHub access is read-only on every run (anyone can open the issue, and the
 * turn has open egress): the answer reaches the issue, thread or ticket
 * through the harness, which also labels a GitHub issue `question`
 * (`ISSUE_LABEL_EFFECT`).
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { ISSUE_LABEL_EFFECT, isJiraRun, issueIsQuestion, slackRepoTarget, modelFor, variantFor, type DurableConfigView } from "lastlight-core/workflows";

export const options = z.object({
  /** The `answer` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `answer` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type AnswerOptions = z.output<typeof options>;

/**
 * `models.answer || models.default` (the step's own key being the same); the
 * variant is `variants.answer || variants.default`.
 */
export function configLayer(cfg: DurableConfigView): Partial<AnswerOptions> {
  return {
    model: modelFor(cfg, "answer", "answer"),
    variant: variantFor(cfg, undefined, "answer"),
  };
}

/** The start, success and failure messages. */
export const START_NOTE = "Researching and drafting an answer...";
export const FAILURE_NOTE = "I couldn't put together an answer — see the logs for details.";

export async function run(ctx: WorkflowContext<AnswerOptions>, opts: AnswerOptions = ctx.options): Promise<WorkflowOutcome> {
  await ctx.notify("start-note", START_NOTE);
  const answer = await ctx.agent("answer", {
    prompt: "prompts/answer.md",
    skills: ["issue-answer"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    // The issue text is anyone's, and the turn has open egress: its token
    // only reads. The harness posts the answer and applies the label.
    access: "read",
    webSearch: true,
    unrestrictedEgress: true,
  });
  if (!answer.success || !answer.output.trim()) {
    await ctx.notify("failure-note", FAILURE_NOTE);
    return { success: false, summary: answer.error || (answer.success ? "empty answer" : `answer failed (${answer.stopReason ?? "unknown"})`) };
  }
  // Passed as a var, never as the template: `{{…}}` in the answer must be posted as written.
  await ctx.notify("post-answer", "{{answer}}", { answer: answer.output.trim() });
  if (typeof ctx.vars.issueNumber === "number" && !isJiraRun(ctx.vars)) {
    await ctx.effect("label-question", ISSUE_LABEL_EFFECT, { label: "question" });
  }
  return { success: true, summary: "Answered" };
}

export const definition = defineWorkflow({
  name: "answer",
  version: "1",
  description:
    "Answer a question issue directly: research the repo and the web, then post a single sourced answer comment and label the issue `question`. No PR. The harness posts the agent's final message (`answerResult`) — to the issue for GitHub runs, into the thread for Slack runs. The skill never posts it.",
  options,
  policy: { gitAccess: "issues-write", workspace: "per-run" },
  // What the classifier and router read for this workflow (`catalog.ts`).
  classification: {
    intent: "question",
    description: "QUESTION — A substantive informational question whose answer needs research the CHAT path cannot do. The deliverable is an ANSWER, not code and not a spec. Exactly two things qualify it:\n  (a) THE WEB — comparisons against other tools or products, upstream/third-party documentation, current external facts, anything outside the repo.\n  (b) REAL EXPLORATION OF A CHECKOUT — tracing a behaviour across many files, following call paths, reading build/test/config output, \"why does X actually happen?\" where finding out means grepping around the tree rather than opening a file or two.\nChat already reads GitHub directly: repo metadata, issues and their comments, pull requests AND their diffs, file contents, commit history, and both code and issue search. A question answerable from those reads is CHAT — even when it names a repo, and even when it is a serious technical question. Naming a repo is not evidence a question is heavy; needing the web or a checkout is.\nThis downgrade applies to CHAT/SLACK MESSAGES ONLY, where a chat path exists to catch it. A newly-opened GitHub ISSUE that asks a question is always QUESTION: an issue has no chat surface, and the alternative is silently triaging a question as a work item.\nEXPLORE shapes a NEW idea into a spec; QUESTION answers an EXISTING question that needs research beyond a few file reads.\n",
    examples: [
      "\"how does cliftonc/lastlight compare to Vercel's Eve framework?\" → INTENT: QUESTION, REPO: cliftonc/lastlight, ISSUE: NONE, REASON: NONE",
      "\"why does the dependency cron sometimes skip a PR in cliftonc/lastlight? trace it through the code\" → INTENT: QUESTION, REPO: cliftonc/lastlight, ISSUE: NONE, REASON: NONE",
      "\"what does the pr-review workflow do in cliftonc/lastlight?\" → INTENT: CHAT, REPO: cliftonc/lastlight, ISSUE: NONE, REASON: NONE",
      "\"what changed in cliftonc/lastlight#273?\" → INTENT: CHAT, REPO: cliftonc/lastlight, ISSUE: 273, REASON: NONE",
      "\"why was cliftonc/lastlight#40 closed?\" → INTENT: CHAT, REPO: cliftonc/lastlight, ISSUE: 40, REASON: NONE",
      "\"what does the pr-review workflow actually do?\" with ISSUE TITLE \"Question: what does pr-review do?\" → INTENT: QUESTION, REPO: NONE, ISSUE: NONE, REASON: NONE",
    ],
  },
  chat: {
    summary: "Research a question that needs the web or a deep read of a checkout",
    deflect: ["how does <repo> compare to <other tool>?", "what do the upstream docs say about <X>?", "a research-heavy question that needs web search or deep doc reading"],
    reply: "this runs as a sandboxed answer workflow, but only when you name a managed repo. If the user asked such a question without a repo, ask them to include it (e.g. \"how does cliftonc/lastlight compare to X?\") and the answer will be researched and posted back here. Don't attempt the deep research yourself in-process.",
  },
  // What it reacts to (#435 Phase 6, slice 2). A new issue the classifier
  // reads as a question; a Slack question naming a managed repo (none named:
  // chat answers). (A Jira ticket's trigger label runs issue-triage, #501 phase 4.)
  on: [
    { event: "issue.opened", guard: issueIsQuestion },
    { intent: "question", in: ["slack"], guard: slackRepoTarget({ noRepo: "skip" }) },
  ],
  assets: { prompts: ["prompts/answer.md"], skills: ["issue-answer"] },
  run: (ctx) => run(ctx),
});
