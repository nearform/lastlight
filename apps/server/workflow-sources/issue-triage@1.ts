/**
 * `issue-triage` on the durable engine (#435 Phase 2, the first port).
 *
 * One agent step, `triage`, on the `issue-triage` skill (model
 * `models.triage`). The `TRIAGE_COMPLETE` marker check is its `parse`: a turn
 * that succeeds without signing off fails the run.
 *
 * Anyone who can open an issue starts this run, so the turn's GitHub token
 * only reads. It decides; the harness acts: the final message's
 * `issue-actions` block (labels, close/reopen) and its text (the comment) go
 * to the run's own issue through `ISSUE_ACTIONS_EFFECT`, step `apply`.
 *
 * A Jira ticket is triaged the same way (#501 phase 4): the trigger label, or
 * a mention asking for triage, one at a time per ticket. The turn reads the
 * ticket from its context, and step `apply` goes through
 * `JIRA_TICKET_ACTIONS_EFFECT` instead: the state labels and the comment, never
 * a close.
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import {
  issueIsWork,
  reporterRetriage,
  slackRepoTarget,
  modelFor,
  variantFor,
  issueRunLimited,
  isJiraRun,
  oneTriagePerTicket,
  ISSUE_ACTIONS_EFFECT,
  JIRA_TICKET_ACTIONS_EFFECT,
  parseIssueActions,
  hasIssueActions,
  issueActionsArgs,
  type DurableConfigView,
  type IssueActionsResult,
  type JiraTicketActionsResult,
} from "lastlight-core/workflows";

export const options = z.object({
  /** The `triage` turn's model; empty = the executor's default (`models.default`). */
  model: z.string().default(""),
  /** The `triage` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type IssueTriageOptions = z.output<typeof options>;

/**
 * The run's config as an option layer: `models.triage || models.default`, and the
 * same chain for `variants`. `cfg` is the EFFECTIVE config (the repo layer
 * already folded in), read once at dispatch.
 */
export function configLayer(cfg: DurableConfigView): Partial<IssueTriageOptions> {
  return {
    model: modelFor(cfg, "triage", "triage"),
    variant: variantFor(cfg, undefined, "triage"),
  };
}

/** The `TRIAGE_COMPLETE` sign-off the `issue-triage` skill ends on. */
export interface TriageReport {
  repo?: string;
  triaged?: number;
  labelled?: number;
  commented?: number;
}

const MARKER = "TRIAGE_COMPLETE";

/**
 * Posted when the triage fails, as `answer` and `issue-comment` post theirs: a
 * failed triage was otherwise silent on the issue or ticket. On Jira, where
 * someone asked for it, it says how to ask again.
 */
export const FAILURE_NOTE = "I couldn't triage this — see the logs for details.";
export const JIRA_FAILURE_NOTE = `${FAILURE_NOTE} Mention me and ask for triage to try again.`;

/**
 * Read the sign-off line. Throws when there is none, which becomes the step's
 * `parseError`. Like the YAML's `requires_marker`, the marker may sit anywhere
 * in the output; the counts are best-effort (the YAML never read them).
 */
export function parseTriageReport(output: string): TriageReport {
  const line = output.split("\n").find((l) => l.includes(MARKER));
  if (line === undefined) throw new Error(`phase produced no outcome — missing completion marker "${MARKER}"`);
  const report: TriageReport = {};
  for (const [, key, value] of line.slice(line.indexOf(MARKER) + MARKER.length).matchAll(/(\w+)=(\S+)/g)) {
    if (key === "repo") report.repo = value;
    else if (key === "triaged" || key === "labelled" || key === "commented") {
      const n = Number(value);
      if (Number.isInteger(n) && n >= 0) report[key] = n;
    }
  }
  return report;
}

/** The final message less the marker line: what is posted on the issue. */
function triageCommentText(output: string): string {
  return output
    .split("\n")
    .filter((l) => !l.includes(MARKER))
    .join("\n");
}

export async function run(ctx: WorkflowContext<IssueTriageOptions>, opts: IssueTriageOptions = ctx.options): Promise<WorkflowOutcome> {
  const triage = await ctx.agent("triage", {
    skills: ["issue-triage"],
    // A ticket's labels, type, priority and status are in its context text.
    context: isJiraRun(ctx.vars) ? ["owner", "repo", "jira", "contextSnapshot"] : ["owner", "repo", "issueNumber", "issueLabels", "contextSnapshot"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    // The issue is anyone's: the token only reads, and the harness applies
    // what the turn decided (below).
    access: "read",
    parse: parseTriageReport,
  });
  const failed = async (summary: string): Promise<WorkflowOutcome> => {
    await ctx.notify("failure-note", isJiraRun(ctx.vars) ? JIRA_FAILURE_NOTE : FAILURE_NOTE);
    return { success: false, summary };
  };
  if (!triage.success) return failed(triage.error || `triage failed (${triage.stopReason ?? "unknown"})`);
  if (!triage.value) return failed(triage.parseError ?? `missing completion marker "${MARKER}"`);
  const { triaged, labelled, commented } = triage.value;
  const { text, actions } = parseIssueActions(triageCommentText(triage.output));
  if (isJiraRun(ctx.vars)) {
    // The effect applies the state labels and the comment, and refuses anything else (a close included).
    if (text || hasIssueActions(actions)) {
      const applied = (await ctx.effect("apply", JIRA_TICKET_ACTIONS_EFFECT, issueActionsArgs(actions, text))) as unknown as JiraTicketActionsResult;
      if (!applied.ok) return failed(`Could not apply the triage to the ticket: ${applied.error}`);
    }
  } else if (typeof ctx.vars.issueNumber === "number" && ctx.vars.issueNumber > 0 && (text || hasIssueActions(actions))) {
    const applied = (await ctx.effect("apply", ISSUE_ACTIONS_EFFECT, issueActionsArgs(actions, text))) as unknown as IssueActionsResult;
    if (!applied.ok) return failed(`Could not apply the triage to the issue: ${applied.error}`);
  }
  return {
    success: true,
    summary: `Triaged: ${triaged ?? "?"} triaged, ${labelled ?? "?"} labelled, ${commented ?? "?"} commented`,
  };
}

export const definition = defineWorkflow({
  name: "issue-triage",
  version: "1",
  description:
    "Triage a GitHub issue or a Jira ticket: read it, classify it, label it, and act on stale or incomplete reports. One agent invocation, no PR.",
  options,
  policy: { gitAccess: "read", workspace: "per-run" },
  // What the classifier and router read for this workflow (`catalog.ts`).
  classification: {
    intent: "triage",
    description: [
      'TRIAGE — The user is ASKING YOU to classify and LABEL one specific GitHub issue: "triage cliftonc/repo#42", "can you triage this?" on an issue, "re-triage this now that I\'ve added detail". The deliverable is LABELS AND LABEL-DRIVEN ACTIONS on that issue — never an answer, a summary, or a list.',
      "TRIAGE NEEDS ONE ISSUE. It is not a repo-wide sweep: it acts on the issue named in the message, or the issue the comment is on. A request naming only a repo has no target, so it is not TRIAGE.",
      'A QUESTION ABOUT ISSUES IS CHAT, NOT TRIAGE. "which issues are overdue / stale / unassigned / oldest?", "how many open bugs are there?", "what\'s in the backlog?" all ask for an ANSWER, and chat reads issues and their comments from GitHub directly. Mentioning "issues" and a repo in one sentence is not a triage request — wanting labels changed is. This is the same downgrade QUESTION makes, and it is the one that matters here, because a question about issues is lexically almost identical to a request to triage them.',
      "",
    ].join("\n"),
    examples: [
      '"triage cliftonc/drizzle-cube#42" → INTENT: TRIAGE, REPO: cliftonc/drizzle-cube, ISSUE: 42, REASON: NONE',
      '"could you triage this?" with ISSUE TITLE "Crash on empty CSV" → INTENT: TRIAGE, REPO: NONE, ISSUE: NONE, REASON: NONE',
      '"Are there any issues in cliftonc/drizzle-cube that are overdue?" → INTENT: CHAT, REPO: cliftonc/drizzle-cube, ISSUE: NONE, REASON: NONE',
      '"how many open bugs does cliftonc/drizzle-cube have?" → INTENT: CHAT, REPO: cliftonc/drizzle-cube, ISSUE: NONE, REASON: NONE',
      '"whats the oldest untriaged issue in cliftonc/drizzle-cube?" → INTENT: CHAT, REPO: cliftonc/drizzle-cube, ISSUE: NONE, REASON: NONE',
    ],
  },
  chat: {
    trigger: "triage owner/repo#N",
    summary: "Triage one issue — classify and label it",
    deflect: ["triage this issue", "triage <repo>#<n>", "label this issue"],
  },
  on: [
    // Anyone can open, reopen or comment on an issue: each event path is
    // capped per author and per repo (`triageLimits`).
    { event: "issue.opened", guard: issueIsWork },
    { event: "issue.reopened", guard: issueRunLimited },
    // A reporter's (or maintainer's) answer before a build re-opens triage.
    { event: "comment.created", guard: reporterRetriage },
    // A Jira ticket (#501 phase 4): the trigger label, or a mention asking for
    // triage (which always re-runs it), one triage per ticket at a time.
    { event: "ticket.labeled", guard: oneTriagePerTicket },
    { intent: "triage", in: ["jira"], guard: oneTriagePerTicket },
    {
      intent: "triage",
      in: ["slack"],
      guard: slackRepoTarget({
        missing: "Which issue should I triage? e.g. `triage cliftonc/repo#42`",
        // One issue only: a dispatch with no issue hands a single-issue workflow an empty target.
        requireIssue: (repo) =>
          `Which issue in ${repo}? Triage works on one issue — e.g. \`triage ${repo}#42\`. To ask *about* a repo's issues, just ask me directly and I'll look them up.`,
      }),
    },
  ],
  assets: { prompts: [], skills: ["issue-triage"] },
  run: (ctx) => run(ctx),
});
