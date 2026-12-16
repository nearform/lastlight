/**
 * Dispatching a run against an issue (or a run with no PR at all): the
 * issue-side twin of `./pr-dispatch.ts`, for both engines' branches of
 * `dispatchWorkflow`.
 *
 * - {@link resolveDefaultBaseBranch}: the `{{baseBranch}}` a run gets when
 *   no PR named one (the repo's real default branch, `main` when that read
 *   fails). Both branches call it.
 * - {@link resolveIssueCheckout}: the durable branch's checkout: the
 *   `{{branch}}` the run works on, the branch the sandbox pre-clones, the
 *   base, and where its handoff docs live (`{{issueDir}}` plus the
 *   build-asset key). The YAML engine resolves the same facts inside
 *   `runSimpleWorkflow` (`resolveRunBranch`, `artifactIssueDir`), so this
 *   composes those two functions rather than copying them.
 *
 * - {@link enrichIssueThread}: the issue's real body and comment thread,
 *   screened once, as `combinedContext`, for the workflows whose agents need
 *   the whole history (`build`, `pr-fix`, `explore`). Both branches call it:
 *   the YAML one for {@link ISSUE_THREAD_WORKFLOWS}, the durable one for a
 *   definition whose `policy.enrichIssueThread` is set.
 *
 * - {@link gateIssueDispatch}: the BUILD (stage) dispatch gate around
 *   `./build-gate.ts`, for both branches: a stage dispatch is gated (in-flight
 *   lock, already-built, hold, concurrency and spend budgets, #512's
 *   per-repo autonomy setting read through `isAutonomousRepo`), and a let-through
 *   one is stamped `_autonomous` plus the stage's `_autonomyGates`. The issue
 *   twin of `pr-dispatch.ts`'s `gatePrDispatch`.
 * - {@link effectiveRunApproval} / {@link buildContextSnapshot}: the parts of
 *   `runSimpleWorkflow`'s template context a durable run freezes at dispatch.
 */

import type { ExecutorConfig, LoggerPort } from "lastlight-workflow-engine";
import { logger } from "../logging/logger.js";
import { buildAssetIssueKey } from "../state/build-assets.js";
import { artifactIssueDir, composeRunApproval, resolveRunBranch } from "../workflows/simple.js";
import type { ApprovalGateConfig } from "../workflows/runner.js";
import type { StateDb } from "../state/db.js";
import { applyBuildDispatchGate, type BuildGateResult } from "./build-gate.js";
import type { GitHubClient } from "./github/github.js";
import { flagPrefix, screenForInjection } from "./screen/screen.js";
import type { JiraClient } from "./jira/client.js";
import { readJiraTicket } from "./jira/ticket-context.js";

const dispatchLog = logger("dispatch");

/**
 * The repo's default branch, for a run whose dispatch named no base (no PR,
 * or a PR read that did not learn it). Without it, everything that diffs
 * against the base (the reviewer prompt's `git … {{baseBranch}}..HEAD`)
 * assumes `main` and breaks on a `master`-default repo. Best-effort: a failed
 * read falls back to `main`, so the template still renders a valid ref.
 * Undefined when there is nothing to ask (no client, or no repo).
 */
export async function resolveDefaultBaseBranch(
  github: Pick<GitHubClient, "getDefaultBranch"> | null,
  owner: string,
  repo: string,
  meta: { workflowName: string; log?: LoggerPort } = { workflowName: "" },
): Promise<string | undefined> {
  if (!github || !owner || !repo) return undefined;
  try {
    return await github.getDefaultBranch(owner, repo);
  } catch (err: unknown) {
    (meta.log ?? dispatchLog).warn("Could not resolve default branch; assuming main", {
      workflowName: meta.workflowName,
      repo: `${owner}/${repo}`,
      err,
    });
    return "main";
  }
}

export interface IssueCheckoutRequest {
  workflowName: string;
  /** The new `workflow_runs` id: it keys a no-issue run's branch and asset dir. */
  runId: string;
  owner: string;
  repo: string;
  /** The issue or PR number (`issueNumber ?? prNumber`), if the run has one. */
  number?: number;
  /** The run's Jira ticket (`KAN-7`), with no number: names the branch and asset dir after it. */
  ticketKey?: string;
  issueTitle?: string;
  /** The PR checkout's pre-clone branch (`preparePrDispatch`): it wins, as on the YAML path. */
  prePopulateBranch?: string;
  /** The PR checkout's base, when it learned one. Else the repo default is read. */
  baseBranch?: string;
  /** The definition's `policy.prepopulateSynthBranch`. */
  prepopulateSynthBranch: boolean;
  config: Pick<ExecutorConfig, "buildAssets" | "sandbox">;
}

export interface IssueCheckout {
  /** `{{branch}}`: the PR head, else the synthesized `lastlight/N-<slug>`. */
  branch: string;
  /** What the sandbox pre-clones (cwd = the checkout). Undefined: no pre-clone. */
  prePopulateBranch?: string;
  baseBranch?: string;
  /** `{{issueDir}}`: the agent-facing path of the run's handoff docs (may start `../`). */
  issueDir: string;
  /** The build-asset store key (`issue-N`, or the no-issue stem). */
  issueKey: string;
}

/**
 * The checkout of a durable run, resolved once at dispatch and frozen into
 * its input (decision 20), so every execution works on the same branch and
 * docs directory. A durable dispatch always creates a fresh row, so there is
 * no stored branch to pin to (the YAML path's reuse case).
 */
export async function resolveIssueCheckout(
  req: IssueCheckoutRequest,
  deps: { github: Pick<GitHubClient, "getDefaultBranch"> | null; log?: LoggerPort },
): Promise<IssueCheckout> {
  const { branch, prePopulateBranch } = resolveRunBranch({
    requestPrePopulateBranch: req.prePopulateBranch,
    issueNumber: req.number,
    issueTitle: req.issueTitle,
    workflowName: req.workflowName,
    workflowId: req.runId,
    ticketKey: req.ticketKey,
    prepopulateSynthBranch: req.prepopulateSynthBranch,
  });
  const issueKey = buildAssetIssueKey(req.workflowName, req.number, req.runId, req.ticketKey);
  const baseBranch =
    req.baseBranch ??
    (await resolveDefaultBaseBranch(deps.github, req.owner, req.repo, { workflowName: req.workflowName, log: deps.log }));
  return {
    branch,
    ...(prePopulateBranch ? { prePopulateBranch } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    issueDir: artifactIssueDir(req.config, issueKey, !!prePopulateBranch),
    issueKey,
  };
}

/**
 * The YAML workflows whose dispatch fetches the issue thread. The YAML has no
 * key for it, so this is a name set; a durable port declares
 * `policy.enrichIssueThread`, pinned to this set by its parity test.
 */
export const ISSUE_THREAD_WORKFLOWS: ReadonlySet<string> = new Set(["build", "pr-fix", "explore"]);

/**
 * For workflows whose agent needs the whole issue history (a build greenlit
 * by "@last-light lets build this!" needs the spec an explore wrote in earlier
 * comments): fetch the issue's real body and its comment thread, join them
 * into one blob, and screen that blob in ONE call.
 *
 * One call, not one per comment: screening per comment fanned out N
 * concurrent model calls and, on a busy issue (16+ comments), exhausted memory
 * and tripped the EventEmitter listener cap.
 *
 * For a comment-triggered run the envelope's `body` is the triggering comment,
 * not the issue body, which is why the real body is fetched here. The caller
 * sets `combinedContext` to the result and clears `issueBody`, so nothing
 * renders the body twice. Undefined when there is nothing to fetch, nothing
 * came back, or the fetch failed (non-fatal: the run keeps the envelope's
 * context).
 */
export async function enrichIssueThread(
  github: Pick<GitHubClient, "getIssueBody" | "listIssueComments"> | null,
  req: { owner: string; repo: string; issueNumber?: number },
  deps: { log?: LoggerPort; screen?: (text: string) => Promise<{ flagged: boolean; reason?: string }> } = {},
): Promise<string | undefined> {
  const log = deps.log ?? dispatchLog;
  const screen = deps.screen ?? ((text: string) => screenForInjection(text));
  const { owner, repo, issueNumber } = req;
  if (!github || !issueNumber || !owner || !repo) return undefined;
  try {
    const [trueIssueBody, comments] = await Promise.all([
      github.getIssueBody(owner, repo, issueNumber),
      github.listIssueComments(owner, repo, issueNumber),
    ]);
    const formattedComments = comments
      .filter((c) => c.body.trim())
      .map((c) => `--- @${c.user} (${c.createdAt}) ---\n${c.body}`)
      .join("\n\n");
    const combinedContext = [
      trueIssueBody ? `# Issue body\n\n${trueIssueBody}` : "",
      formattedComments ? `# Issue thread (oldest → newest)\n\n${formattedComments}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    if (!combinedContext) return undefined;
    const verdict = await screen(combinedContext);
    if (verdict.flagged) {
      log.warn("Screener flagged combined issue context", {
        repo: `${owner}/${repo}`,
        issueNumber,
        reason: verdict.reason || "no reason",
      });
      return `${flagPrefix(verdict.reason)}${combinedContext}`;
    }
    return combinedContext;
  } catch (err: unknown) {
    log.warn("Failed to fetch/screen issue context", { err });
    return undefined;
  }
}

/**
 * {@link enrichIssueThread} for a Jira ticket (#501 §6): the ticket text and
 * its latest comments, read as the router reads them (`readJiraTicket`), then
 * screened in one call. The triggering comment stays out: it is the run's
 * `commentBody`. Undefined when the ticket couldn't be read (non-fatal: the run
 * keeps the dispatch's body).
 */
export async function enrichJiraTicket(
  client: Pick<JiraClient, "getIssue" | "getRecentComments" | "myself"> | null,
  req: { ticket: { site: string; key: string }; repo: string; excludeCommentId?: string },
  deps: { log?: LoggerPort; screen?: (text: string) => Promise<{ flagged: boolean; reason?: string }> } = {},
): Promise<string | undefined> {
  const log = deps.log ?? dispatchLog;
  const screen = deps.screen ?? ((text: string) => screenForInjection(text));
  if (!client) return undefined;
  const read = await readJiraTicket(client, req.ticket, req.repo, { excludeCommentId: req.excludeCommentId, log });
  if (!read.read) return undefined;
  try {
    const verdict = await screen(read.body);
    if (verdict.flagged) {
      log.warn("Screener flagged the Jira ticket context", { key: req.ticket.key, reason: verdict.reason || "no reason" });
      return `${flagPrefix(verdict.reason)}${read.body}`;
    }
    return read.body;
  } catch (err: unknown) {
    log.warn("Failed to screen the Jira ticket context", { key: req.ticket.key, err });
    return undefined;
  }
}

/** What {@link gateIssueDispatch} decided. */
export type IssueGateDecision =
  | { decision: "skip"; reason: string }
  /** `gated`: the dispatch was a stage dispatch and crossed the build gate. */
  | { decision: "dispatch"; gated: boolean };

/**
 * The BUILD dispatch gate, at the `dispatchWorkflow` choke point, for both
 * engines' branches (the issue-side twin of the PR gate in `pr-dispatch.ts`).
 * Webhook, cron, `/api/*` and resume all funnel through there, so this is the
 * one place that can promise every dispatch surface crossed the gate.
 *
 * Gated on the context being a STAGE dispatch: `_stage` is what the router
 * emits beside `_routeKey`; a stage dispatch that somehow carries no stage name
 * still enters the gate (with an unresolvable name, so it fails closed),
 * because the one thing it must not do is skip the gate and run ungoverned.
 *
 * A skip is `{ success: true }` to the caller, as the PR gate's is: the harness
 * correctly determined there is nothing to do.
 *
 * On a dispatch, the context is stamped (the gate itself returns a decision
 * and mutates nothing):
 *
 * - `_autonomous = true`, THE AUTONOMY MARK. `_stage` says WHICH stage; this
 *   says the run reached us through the autonomous pipeline at all. Both are
 *   persisted on the run row and two readers key on this one:
 *   `build-gate.ts` counts the autonomous builds in flight for
 *   `autonomy.budget.maxConcurrentBuilds` by reading it back off every ACTIVE
 *   run's stored context (unstamped, the ceiling never fires), and
 *   `resolveAutonomyMerge` decides whether the stage's `on_merge` applies, so a
 *   human's `@bot build` can never auto-merge.
 * - `_autonomyGates`, the stage's approval gates, for the run to lay over its
 *   effective approval map ({@link effectiveRunApproval}). They ride the context
 *   because they are properties of THIS dispatch, not of the issue.
 *
 * The YAML run carries both through `request.extra`; a durable run freezes
 * them into its options and its row context at dispatch (decision 20).
 */
export async function gateIssueDispatch(
  req: { context: Record<string, unknown>; repo: string },
  deps: { db: StateDb; github: GitHubClient | null; gate?: typeof applyBuildDispatchGate },
): Promise<IssueGateDecision> {
  const { context } = req;
  const stageName = typeof context._stage === "string" ? context._stage : undefined;
  if (stageName === undefined && context._routeKey !== "github.issue_labeled") return { decision: "dispatch", gated: false };
  const gate: BuildGateResult = await (deps.gate ?? applyBuildDispatchGate)(
    {
      repo: req.repo,
      issueNumber: typeof context.issueNumber === "number" ? context.issueNumber : 0,
      labels: Array.isArray(context.labels) ? (context.labels as string[]) : [],
      addedLabel: typeof context._addedLabel === "string" ? context._addedLabel : undefined,
      // The surface the dispatch arrived on.
      route: context._triggerType === "api" ? "api" : context._triggerType === "cron" ? "sweep" : "labeled",
      senderIsBot: context._senderIsBot === true,
      stage: stageName ?? "",
    },
    { db: deps.db, github: deps.github },
  );
  if (gate.decision === "skip") return { decision: "skip", reason: gate.reason };
  context._autonomous = true;
  if (gate.gates) context._autonomyGates = gate.gates;
  return { decision: "dispatch", gated: true };
}

/**
 * The run's effective approval map, as the durable engine freezes it into a
 * run's options: `base` is the operator's map with the repo's `approval:` leaves
 * over it (`repoConfig.approval`), and an AUTONOMOUS dispatch then layers the
 * stage's gates from the context and the repo's `autonomy.gates` over that —
 * each leaf `true` or `false`, later wins. One definition for both engines:
 * {@link composeRunApproval}. Nothing to add ⇒ `base` by identity.
 */
export function effectiveRunApproval(
  base: ApprovalGateConfig | undefined,
  context: Record<string, unknown> | undefined,
  repoAutonomyGates?: Record<string, boolean>,
): ApprovalGateConfig | undefined {
  return composeRunApproval(base, context, repoAutonomyGates) as ApprovalGateConfig | undefined;
}
export { buildContextSnapshot } from "../workflows/simple.js";
