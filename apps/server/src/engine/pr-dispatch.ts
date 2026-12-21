/**
 * Dispatching a run against a pull request: the one module every route that
 * can start PR work goes through, whichever engine runs it.
 *
 * - {@link resolveDispatchPrState}: the PR snapshot for a dispatch (one
 *   resolved `PrState` per dispatch, 09-state-machine.md → S3).
 * - {@link applyPrDispatchGate}: THE gate (run lock, per-head-SHA dedup,
 *   escalation, hold, supersede) and the consequences that belong to its
 *   decision. The webhook dispatcher and the admin retry route call it
 *   directly, because each owns a reply to the human who asked.
 * - {@link preparePrDispatch}: everything `dispatchWorkflow` needs before it
 *   creates a run: the gate
 *   (or the inherited snapshot the webhook route already gated), the
 *   snapshot's projection onto the run ({@link projectPrDispatch}), and the
 *   checkout the sandbox pre-clones ({@link resolvePrCheckout}).
 *
 * It replaces copies that lived in three places (the dispatcher and two
 * `startServer` closures), and is
 * the PR-side twin of `./build-gate.ts`.
 */

import type { StateDb } from "../state/db.js";
import type { WorkflowRun } from "../state/workflow-run-store.js";
import { makeOpSerializer, type OpSerializer } from "../state/client.js";
import type { GitHubClient } from "./github/github.js";
import {
  getRuntimeConfig,
  getReviewLimits,
  getBotName,
  getDependencyBotLogins,
  getHoldLabel,
  defaultFixConfig,
  defaultDependenciesConfig,
  defaultReviewConfig,
} from "../config/config.js";
import {
  resolvePrState,
  resolveSpecContext,
  prScopedWorkflows,
  prStateForRun,
  prTriggerId,
  type InterventionRequest,
  type PrState,
} from "./pr-state.js";
import {
  renderContext,
  resolveDispatchDisposition,
  reviewCheckPlacement,
  type Decision,
  type FixDisposition,
  type PrPolicyConfig,
  type ReviewTriggerOptions,
} from "./pr-decisions.js";
import { postReviewCheckForSkip, REVIEW_WORKFLOW } from "./review-check.js";
import { isPrFixShaped } from "../workflows/target-policy.js";
import { supersedeRun } from "./supersede.js";
import { escalatePr, recordIntervention, type EscalationDeps } from "./pr-escalation.js";
import { logger } from "../logging/logger.js";
import { runRateLimiter, type RunLimits } from "../workflows/triggers/run-limits.js";

const eventLog = logger("event");
const dispatchLog = logger("dispatch");

/** The repo-clamped policy leaves a run carries (`RunRepoConfig` has them). */
export type PrPolicyLayer = Partial<Pick<PrPolicyConfig, "fix" | "dependencies" | "review">>;

/** What every PR dispatch reads through. */
export interface PrDispatchDeps {
  db: StateDb;
  github: GitHubClient | null;
  /** `<botName>[bot]`. Defaults to the boot config's. */
  botLogin?: string;
  /** The App slug. Defaults to the boot config's. */
  botName?: string;
  /** Cancels a superseded review; see {@link PrGateDeps.supersede}. */
  supersede?: (runId: string, reason: string) => Promise<boolean>;
  /** Test seam: the snapshot resolver (default `resolvePrState`). */
  resolve?: typeof resolvePrState;
  /** The fork-PR review limits (default the config's `reviewLimits`). */
  reviewLimits?: RunLimits;
}

/**
 * Resolve the PR snapshot for this dispatch, or null when it is not a
 * PR-scoped one (or names no PR).
 *
 * Null is a real answer, not a failure: it means "no PR policy governs this
 * workflow". `resolvePrState` itself never throws — every live read is
 * best-effort and degrades to a value that cannot cause a skip (see
 * `PrState.readErrors`), so a GitHub outage can slow us down but can never drop
 * a genuine event.
 *
 * `prScoped` defaults to `prScopedWorkflows()` (each definition's
 * `policy.prScoped`, through the catalog); a caller may pass it explicitly. `intervention` is a retry ask, handed to the
 * RESOLVER because `sameProblem` reads it (03-retry-intervention.md).
 */
export async function resolveDispatchPrState(
  workflowName: string,
  context: Record<string, unknown>,
  deps: PrDispatchDeps,
  opts: { prScoped?: boolean; intervention?: InterventionRequest } = {},
): Promise<PrState | null> {
  if (!(opts.prScoped ?? prScopedWorkflows().has(workflowName))) return null;
  const repoStr = typeof context.repo === "string" ? context.repo : "";
  const prNumber = typeof context.prNumber === "number" ? context.prNumber : undefined;
  const [owner, name] = repoStr.split("/");
  if (!owner || !name || !prNumber) return null;
  return (deps.resolve ?? resolvePrState)(owner, name, prNumber, {
    github: deps.github,
    db: deps.db,
    botLogin: deps.botLogin ?? getRuntimeConfig()?.botLogin ?? "",
    botName: deps.botName ?? getBotName(),
    ...(opts.intervention ? { intervention: opts.intervention } : {}),
  });
}

/**
 * The `review.trigger` ROUTE this dispatch arrived on, off the context key the
 * cron fan-out sets (`_reviewRoute`).
 *
 * The webhook path sets it in the dispatcher, where the event type is still in
 * hand; everything reaching `dispatchWorkflow` cold is either the sweep (which
 * says so) or a hand-triggered run, and `attention` is the conservative default
 * — the one value `after-checks` refuses.
 */
export function reviewRouteFromContext(
  context: Record<string, unknown>,
): NonNullable<ReviewTriggerOptions["route"]> {
  const raw = context._reviewRoute;
  return raw === "sweep" || raw === "checks-settled" || raw === "attention" ? raw : "attention";
}

/**
 * The three policy blocks the dispatch gate reads — the operator's config with
 * the target repo's `.lastlight/` layer folded in.
 *
 * ONE config, one decision, every route. This used to be operator-only in the
 * dispatcher and repo-clamped in `dispatchWorkflow`, which failed silently and
 * asymmetrically: the gate used one number while `renderContext` rendered
 * another to the prompt and `lastlight repo config show` reported the same one
 * the prompt got. The repo layer may only ever clamp TIGHTER (add-only, see
 * `packages/shared/src/repo-config-schema.ts`), so the old seam always erred by
 * letting a run through the repo would have refused — which is exactly the
 * direction a budget cap must not err in.
 *
 * `layer` comes from {@link DispatchDeps.resolveRepoPolicy}, which is the same
 * `resolveRepoRunConfig` call `dispatchWorkflow` makes; the `?? operator`
 * fallbacks mirror its `repoConfig?.fix ?? config.fix` exactly.
 */
export function prPolicyConfig(layer?: Partial<PrPolicyConfig>): PrPolicyConfig {
  const rt = getRuntimeConfig();
  const dependencies = layer?.dependencies ?? rt?.dependencies ?? defaultDependenciesConfig();
  return {
    fix: layer?.fix ?? rt?.fix ?? defaultFixConfig(),
    // `botLogins` is pinned to the OPERATOR's list whatever the layer carries.
    // The repo layer already refuses the key (`key-not-allowed`), so the two
    // agree today; pinning it here keeps the merge route's provenance gate
    // independent of any future change to how the layer is merged.
    dependencies: { ...dependencies, botLogins: [...getDependencyBotLogins()] },
    review: layer?.review ?? rt?.review ?? defaultReviewConfig(),
    // The HOLD label. Read off the OPERATOR's config only — never the `layer` —
    // because it is not in `repoConfig.allowKeys` and there is no direction to
    // clamp a label name in. A repo that could rename it could rename it to
    // something nobody applies.
    holdLabel: getHoldLabel(),
  };
}

/** Everything {@link applyPrDispatchGate} needs to act on its own verdict. */
export interface PrGateDeps extends EscalationDeps {
  /** `<botName>[bot]`. Defaults to the boot config's. */
  botLogin?: string;
  /**
   * `@<botName>` — the `on-request` placeholder's instructions, and the handle
   * the escalation comment tells a maintainer to address `retry` to. Defaults
   * to the boot config's.
   */
  botMention?: string;
  /**
   * Cancels and awaits a superseded review (`Decision.supersedes`). Injected for
   * tests; defaults to `supersedeRun` against `deps.db`.
   */
  supersede?: (runId: string, reason: string) => Promise<boolean>;
}

/** What {@link applyPrDispatchGate} was asked to decide. */
export interface PrGateArgs {
  workflowName: string;
  state: PrState;
  /** Already repo-clamped — see {@link prPolicyConfig}. */
  policy: PrPolicyConfig;
  explicitRequest?: boolean;
  route: NonNullable<ReviewTriggerOptions["route"]>;
  /** `[event]` (webhook/comment) or `[dispatch]` (cron, `/api/run`). */
  logPrefix: string;
}

/**
 * THE dispatch gate — decide, log, and apply the decision's own consequences.
 *
 * Both routes call this one function: the dispatcher for webhook/comment
 * events, and `dispatchWorkflow` for the cron fan-out, `/api/run` and resume.
 * They used to carry two hand-kept-in-step copies of it, reading two different
 * configs (see {@link prPolicyConfig}) and diverging on which side effects a
 * skip earns.
 *
 * The two consequences that belong to the DECISION rather than to the route are
 * applied here, so neither can be forgotten by one caller:
 *
 * - a **deferred review** leaves the placeholder check that says "not yet"
 *   (itself route-limited inside `postReviewCheckForSkip` — a statement about a
 *   head SHA belongs on PR attention, not on every sweep tick);
 * - a skip that is **terminal for this problem** is labelled and explained, and
 *   RECORDS A RUN ROW without which `escalatedAtSha` never persists and the next
 *   dispatch reads our own label as a human's permanent hold (09 → D1).
 *
 * What is NOT applied here is the route's own courtesy: replying to the human
 * whose request was dropped, and the fork-PR notice. Both are answers to a
 * person who is watching, so they belong to the route that has one — a daily
 * cron re-posting a fork notice for the life of the PR is spam, not
 * transparency. The caller keys them on the TYPED fields the deciding branch
 * set (`decision.runInFlight`, `state.isFork`), never on the reason prose.
 */
export async function applyPrDispatchGate(
  args: PrGateArgs,
  deps: PrGateDeps,
): Promise<Decision<FixDisposition>> {
  const { workflowName, state, policy, route } = args;
  const decided = resolveDispatchDisposition(workflowName, state, policy, {
    explicitRequest: args.explicitRequest,
    dedupOnHeadSha: true,
    route,
  });
  // A run-lock drop may become a wait instead (#435 Phase 6, slice 2f).
  const disposition =
    decided.decision === "skip" && decided.runInFlight ? ((await queueBehindLock(args, deps, decided)) ?? decided) : decided;
  const gateLog = args.logPrefix === "[dispatch]" ? dispatchLog : eventLog;
  gateLog.info("Dispatch gate decision", {
    workflow: workflowName,
    repo: state.repo,
    prNumber: state.prNumber,
    decision: disposition.decision,
    reason: disposition.reason,
  });
  if (disposition.decision !== "skip") {
    // A review of a newer head replacing one still running on an older head.
    // Here — the one gate every route crosses — so the webhook, the sweep and
    // `/api/run` all supersede identically, and BEFORE returning `run`: the
    // caller provisions the shared workspace next, which must not happen while
    // the old runner is still writing to it.
    if (disposition.supersedes) {
      const reason = `superseded by a review of ${state.headSha.slice(0, 7)}`;
      await (deps.supersede ?? ((id, why) => supersedeRun(id, why, { db: deps.db })))(
        disposition.supersedes.runId,
        reason,
      );
    }
    return disposition;
  }

  // The HOLD is an instruction, not a verdict: no placeholder, no label, no
  // comment, no run row — silent, exactly like `upstream-broken`. Stated here as
  // its own early return rather than relied on falling through: `escalatePr`
  // would no-op anyway (no `EscalationCase`), but a future skip consequence
  // added below must not quietly start firing on a PR a maintainer told us to
  // leave alone. Returned to the caller so the route with a human on the other
  // end can reply.
  if (disposition.onHold) return disposition;

  // A run-lock drop is a "come back later", not a verdict: no placeholder, no
  // label, no comment, no run row. Returned to the caller so the route that has
  // a human on the other end can reply.
  //
  // ALSO no intervention row, and that is a decision rather than an omission. A
  // row written while another run owns the PR would become the `latestForTrigger`
  // the next dispatch reads its history off, displacing the live run's own
  // snapshot and losing its harvested attempt line. The route's reply already
  // says "ask me again if it doesn't cover what you need", which is the right
  // answer to a retry aimed at work that is currently happening.
  if (disposition.runInFlight) return disposition;

  // Neither is a failed PR read (`readDegradedDrop`), and here the reason is
  // sharper: every side effect below writes to a pull request we could not
  // read. Labelling `requires-human` off a `labels: []` default, or posting a
  // review placeholder against a head SHA we do not have, would each be a
  // durable statement made on no information.
  if (disposition.readDegraded) return disposition;

  // A retry that produced no run. The snapshot re-armed the budgets, but a skip
  // writes no row — so without this the ask evaporates and the PR escalates
  // again the moment whatever blocked it clears (`upstream-broken` is the case
  // that matters: the base is red at the exact moment the maintainer asks).
  // Idempotent: `recordIntervention` refuses when the record is already on a
  // row, which is why it is safe on a route that fires per cron tick.
  //
  // Below the three guards above on purpose. The HOLD beats a retry outright
  // (locked decision 4), a degraded read knows nothing, and a lock drop is
  // covered by the note above.
  await recordIntervention(workflowName, state, deps);

  if (disposition.review) {
    await postReviewCheckForSkip(
      {
        workflowName,
        placement: reviewCheckPlacement(disposition.review, policy.review, {
          unchanged: !!disposition.reviewUnchanged,
        }),
        postsCheck: policy.review.postsCheck,
        placeholderCheck: policy.review.placeholderCheck,
        route,
        owner: state.repo.split("/")[0] ?? "",
        repo: state.repo.split("/")[1] ?? "",
        headSha: state.headSha,
        carriedOver: disposition.reviewUnchanged,
      },
      {
        github: deps.github,
        botLogin: deps.botLogin ?? getRuntimeConfig()?.botLogin,
        botMention: deps.botMention ?? `@${getBotName()}`,
      },
    );
    return disposition;
  }

  await escalatePr(workflowName, state, disposition, policy.fix, {
    ...deps,
    // The two operator-configurable names the escalation comment has to speak,
    // so the exits it lists are the ones this deployment actually has.
    holdLabel: deps.holdLabel ?? policy.holdLabel ?? getHoldLabel(),
    botMention: deps.botMention ?? `@${getBotName()}`,
  });
  return disposition;
}

// ---------------------------------------------------------------------------
// The run lock queues (#435 Phase 6, slice 2f)
// ---------------------------------------------------------------------------

/**
 * The kind of work a PR-scoped run is, for the lock's dedupe: the fix family
 * (`pr-fix`, `dependabot-ci-fix`: one shared workspace, and which of them an
 * event reaches varies by how it arrived) is one kind; every other workflow is
 * its own.
 */
const MERGE_WORKFLOW = "dependabot-pr-merge";

function workKind(workflowName: string): string {
  return isPrFixShaped(workflowName) ? "fix-family" : workflowName;
}

/**
 * A run-lock drop, reconsidered: should this run WAIT for the PR's run in
 * flight instead of being dropped? Returns the `run` decision marked
 * `queuedBehind`, or null to keep the drop.
 *
 * It waits when, and only when:
 *
 * - it is not the merge. `dependabot-pr-merge` decides on LIVE check state
 *   (`mayMerge`) that the holder can invalidate by pushing — the exact 09 → S4
 *   sequence the lock exists for — and what it does (enable auto-merge, or
 *   merge) is irreversible, so a merge decided now must never run later on a
 *   frozen snapshot. It stays a drop; the next `pr.checks_passed` and the
 *   green sweep (`merge-green-dependency-prs`) re-decide on fresh state;
 * - it is a different kind of work from the holder's ({@link workKind}). The
 *   same kind is a duplicate of the work in flight — a webhook redelivery, a
 *   second push while the review runs, `@bot retry` aimed at a fix that is
 *   happening — and stays a drop (with the dispatcher's reply to a human who
 *   asked), exactly as before; `pr-review`'s supersede of a review of an older
 *   head is decided before this and is untouched;
 * - the disposition, decided as though the PR were free, would RUN it. A run
 *   that would be skipped, deferred or escalated anyway is not queued: queueing
 *   it would only defer the skip, and an escalation must not label a PR while
 *   another run is still working it. Those stay the lock drop they were, and
 *   the cron re-pickups re-decide them later;
 * - no run of the same kind already waits for this PR at the same head. One at
 *   a different head is stale the moment this one exists and is cancelled in
 *   its favour (`expireQueued`), the queue's counterpart of the review
 *   supersede; one at the same head makes this a duplicate, dropped.
 */
async function queueBehindLock(
  args: PrGateArgs,
  deps: PrGateDeps,
  locked: Decision<FixDisposition>,
): Promise<Decision<FixDisposition> | null> {
  const { workflowName, state, policy, route } = args;
  const holder = locked.runInFlight;
  if (!holder || workflowName === MERGE_WORKFLOW || workKind(holder.workflow) === workKind(workflowName)) return null;
  const free = resolveDispatchDisposition(workflowName, { ...state, runInFlight: null }, policy, {
    explicitRequest: args.explicitRequest,
    dedupOnHeadSha: true,
    route,
  });
  if (free.decision !== "run" || free.supersedes) return null;

  const triggerId = prTriggerId(state.repo, state.prNumber);
  // The early answer, so a duplicate gets the dispatcher's "already working on
  // it" reply. `enqueueQueuedWaiter` asks again, atomically, at enqueue.
  const dup = await queuedDuplicate(deps.db, workflowName, triggerId, state.headSha);
  if (dup) {
    return {
      ...locked,
      reason: `queued-duplicate: ${dup.workflowName} ${dup.id} already waits for this PR (${locked.reason})`,
    };
  }
  return {
    ...free,
    reason: `queued-behind: ${holder.workflow} ${holder.runId} is working this PR, so this run waits for it — ${free.reason}`,
    queuedBehind: { workflow: holder.workflow, runId: holder.runId },
  };
}

/**
 * A queued run of the same kind ({@link workKind}) already waiting on this PR
 * at this head, or null. Any queued run of that kind counts, marked or not:
 * one created beside the holder for the same event never crossed the lock
 * branch. One at a DIFFERENT head is stale the moment a newer dispatch exists
 * and is cancelled in its favour (the queue's counterpart of the review
 * supersede).
 */
async function queuedDuplicate(
  db: StateDb,
  workflowName: string,
  triggerId: string,
  headSha: string | undefined,
): Promise<WorkflowRun | null> {
  const waiting = (await db.runs.listQueued()).filter(
    (r) => r.triggerId === triggerId && workKind(r.workflowName) === workKind(workflowName),
  );
  for (const w of waiting) {
    const head = (w.context as { headSha?: unknown } | undefined)?.headSha;
    if (typeof head === "string" && head && headSha && head !== headSha) {
      await db.runs.expireQueued(w.id, `superseded by a ${workflowName} dispatch at ${headSha.slice(0, 7)}`);
      continue;
    }
    return w;
  }
  return null;
}

/**
 * One in-process serializer per PR, for the queue's check-then-create. Last
 * Light is one process per database (the named atomic ops use an in-process
 * mutex too; Postgres is a storage choice, not multi-instance), so this is the
 * whole lock. Entries are dropped when their last op settles.
 */
const prQueues = new Map<string, { serialize: OpSerializer; pending: number }>();

/** Ops queued or running on this PR's serializer. Observability and tests. */
export function pendingOnPr(triggerId: string): number {
  return prQueues.get(triggerId)?.pending ?? 0;
}

function serializeOnPr<T>(triggerId: string, fn: () => Promise<T>): Promise<T> {
  let entry = prQueues.get(triggerId);
  if (!entry) prQueues.set(triggerId, (entry = { serialize: makeOpSerializer(), pending: 0 }));
  const e = entry;
  e.pending++;
  return e.serialize(fn).finally(() => {
    if (--e.pending === 0 && prQueues.get(triggerId) === e) prQueues.delete(triggerId);
  });
}

/**
 * Enqueue a run that waits behind its PR's run in flight (`queuedBehind`), with
 * the same-kind dedupe and the row's creation as ONE step per PR. The gate's
 * own lookup ({@link queueBehindLock}) runs long before the row exists (the
 * snapshot projection and the checkout resolve in between), so two concurrent
 * same-kind events — two check suites, a redelivery racing the original —
 * both passed it and both queued, and the work ran twice. Here the lookup and
 * `enqueue` run under the PR's serializer: the second finds the first's row.
 */
export function enqueueQueuedWaiter(
  req: { db: StateDb; workflowName: string; triggerId: string; headSha: string | undefined },
  enqueue: () => Promise<void>,
): Promise<{ enqueued: true } | { enqueued: false; duplicateOf: WorkflowRun }> {
  return serializeOnPr(req.triggerId, async () => {
    const dup = await queuedDuplicate(req.db, req.workflowName, req.triggerId, req.headSha);
    if (dup) return { enqueued: false as const, duplicateOf: dup };
    await enqueue();
    return { enqueued: true as const };
  });
}

// ---------------------------------------------------------------------------
// preparePrDispatch — what `dispatchWorkflow` needs before it creates a run
// ---------------------------------------------------------------------------

/** What `dispatchWorkflow` asks of a dispatch. */
export interface PrDispatchRequest {
  workflowName: string;
  /** The dispatch context (`repo`, `prNumber`, `_prState`, `_reviewRoute`, …). */
  context: Record<string, unknown>;
  /** The run's repo layer (`RunRepoConfig`), already resolved. */
  repoConfig?: PrPolicyLayer;
  owner: string;
  repo: string;
  /**
   * The workflow's PR facts, from its definition's `policy`
   * (`prScoped` / `prFixShaped` / `prepopulatePrHeadRef`).
   */
  policy: { prScoped: boolean; prFixShaped: boolean; prepopulatePrHeadRef: boolean };
}

/** Where the sandbox pre-clones, for a run against a PR. */
export interface PrCheckout {
  prePopulateBranch?: string;
  /** `refs/pull/<n>/head`, for a fork PR whose head branch is not on origin. */
  headFetchRef?: string;
  /** The PR's base, when only the fallback read learned it. */
  baseBranch?: string;
}

export type PrDispatch =
  | { decision: "skip"; disposition: Decision<FixDisposition> }
  | {
      decision: "run";
      /** Null for a workflow no PR policy governs. */
      prState: PrState | null;
      explicitRequest: boolean;
      /**
       * The snapshot's projection: the template variables the prompts render,
       * `prState` and `explicitRequest`. A run carries it in its input AND on
       * its row context, where the next dispatch's run lock (`headSha`) and
       * dedup and escalation record (`prState`) read it back. Empty with no
       * snapshot.
       */
      projection: Record<string, unknown>;
      checkout: PrCheckout;
      /**
       * The PR's run in flight this run waits for (#435 Phase 6, slice 2f):
       * the run is created `queued` and admission holds it until the PR is free.
       */
      queuedBehind?: { workflow: string; runId: string };
    };

/**
 * Gate, project and place one dispatch. `dispatchWorkflow` calls this, so
 * every run crosses the same gate the webhook dispatcher applies.
 */
export async function preparePrDispatch(req: PrDispatchRequest, deps: PrDispatchDeps): Promise<PrDispatch> {
  const gated = await gatePrDispatch(req, deps);
  if (gated.decision === "skip") return gated;
  const { prState, explicitRequest, queuedBehind } = gated;
  const limited = await forkReviewLimit(req.workflowName, prState, explicitRequest, deps);
  if (limited) return { decision: "skip", disposition: limited };
  const projection = prState ? await projectPrDispatch(req.workflowName, prState, explicitRequest, req.repoConfig, deps) : {};
  const checkout = await resolvePrCheckout(req, prState, deps);
  return { decision: "run", prState, explicitRequest, projection, checkout, ...(queuedBehind ? { queuedBehind } : {}) };
}

/**
 * The rate limit on reviews of fork PRs (`reviewLimits`): anyone who can fork a
 * public repo can open PRs and push to them, and each new head is a review run
 * on the operator's budget and a slot in the one admission queue. So, after the
 * gate has said `run` (a head already reviewed, a draft or a mode skip never
 * reaches here and costs nothing), a `pr-review` of a fork PR is counted per PR
 * author per repo and per repo over the last hour, on every route (the event
 * route, the check-settle route and the sweep alike). A same-repo PR (its
 * author can push to the repo) and an explicit request (a maintainer's
 * `@bot review`, an operator's `/api/run`) are not counted. An engaged limit is
 * logged, never commented; the sweep offers the PR again once the hour allows.
 *
 * The author is the snapshot's `authorLogin` (GitHub's PR author, not a commit
 * name), and the run row's `triggered_by` is whoever sent the event, so the
 * per-author count is this process's own reservations; the per-repo count
 * reads every `pr-review` row on the repo as well.
 */
async function forkReviewLimit(
  workflowName: string,
  prState: PrState | null,
  explicitRequest: boolean,
  deps: PrDispatchDeps,
): Promise<Decision<FixDisposition> | null> {
  if (workflowName !== REVIEW_WORKFLOW || !prState || !prState.isFork || explicitRequest) return null;
  const limits = deps.reviewLimits ?? getReviewLimits();
  const limited = await runRateLimiter().reserve(
    deps.db,
    workflowName,
    prState.repo,
    prState.authorLogin || undefined,
    limits,
    "reviewLimits",
    (err) => dispatchLog.warn("Could not count review runs; limiting on this process's own count", { repo: prState.repo, err }),
    false,
  );
  if (!limited) return null;
  dispatchLog.warn("Fork PR review rate-limited", {
    repo: prState.repo,
    prNumber: prState.prNumber,
    author: prState.authorLogin,
    limit: limited,
  });
  return {
    decision: "skip",
    reason: `rate-limited: ${limited}`,
    inputs: { isFork: true, authorLogin: prState.authorLogin },
  };
}

/**
 * The snapshot (inherited, or resolved cold) and the gate. An inherited
 * snapshot (`context._prState`: the webhook dispatcher, the admin retry
 * route) means that route already gated; it is taken as it is.
 */
export async function gatePrDispatch(
  req: PrDispatchRequest,
  deps: PrDispatchDeps,
): Promise<
  | { decision: "skip"; disposition: Decision<FixDisposition> }
  | { decision: "run"; prState: PrState | null; explicitRequest: boolean; queuedBehind?: { workflow: string; runId: string } }
> {
  // ── The PR state machine (09-state-machine.md → S3) ────────────────────
  //
  // One resolved snapshot per dispatch, at the `dispatchWorkflow` choke
  // point, for the same reason as its other guards: webhook, cron, `/api/*`
  // and resume all funnel through there.
  //
  // The webhook route already resolved it — the dispatcher needs
  // `runInFlight` before it can decide to dispatch at all — and hands it
  // down on `_prState`, so this costs nothing there. The cron fan-out and
  // the direct API triggers arrive COLD and resolve here, which is what
  // finally closes the gap where every nightly `fix-red-dependency-prs` run
  // carried `branch` + `reason` but an EMPTY `{{ciSection}}`, the repo's
  // default branch instead of the PR's real base, and no fork guard at all:
  // the fan-out calls this function directly and never crosses `handlePrFix`.
  const inheritedPrState =
    req.context._prState && typeof req.context._prState === "object"
      ? (req.context._prState as PrState)
      : null;
  let prState: PrState | null = inheritedPrState;

  // DID A HUMAN ASK FOR THIS RUN, BY NAME? Resolved once, here, for the same
  // reason the snapshot above is: every route funnels through this function,
  // and the two that can answer `true` answer it differently.
  //
  // It is NOT part of `PrState` and must not become one. The snapshot is what
  // is true of the pull request — re-resolvable from GitHub, identical for
  // every workflow that looks at the PR this minute. This is a property of
  // one DISPATCH: the same PR, at the same SHA, is explicitly requested on
  // the comment route and not on the sweep that follows it 30 minutes later.
  // Putting it on the snapshot would make `renderContext` — a pure function
  // over `PrState` — vary by how the run was triggered, and would let a
  // persisted snapshot claim a request that belonged to a different run.
  //
  // So it rides the run CONTEXT, projected below beside `prState`, which is
  // the record of what this dispatch decided rather than of what the PR is.
  const explicitRequest =
    // The event/comment route decided already (`dispatcher.ts`) — a
    // `@bot review`, a Slack ask, a review requested by name.
    req.context._explicitRequest === true ||
    // A direct `/api/run` (the CLI's `lastlight review`, the dashboard) is an
    // operator asking for a REVIEW by hand, and overrides mode, draft and
    // dedup exactly as `@bot review` does. Deliberately narrowed to
    // `pr-review`: the fix family's skips are budgets and live facts rather
    // than policy, and the human override for those already exists on the
    // comment path.
    (req.workflowName === REVIEW_WORKFLOW && req.context._triggerType === "api");
  if (!prState) {
    prState = await resolveDispatchPrState(req.workflowName, req.context, deps, { prScoped: req.policy.prScoped });
    if (!prState) return { decision: "run", prState: null, explicitRequest };
    // Only the routes that have NOT already decided are gated here. The
    // dispatcher decides for itself so it can reply to a human whose request
    // it dropped; deciding twice would double every skip and every log line.
    // It is the SAME function, reading the SAME repo-clamped config (it is
    // handed `resolveRepoPolicy`, which is `dispatchWorkflow`'s `resolveRepoRunConfig`),
    // so the two routes cannot answer differently.
    //
    // A skip writes NO run row, which is exactly why every gate reachable
    // from here is a LIVE precondition rather than a prior run's verdict —
    // a stored verdict read through a path that records nothing freezes, and
    // the PR is then dead with no label, no comment and no explanation
    // (09 → D1). The one exception, an ESCALATING skip, records one itself.
    const disposition = await applyPrDispatchGate(
      {
        workflowName: req.workflowName,
        state: prState,
        policy: prPolicyConfig(req.repoConfig),
        // The cron fan-out marks itself `sweep` — the RELEASE MECHANISM for
        // every PR whose fix chain ended without pushing, and the only route
        // that reaches an `after-checks` PR no further `check_suite` will ever
        // fire for.
        route: reviewRouteFromContext(req.context),
        explicitRequest,
        logPrefix: "[dispatch]",
      },
      {
        db: deps.db,
        github: deps.github,
        botLogin: deps.botLogin ?? getRuntimeConfig()?.botLogin,
        botMention: `@${deps.botName ?? getBotName()}`,
        ...(deps.supersede ? { supersede: deps.supersede } : {}),
      },
    );
    if (disposition.decision === "skip") {
      // Not an error: the harness correctly determined there is nothing to
      // do — including a run-lock drop, which the daily crons re-pick up.
      // Reporting it as a failure would paint a cron tick red and, on the
      // fan-out, count against `failures`.
      return { decision: "skip", disposition };
    }
    if (disposition.queuedBehind) return { decision: "run", prState, explicitRequest, queuedBehind: disposition.queuedBehind };
  }
  // The event route decided already and handed its verdict down with the snapshot.
  const inheritedWait = queuedBehindFrom(req.context._queuedBehind);
  return { decision: "run", prState, explicitRequest, ...(inheritedWait ? { queuedBehind: inheritedWait } : {}) };
}

function queuedBehindFrom(raw: unknown): { workflow: string; runId: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { workflow, runId } = raw as Record<string, unknown>;
  return typeof workflow === "string" && typeof runId === "string" ? { workflow, runId } : undefined;
}

/**
 * The snapshot's projection onto a run: the template variables its prompts
 * render, `prState` (`prStateForRun`) and `explicitRequest`.
 */
export async function projectPrDispatch(
  workflowName: string,
  prState: PrState,
  explicitRequest: boolean,
  repoConfig: PrPolicyLayer | undefined,
  deps: Pick<PrDispatchDeps, "github">,
): Promise<Record<string, unknown>> {
  // Persist the WHOLE snapshot on the run context rather than scattered leaves
  // (§S3) — so the run detail panel can show the decisions that were actually
  // taken, with the inputs that produced them, long after the live state has
  // moved on. One projection at one choke point is what makes the webhook and
  // cron dispatches of a `pr-fix`-shaped workflow carry identical context.
  const out: Record<string, unknown> = {};
  const policy = prPolicyConfig(repoConfig);
  const reviewConfig = policy.review;
  // The `spec` axis's two live reads — the issues this PR closes, and its
  // changed-file list (`docs/plans/deterministic-pr-levers.md` §Decisions,
  // D7). Gated on
  // `review.analysis.enabled`, which is operator-only, so a repo can neither
  // buy itself the extra reads nor opt out of the operator's pipeline.
  //
  // HERE rather than inside `resolvePrState` for two reasons: the reads cost
  // something and nothing but the reviewer consumes them, and locked
  // decision 8 wants the disabled path to fetch nothing at all so the
  // projection has nothing to project. Enriching at the choke point covers
  // every route — including the webhook's, whose snapshot arrives on
  // `_prState` already resolved and is enriched in place before it is
  // persisted below.
  //
  // Never throws; a failed read degrades the obligation set and says so in
  // the block rather than failing the dispatch.
  //
  // Scoped to `REVIEW_WORKFLOW` — the same constant `review-check.ts` gates
  // its own check-run projection on — rather than to every PR-scoped
  // workflow. The reviewer is the only consumer, and the fix family's
  // prompts are template files that would render none of these variables
  // while still paying for the reads. The cost of naming the workflow is
  // that a deployment whose FORK of `pr-review` (under another name) reacts
  // to `pr.opened` gets the plumbing but no obligations; that is a degradation
  // the block announces, not a silent one.
  if (reviewConfig.analysis.enabled && workflowName === REVIEW_WORKFLOW) {
    await resolveSpecContext(prState, { github: deps.github });
  }
  Object.assign(
    out,
    renderContext(prState, policy.fix, policy.dependencies, reviewConfig),
  );
  // The review ledger rides only on review rows (issue #429, `prStateForRun`).
  out.prState = prStateForRun(prState, workflowName);
  // Beside the snapshot, and deliberately not inside it (see the resolution
  // above). Scoped to PR-scoped runs because they are the only ones with a
  // reader — `post-review`, whose `resolveReviewPost` needs to tell a
  // maintainer's deliberate re-review from its own re-entry — and because a
  // `false` on every issue-triage run is noise nobody can act on.
  out.explicitRequest = explicitRequest;
  return out;
}

/**
 * Where the sandbox pre-clones the repo for a run against a PR, so the agent
 * enters a workspace that is already a checkout of the PR's actual code.
 *
 * - A context that names `prePopulateBranch` wins.
 * - The snapshot's head ref is the authority for every PR-fix-shaped or
 *   head-ref-pinned workflow — one read, already taken. It is the only source
 *   the cron fan-out ever had for `dependabot-ci-fix` (via the discoverer's
 *   `branch`, which stays the fallback for a fix whose PR read failed).
 * - A head-ref-pinned workflow with no snapshot (verify, qa-test, demo) reads
 *   the PR. Each synthesizes a `lastlight/N-<title-slug>` branch that does NOT
 *   exist on the remote, so the pre-clone's missing-branch fallback would
 *   silently clone the DEFAULT branch — testing or demoing code that lacks the
 *   PR's changes. See the `prepopulate_pr_head_ref` schema key.
 *
 * A fork PR's head branch lives on the fork, not on origin, so cloning it by
 * name fails and the missing-branch fallback checks out the default branch
 * under the PR's name — every fork review reviewed `main`. The base repo always
 * carries `refs/pull/<N>/head`, so a fork gets `headFetchRef`.
 */
export async function resolvePrCheckout(
  req: Pick<PrDispatchRequest, "workflowName" | "context" | "owner" | "repo" | "policy">,
  prState: PrState | null,
  deps: Pick<PrDispatchDeps, "github">,
): Promise<PrCheckout> {
  const { workflowName, context, owner, repo, policy } = req;
  const prNumber = typeof context.prNumber === "number" ? context.prNumber : undefined;
  const out: PrCheckout = {};
  if (typeof context.prePopulateBranch === "string") out.prePopulateBranch = context.prePopulateBranch;
  if (!out.prePopulateBranch && prState?.headRef && (policy.prFixShaped || policy.prepopulatePrHeadRef)) {
    out.prePopulateBranch = prState.headRef;
    if (prState.isFork && prNumber !== undefined) out.headFetchRef = `refs/pull/${prNumber}/head`;
    dispatchLog.info("Pre-populating workspace", {
      workflowName,
      repo: `${owner}/${repo}`,
      branch: out.prePopulateBranch,
      base: prState.baseRef || "?",
      headFetchRef: out.headFetchRef ?? null,
    });
  }
  if (!out.prePopulateBranch && typeof context.branch === "string" && context.branch && policy.prFixShaped) {
    out.prePopulateBranch = context.branch;
  }
  if (!out.prePopulateBranch && policy.prepopulatePrHeadRef && prNumber !== undefined && deps.github && owner && repo) {
    try {
      const pr = await deps.github.getPullRequest(owner, repo, prNumber);
      out.prePopulateBranch = pr.head.ref;
      // A deleted fork (`head.repo` null) counts as a fork too.
      if (pr.head.repo?.full_name !== `${owner}/${repo}`) out.headFetchRef = `refs/pull/${prNumber}/head`;
      // Surface the base ref so a before/after demo can fetch + check out the
      // baseline (the read-only pre-clone is shallow + single-branch at the
      // head ref, so `origin/<base>` isn't present until the agent fetches it).
      if (pr.base?.ref) out.baseBranch = pr.base.ref;
      dispatchLog.info("Pre-populating workspace", {
        workflowName,
        repo: `${owner}/${repo}`,
        headRef: out.prePopulateBranch,
        baseRef: pr.base?.ref ?? "?",
      });
    } catch (err: unknown) {
      dispatchLog.warn("Could not resolve PR head ref; agent will need to clone via MCP", { workflowName, err });
    }
  }
  // However the branch was chosen, a fork stays a fork: `headFetchRef` is what
  // every fork-sensitive decision keys on (no per-repo cache volume, never
  // `pi.trustProject`), and a re-dispatch — a retry spreads the stored context,
  // `prePopulateBranch` included — takes the context path above, which never
  // looked. The live snapshot says so when there is one; otherwise the run's
  // own stored ref, accepted only as THIS PR's `refs/pull/<N>/head`.
  if (out.prePopulateBranch && !out.headFetchRef && prNumber !== undefined) {
    const ownRef = `refs/pull/${prNumber}/head`;
    if (prState?.isFork || context.headFetchRef === ownRef) out.headFetchRef = ownRef;
  }
  return out;
}
