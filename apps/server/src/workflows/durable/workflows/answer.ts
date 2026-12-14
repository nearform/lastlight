/**
 * `answer` on the durable engine (#435 Phase 2).
 *
 * The YAML (`workflows/answer.yaml`) has two phases:
 * - `phase_0`, `type: context`: a marker with no agent call (the YAML engine
 *   only records it as done for the dashboard). It has no durable step.
 * - `answer`: `prompts/answer.md` on the `issue-answer` skill, with web search
 *   and unrestricted egress (the research reaches third-party docs). Its final
 *   message IS the answer (`output_var: answerResult`), and the harness posts
 *   it (`messages.on_success`), to the issue for a GitHub run and into the
 *   thread for a Slack one. `on_start` and `on_failure` are short notes.
 *
 * Every message goes through `ctx.notify`, which core delivers through
 * `transportFor` (#501 §10): a Slack run's answer lands in its thread with its
 * feedback anchor, and a Jira subject needs no change here once the resolver
 * knows it. An empty answer gets the failure note (#501 1c-0a).
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import type { DurableConfigView } from "./config-view.js";

export const options = z.object({
  /** The `answer` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `answer` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type AnswerOptions = z.output<typeof options>;

/**
 * `model: "{{models.answer}}"` (`models.answer || models.default`, the phase's
 * own key being the same); no `variant:`, so `variants.answer || variants.default`.
 */
export function configLayer(cfg: DurableConfigView): Partial<AnswerOptions> {
  return {
    model: cfg.models.answer || cfg.models.default || "",
    variant: cfg.variants.answer || cfg.variants.default || "",
  };
}

/** The YAML's `messages`. */
export const START_NOTE = "Researching and drafting an answer...";
export const FAILURE_NOTE = "I couldn't put together an answer — see the logs for details.";

export async function run(ctx: WorkflowContext<AnswerOptions>, opts: AnswerOptions = ctx.options): Promise<WorkflowOutcome> {
  await ctx.notify("start-note", START_NOTE);
  const answer = await ctx.agent("answer", {
    prompt: "prompts/answer.md",
    skills: ["issue-answer"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "issues-write",
    webSearch: true,
    unrestrictedEgress: true,
  });
  if (!answer.success || !answer.output.trim()) {
    await ctx.notify("failure-note", FAILURE_NOTE);
    return { success: false, summary: answer.error || (answer.success ? "empty answer" : `answer failed (${answer.stopReason ?? "unknown"})`) };
  }
  // Passed as a var, never as the template: `{{…}}` in the answer must be posted as written.
  await ctx.notify("post-answer", "{{answer}}", { answer: answer.output.trim() });
  return { success: true, summary: "Answered" };
}

export const definition = defineWorkflow({
  name: "answer",
  version: "1",
  description:
    "Answer a question issue directly: research the repo and the web, then post a single sourced answer comment and label the issue `question`. No PR. The harness posts the agent's final message (`answerResult`) — to the issue for GitHub runs, into the thread for Slack runs. The skill never posts it.",
  options,
  policy: { gitAccess: "issues-write", workspace: "per-run" },
  // Verbatim from the YAML: the router still reads the YAML's copy until the cut-over.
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
  run: (ctx) => run(ctx),
});
