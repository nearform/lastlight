/**
 * The built-in trigger guards (#435 Phase 6, slice 2c): each one of the
 * router's per-branch policies, as a guard a workflow's `on:` matcher names.
 * They reproduce `engine/router.ts` exactly — same helpers (`./policy.ts`),
 * same skip reasons and reply text — so the router rewrite (2e) changes no
 * routing. Exported to workflows through `lastlight-core/workflows`.
 *
 * Never import `workflows/catalog.ts` or the classifier here (see `./guard.ts`).
 */

import { getAnswerLimits, getTriageLimits, getBotLogin, getBotName, getDependencyBotLogins, isAutonomousRepo, stageWorkflow } from "../../config/config.js";
import { logger } from "../../logging/logger.js";
import { isManagedRepo } from "../../managed-repos.js";
import { isDependencyPr } from "../../cron/dependabot-discovery.js";
import type { EventEnvelope } from "../../connectors/types.js";
import { jiraThreadRootOf } from "../../notify/run-subject.js";
import { defineGuard, type Guard, type GuardInput } from "./guard.js";
import { runRateLimiter, type RunLimits } from "./run-limits.js";
import {
  MAINTAINER_ROLES,
  botMatchers,
  managedRepoGate,
  reviewRequestLabels,
  stageForLabel,
  unmanagedRepoReply,
} from "./policy.js";

const log = logger("trigger-guards");

// ── issue.opened: question or work (one memoised classifier call) ─────────

/**
 * `issue.opened` that the classifier reads as a pure question (→ `answer`),
 * within `answerLimits`: anyone who can open an issue can start one, so runs
 * of this workflow are capped per issue author and per repo over the last
 * hour. The check reserves the slot in the same step (`run-limits.ts`), so a
 * burst of issues cannot all pass one stale count. An engaged limit is
 * logged, never commented: telling the author would only say when to try
 * again.
 */
export const issueIsQuestion: Guard = defineGuard("issueIsQuestion", ({ facts, event, workflow, deps }) =>
  withinLimits(workflow.name, event, deps.db, getAnswerLimits(), "answerLimits", async () =>
    (await facts.issueIsQuestion()) ? undefined : "the issue is work, not a question",
  ),
);

/**
 * Reserve a run of `workflowName` for this event's author and repo, or the
 * skip naming the limit it would exceed. A failed count admits (the limit
 * bounds spend; a read error must not silently drop the event), but the
 * process's own reservations still cap a burst.
 */
async function withinLimits(
  workflowName: string,
  event: EventEnvelope,
  db: GuardInput["deps"]["db"],
  limits: RunLimits,
  label: string,
  /**
   * What else must hold for the run (a model call: is this a question?),
   * answering a skip reason or undefined. Asked only when no limit is
   * already engaged, so an author past the limit costs no model call; the
   * reservation follows it.
   */
  precondition?: () => Promise<string | undefined>,
): Promise<{ run: true } | { run: false; reason: string }> {
  if (!event.repo) return precondition ? skipUnless(await precondition()) : { run: true };
  const ticket = await runRateLimiter().read(db, workflowName, event.repo, event.sender || undefined, limits, label, (err) =>
    log.warn("Could not count runs; limiting on this process's own count", { workflow: workflowName, repo: event.repo, err }),
  );
  let limited = ticket.check();
  if (!limited && precondition) {
    // The model call costs whether or not it admits the run, so it spends a
    // budget of its own first: a refused classification reserves no run.
    limited = await classifierBudget(workflowName, event.repo, event.sender || undefined, limits, label);
    if (!limited) {
      const refused = await precondition();
      if (refused) return { run: false, reason: refused };
    }
  }
  limited ??= ticket.reserve();
  if (limited) {
    log.warn("Run rate-limited", { workflow: workflowName, repo: event.repo, author: event.sender, limit: limited });
    return { run: false, reason: `rate limited: ${limited}` };
  }
  return { run: true };
}

/**
 * Classifier calls a guard's precondition may make per admitted run the limits
 * allow: a run limit of 5 per author per hour allows 10 classifications of
 * that author's issues or comments, whatever the model answers.
 */
export const CLASSIFIER_CALLS_PER_RUN = 2;

/**
 * Reserve one classifier call for this author and repo against
 * {@link CLASSIFIER_CALLS_PER_RUN} × `limits`, or the limit it would exceed.
 * Counted in this process only (a classification leaves no row), so a restart
 * clears it; the run limits still bound what is admitted.
 */
async function classifierBudget(workflowName: string, repo: string, author: string | undefined, limits: RunLimits, label: string): Promise<string | undefined> {
  const budget: RunLimits = {
    perAuthorPerHour: limits.perAuthorPerHour * CLASSIFIER_CALLS_PER_RUN,
    perRepoPerHour: limits.perRepoPerHour * CLASSIFIER_CALLS_PER_RUN,
  };
  // No db: reservations only. `reserve` checks and reserves in one tick.
  return runRateLimiter().reserve(undefined, `${workflowName}:classifier`, repo, author, budget, `${label} classifier calls (×${CLASSIFIER_CALLS_PER_RUN})`);
}

function skipUnless(refused: string | undefined): { run: true } | { run: false; reason: string } {
  return refused ? { run: false, reason: refused } : { run: true };
}

/**
 * `issue.opened` that is work (→ `issue-triage`): not a question — or, when no
 * enabled workflow takes questions (`issueIsQuestion`), every issue, with no
 * classifier call. Within `triageLimits`, as `issueIsQuestion` is within
 * `answerLimits`: anyone can open an issue.
 */
export const issueIsWork: Guard = defineGuard("issueIsWork", ({ facts, catalog, event, workflow, deps }) =>
  withinLimits(workflow.name, event, deps.db, getTriageLimits(), "triageLimits", async () =>
    catalog.hasMatcher("issueIsQuestion") && (await facts.issueIsQuestion()) ? "the issue is a question" : undefined,
  ),
);

/**
 * Any other event anyone can cause on an issue (a reopen → `issue-triage`),
 * within `triageLimits`.
 */
export const issueRunLimited: Guard = defineGuard("issueRunLimited", ({ event, workflow, deps }) =>
  withinLimits(workflow.name, event, deps.db, getTriageLimits(), "triageLimits"),
);

// ── issue.labeled: the autonomy pipeline ──────────────────────────────────

/**
 * The label-driven pipeline: the added label enters a configured autonomy
 * stage, the repo is on the autonomy allow-list, and this workflow is the one
 * that stage dispatches. Runs with `_stage`. A label that enters no stage is
 * dropped here — guard 1 of the loop-safety argument (the harness's own stage
 * writes never re-trigger the pipeline); see the router's `issue.labeled`.
 */
export const autonomyStage: Guard = defineGuard("autonomyStage", ({ event, workflow }) => {
  const entered = stageForLabel(event.addedLabel);
  if (!entered) return { run: false, reason: `label ${event.addedLabel ?? "(none)"} enters no autonomy stage` };
  if (!event.repo || !isAutonomousRepo(event.repo)) {
    return { run: false, reason: `${event.repo ?? "this repo"} is not on the autonomy allow-list` };
  }
  const target = stageWorkflow(entered.stage);
  if (target !== workflow.name) return { run: false, reason: `stage ${entered.name} dispatches ${target}` };
  return { run: true, context: { _stage: entered.name } };
});

// ── pull requests ─────────────────────────────────────────────────────────

/** `pr.labeled` with a label that requests a review: the operator's `review.requestLabel` or the repo's. */
export const reviewRequestLabel: Guard = defineGuard("reviewRequestLabel", async ({ event, workflow, deps }) => {
  const labels = await reviewRequestLabels(workflow.name, event, deps);
  if (!event.addedLabel || !labels.has(event.addedLabel)) {
    return { run: false, reason: `label ${event.addedLabel ?? "(none)"} does not request a review` };
  }
  return { run: true };
});

/** `pr.review_requested` naming us (our login or our name), not somebody else. */
export const requestedFromBot: Guard = defineGuard("requestedFromBot", ({ event }) => {
  if (event.requestedReviewer !== getBotLogin() && event.requestedReviewer !== getBotName()) {
    return { run: false, reason: `review requested from ${event.requestedReviewer ?? "(unknown)"}, not us` };
  }
  return { run: true };
});

/** A check-outcome event on a dependency-update PR (the connector's `isDependencyPr`). */
export const dependencyPr: Guard = defineGuard("dependencyPr", ({ event }) =>
  event.isDependencyPr ? { run: true } : { run: false, reason: "not a dependency-update PR" },
);

/**
 * A check-outcome event on any other PR. A dependency PR is the
 * `dependencyPr` matcher's, and ignored when no enabled workflow declares one
 * (the router's "no workflow claims the dependabot-ci-fix intent").
 */
export const notDependencyPr: Guard = defineGuard("notDependencyPr", ({ event, catalog }) => {
  if (!event.isDependencyPr) return { run: true };
  return {
    run: false,
    reason: catalog.hasMatcher("dependencyPr")
      ? "a dependency-update PR (its dependency workflow takes it)"
      : "no workflow claims the dependabot-ci-fix intent",
  };
});

// ── `@bot retry` ──────────────────────────────────────────────────────────

/**
 * Is a COMMENT's PR a dependency-update PR? The cheap author predicate: a
 * comment envelope carries the PR's author (`issueAuthor`, GitHub's
 * `issue.user.login`), checked against `dependencies.botLogins` (the connector
 * computes `isDependencyPr` only on the check-suite routes).
 */
function commentOnDependencyPr(event: EventEnvelope): boolean {
  return isDependencyPr({ authorLogin: event.issueAuthor ?? "", draft: false }, getDependencyBotLogins());
}

/** The recorded "go again" (`_retry`), consumed by the dispatcher's `resolvePrState`. */
function retryContext({ event, command }: GuardInput): Record<string, unknown> {
  const note = (command?.rest ?? "").trim();
  return { _retry: { via: "comment" as const, by: event.sender, ...(note ? { note } : {}) } };
}

/** `@bot retry` on a dependency-update PR (→ the dependency fix workflow). */
export const retryDependency: Guard = defineGuard("retryDependency", (input) =>
  commentOnDependencyPr(input.event)
    ? { run: true, context: retryContext(input) }
    : { run: false, reason: "not a dependency-update PR" },
);

/**
 * `@bot retry` on any other PR (→ `pr-fix`) — and on a dependency PR when no
 * enabled workflow declares `retryDependency`, as the router's `?? pr_fix`
 * fallback did.
 */
export const retryNonDependency: Guard = defineGuard("retryNonDependency", (input) => {
  if (commentOnDependencyPr(input.event) && input.catalog.hasMatcher("retryDependency")) {
    return { run: false, reason: "a dependency-update PR (its dependency workflow takes the retry)" };
  }
  return { run: true, context: retryContext(input) };
});

// ── comments ──────────────────────────────────────────────────────────────

/**
 * Reporter-driven re-triage (pre-build only): a plain (non-@mention) comment
 * on an ISSUE re-opens triage when it answers a `needs-info` request (from the
 * author or a maintainer) or when the author adds substantive information (one
 * memoised classifier call). Runs with `{ mode: "retriage", commentBody }`.
 */
export const reporterRetriage: Guard = defineGuard("reporterRetriage", async ({ event, deps, facts, workflow }) => {
  const skip = { run: false as const, reason: "not a reporter update before a build" };
  if (!deps.db || !event.issueNumber || event.prNumber) return skip;
  if (botMatchers(getBotName()).mention.test(event.body)) return skip;
  const triggerId = `${event.repo}#${event.issueNumber}`;
  if (await deps.db.runs.hasRunForTrigger(triggerId, "build")) return skip;
  const isAuthor = !!event.issueAuthor && event.sender === event.issueAuthor;
  const isMaintainer = MAINTAINER_ROLES.has(event.authorAssociation || "");
  const hasNeedsInfo = (event.labels || []).includes("needs-info");
  if (!(hasNeedsInfo && (isAuthor || isMaintainer)) && !isAuthor) return skip;
  const ok = { run: true as const, context: { mode: "retriage", commentBody: event.body } };
  // A maintainer's answer is not capped (and asks no model); the reporter's
  // is, as an issue is, and the limit is checked before the adds-info call.
  if (hasNeedsInfo && isMaintainer) return ok;
  const addsInfo = async () => (hasNeedsInfo || (await facts.addsInfo()) ? undefined : skip.reason);
  if (isMaintainer) return (await addsInfo()) ? skip : ok;
  const limited = await withinLimits(workflow.name, event, deps.db, getTriageLimits(), "triageLimits", addsInfo);
  return limited.run ? ok : limited;
});

/**
 * A comment on the per-run security-scan SUMMARY issue (`security-scan`
 * label, opened by the bot): every intent there is feedback on the scan. A
 * label is no proof of authorship, so an issue anyone else opened is never a
 * summary, whatever it is labelled. Broken-out sub-issues carry `security` +
 * a severity, not `security-scan`, and route normally.
 */
export const securityScanSummary: Guard = defineGuard("securityScanSummary", ({ event }) =>
  (event.labels || []).includes("security-scan") && event.issueAuthor?.toLowerCase() === getBotLogin().toLowerCase()
    ? { run: true }
    : { run: false, reason: "not a security-scan summary issue" },
);

// ── Slack ─────────────────────────────────────────────────────────────────

export type SlackRepoTargetOptions =
  /** No repo named: skip, so chat answers (the classifier over-fired on an imperative). */
  | { noRepo: "skip" }
  /**
   * No repo named: reply with `missing`. `requireIssue` makes an issue number
   * required too, replying with its text for the named repo.
   */
  | { missing: string; requireIssue?: (repo: string) => string };

/**
 * A Slack request that targets a repo: the repo the classifier extracted must
 * be managed (else the unmanaged-repo reply). What happens when none is named
 * is per workflow (`noRepo: "skip"` or a `missing` prompt).
 */
export function slackRepoTarget(options: SlackRepoTargetOptions): Guard {
  return defineGuard("slackRepoTarget", ({ classified }) => {
    const repo = classified?.repo;
    if ("noRepo" in options) {
      if (!repo) return { run: false, reason: "no repo named" };
      return isManagedRepo(repo) ? { run: true } : { reply: unmanagedRepoReply(repo) };
    }
    const gate = managedRepoGate(repo, options.missing);
    if (!gate.ok) return { reply: gate.reply };
    if (options.requireIssue && !classified?.issueNumber) return { reply: options.requireIssue(gate.repo) };
    return { run: true };
  });
}

/**
 * A Slack build request: a managed repo, as {@link slackRepoTarget} with
 * `noRepo: "skip"`, and not an issue that already has a build in progress
 * ({@link oneBuildPerIssue}).
 */
export const slackBuildTarget: Guard = defineGuard("slackBuildTarget", async (input) => {
  const target = await SLACK_BUILD_REPO.evaluate(input);
  return "run" in target && target.run ? oneBuildPerIssue.evaluate(input) : target;
});
const SLACK_BUILD_REPO = slackRepoTarget({ noRepo: "skip" });

/** A Slack request whose repo is optional — but a named one must be managed (an overlay intent, #164). */
export const slackRepoOptional: Guard = defineGuard("slackRepoOptional", ({ classified }) => {
  const repo = classified?.repo;
  return repo && !isManagedRepo(repo) ? { reply: unmanagedRepoReply(repo) } : { run: true };
});

/**
 * One active run of a workflow per Jira ticket (#501): asked for another while
 * one is in progress, the requester is told so (`busy`) and, once the running
 * one has a thread, pointed at it (`ask` … "in [its thread](…)"). Each
 * workflow gets its own named guard from this, so the trigger table and the
 * manifest say which one guards what.
 */
function onePerTicket(name: string, busy: string, ask: string): Guard {
  return defineGuard(name, async ({ event, workflow, deps }) => {
    const jira = event.jira;
    if (!jira || !deps.db) return { run: true };
    const active = await deps.db.runs.activeForTrigger([workflow.name], `jira:${jira.site}:${jira.key}`);
    if (!active) return { run: true };
    const root = jiraThreadRootOf(active);
    const pointer = root ? `: ${ask} in [its thread](${jira.url}?focusedCommentId=${root})` : "";
    return { reply: `${busy}${pointer}. I can start another once it's done.` };
  });
}

/**
 * One exploration per Jira ticket at a time (#501, 2b). The reply gate's lookup
 * takes a ticket's newest waiting gate, so a second exploration would take the
 * first one's answers.
 */
export const oneExplorationPerTicket: Guard = onePerTicket(
  "oneExplorationPerTicket",
  "An exploration is already in progress on this ticket",
  "answer its latest question",
);

/**
 * One build per Jira ticket at a time (#501, phase 3). Nothing else keeps a
 * second build off a ticket: the PR run lock covers only PR-scoped workflows,
 * the build gate only autonomy stages, and the dispatcher's generic "already
 * running" check never matches a durable run. And a second build would delete
 * the first one's checkout (`build`'s workspace is `per-target-recreate`, keyed
 * on the ticket) and push to the same branch.
 */
export const oneBuildPerTicket: Guard = onePerTicket(
  "oneBuildPerTicket",
  "A build is already in progress on this ticket",
  "follow it",
);

/**
 * One triage per Jira ticket at a time (#501, phase 4): the label and a
 * mention arriving together would otherwise post two triages.
 */
export const oneTriagePerTicket: Guard = onePerTicket(
  "oneTriagePerTicket",
  "I'm already triaging this ticket",
  "its result will be",
);

/**
 * One build per GitHub issue at a time (#633), the issue half of
 * {@link oneBuildPerTicket}: a second build would delete the first one's
 * checkout (`build`'s workspace is `per-target-recreate`, keyed on the issue)
 * while it waits at a gate, and push to the same branch. The issue is the
 * event's on GitHub, or the one a Slack request names; both builds are keyed
 * `owner/repo#N` (the dispatcher's `handleBuild` passes no Slack trigger id).
 * A request naming no issue is not this guard's to stop.
 */
export const oneBuildPerIssue: Guard = defineGuard("oneBuildPerIssue", async ({ event, surface, classified, workflow, deps }) => {
  const fromSlack = surface === "slack";
  const repo = fromSlack ? classified?.repo : event.repo;
  const issue = fromSlack ? classified?.issueNumber : event.issueNumber;
  if (!repo || !issue || !deps.db) return { run: true };
  const active = await deps.db.runs.activeForTrigger([workflow.name], `${repo}#${issue}`);
  if (!active) return { run: true };
  const where = fromSlack ? `on [${repo}#${issue}](https://github.com/${repo}/issues/${issue}): follow it there` : "on this issue: follow it above";
  return { reply: `A build is already in progress ${where}. I can start another once it's done.` };
});
