import { randomUUID } from "crypto";
import { isBotOwnedBranch } from "agentic-pi/dist/bot-branches.js";
import type { ExecutorConfig } from "../engine/github/profiles.js";
import { isOwnedRun, type StateDb, type WorkflowRun, type TriggerActorType } from "../state/db.js";
import {
  effectiveGate,
  getAutonomyConfig,
  getBotName,
  getRuntimeConfig,
  getSandboxTimeouts,
  type FixConfig,
  type ModelConfig,
  type VariantConfig,
} from "../config/config.js";
import { reapSandboxWorkspace } from "../sandbox/reap.js";
import { artifactStore } from "../sandbox/artifact-store.js";
import { getWorkflow } from "./loader.js";
import {
  phaseSkipIfExpressions,
  type AgentWorkflowDefinition,
} from "lastlight-workflow-engine";
import {
  runWorkflow,
  type ApprovalGateConfig,
  type RunnerCallbacks,
  type WorkflowResult,
} from "./runner.js";
import { PhaseRef } from "./phase-ref.js";
import { K8S_SANITY_FUSE } from "./admission.js";
import { claimRun, isRunLive, markRunLive, waitForRunToStop } from "./live-runs.js";
import type { TemplateContext } from "./templates.js";
import { buildProgressModel, runDashboardUrl } from "../notify/model.js";
import { buildAssetIssueKey, shortRunId } from "../state/build-assets.js";
import {
  isPerTargetWorkspace,
  isPrFixShaped,
} from "./target-policy.js";
import { logger } from "../logging/logger.js";
import type { StoredNotice } from "../notify/stored-notice.js";
import { isNotesDir } from "../engine/claude-code/publish-notes.js";
import { operatorDependencies, operatorFix, repoConfigRunRecord, type RunRepoConfig } from "./repo-run-config.js";
import { artifactIssueDir, buildContextSnapshot, resolveRunBranch } from "./run-setup.js";
import { composeRunApproval, resolveAutonomyMerge } from "./run-approval.js";
import { escalateFixModel, isFlakyPromoted } from "./fix-policy.js";

const simpleLog = logger("simple");
const reapLog = logger("reap");
const workflowLog = logger("workflow");

/**
 * Lightweight invocation request for any agent workflow. The runner handles
 * all phase-level logic generically, so this single entry point covers
 * everything from single-phase triage skills to the full multi-phase build
 * cycle — including resume, approval gates, and the paused/approved/rejected
 * dance after a human responds to an approval.
 */
export interface SimpleWorkflowRequest {
  owner: string;
  repo: string;
  /** Optional — populated for issue-scoped workflows */
  issueNumber?: number;
  /** Optional — populated for PR-scoped workflows */
  prNumber?: number;
  /** Issue title (best-effort, may be empty for repo-scoped workflows) */
  issueTitle?: string;
  /** Issue body (best-effort) */
  issueBody?: string;
  /** Labels currently on the issue/PR */
  issueLabels?: string[];
  /** The triggering comment body, if applicable */
  commentBody?: string;
  /** Originating user (or "cli" / "cron" etc.) */
  sender: string;
  /**
   * Actor logging (issue #205): who triggered this run and how, persisted on
   * the `workflow_runs` row for the dashboard's "Triggered by". Defaults to
   * `sender` / undefined when the dispatch layer doesn't supply them.
   */
  triggeredBy?: string;
  triggerActorType?: TriggerActorType;
  /**
   * Explicit trigger id override. Slack-initiated workflows pass a
   * `slack:{teamId}:{channel}:{threadTs}` string here so pause/resume uses
   * the Slack thread as the stable key. When unset, the trigger id is
   * derived from owner/repo/issueNumber as usual.
   */
  triggerId?: string;
  /**
   * Extra context to merge into the template context. Use this for
   * workflow-specific args like { mode: "scan" } from cron jobs, or the
   * pr-fix workflow's failedChecks/branch/prNumber payload.
   */
  extra?: Record<string, unknown>;
  /**
   * When set, the harness pre-clones the repo at this branch into the
   * sandbox workspace before the agent starts. Used by pr-review /
   * pr-fix so the agent enters a workspace already checked out at the
   * PR's head ref — saves a redundant `clone_repo` call inside the
   * session.
   */
  prePopulateBranch?: string;
  /**
   * The target repo's own `.lastlight/` layer, already merged onto the boot
   * config by {@link resolveRepoRunConfig} at the dispatch choke point (issue
   * #180). Absent ⇒ no layer applies and the run behaves exactly as it did
   * before the feature existed.
   */
  repoConfig?: RunRepoConfig;
}

// Per-workflow runtime policy lives in `./target-policy.js` (a leaf module the
// runner can share without an import cycle), derived from each workflow's own
// YAML keys rather than a hardcoded name table (issue #368). Re-exported here
// for existing callers of this module's surface.
export {
  isPerTargetWorkspace,
  isPerTargetReuse,
  isPerTargetRecreate,
  prepopulatesSynthBranch,
  prepopulatesPrHeadRef,
  isPrFixShaped,
  prFixShapedWorkflows,
} from "./target-policy.js";

export function workflowScopedTaskId(
  repo: string,
  number: number | undefined,
  workflowName: string,
  workflowId: string,
): string {
  // The fix FAMILY shares one workspace per PR (09-state-machine.md → S4).
  // The PR-scoped run lock means only one of `pr-fix` / `dependabot-ci-fix`
  // can be in flight for a PR at a time, so two directories were pure waste —
  // and routing genuinely varies (an `@bot fix this` comment on a red
  // Dependabot PR is an LLM decision that can land on either workflow), so
  // attempt 2 would otherwise re-clone and re-install from cold just because
  // the event arrived differently. `dependabot-pr-merge` keeps its own key
  // below: it has no checkout to share.
  if (number !== undefined && isPrFixShaped(workflowName)) {
    return `${repo}-${number}-fix`;
  }
  // Reusable / recreatable per-target workspaces are keyed by (repo, issue)
  // only — no run suffix — so a re-run lands on the same dir (reused for
  // pr-review/pr-fix, recreated-from-base for build; the two are the non-
  // `per-run` arms of the workflow's own `workspace:` key).
  if (number !== undefined && isPerTargetWorkspace(workflowName)) {
    return `${repo}-${number}-${workflowName}`;
  }
  const suffix = shortRunId(workflowId);
  return number !== undefined
    ? `${repo}-${number}-${workflowName}-${suffix}`
    : `${repo}-${workflowName}-${suffix}`;
}

/**
 * Reap the sandbox workspace of a run that just finished **successfully**
 * (issue #106). Only ephemeral per-run workspaces are removed here: the
 * reusable per-target ones (`workspace: per-target-reuse` /
 * `per-target-recreate`) are a warm cache (issue #107) whose eviction
 * is owned by the backstop TTL/LRU sweep, so re-review fanout keeps its warm
 * `node_modules`. Failures are left for the sweep too (post-mortem debugging).
 * Best-effort — never throws into the already-succeeded run.
 *
 * Also GCs the run's `.lastlight/` artifact-store namespace (Plan 8), but
 * ONLY when the workspace dir was actually removed above — this runs well
 * after `post-review` (the run has already finished), and the reuse/recreate
 * early-return above means a per-target run (pr-review, pr-fix, build) skips
 * gc here too, exactly like it skips the workspace reap: those artifacts stay
 * on disk as part of the same warm cache. For the local backend this is
 * redundant with the `rmSync` above (both remove the same on-disk tree); the
 * real payoff is a future S3 backend, where `gc` is the only thing that
 * reaches the remote objects.
 */
export function reapOnSuccess(workflowName: string, taskId: string, config: ExecutorConfig): void {
  const rt = getRuntimeConfig();
  if (rt?.cleanup?.sandbox?.reapOnCompletion === false) return;
  if (isPerTargetWorkspace(workflowName)) return;
  try {
    const { removed } = reapSandboxWorkspace({
      taskId,
      stateDir: config.stateDir ?? rt?.stateDir ?? "data",
      sandboxDir: config.sandboxDir ?? rt?.sandboxDir,
    });
    if (removed) {
      artifactStore.gc(taskId).catch((err: unknown) => {
        reapLog.warn("Artifact gc failed", { taskId, err });
      });
    }
  } catch {
    /* best effort — a reap failure must not fail a successful run */
  }
}

/**
 * The repo layer handed to the runner, with its `approval` replaced by the run's
 * COMPOSED map. The runner lays `repoConfig.approval` over the caller's map (so a
 * caller that did not pre-compose — the `lastlight/evals` API — still gets repo
 * over operator); a caller that DID compose must therefore hand it the composed
 * map, or the bare `approval:` would override the autonomy layers. A shallow
 * copy: the persisted record is built from the original.
 */
export function withRunApproval<T extends { approval: Record<string, boolean> } | undefined>(
  repoConfig: T,
  approval: Record<string, boolean> | undefined,
): T {
  if (!repoConfig || !approval) return repoConfig;
  return { ...repoConfig, approval };
}

/**
 * Read a numeric leaf off the untyped dispatch `extra`. Anything else — absent,
 * a string, a stale shape — reads as "no snapshot", which is the inert case.
 */
function numberFromExtra(
  extra: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const v = extra?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * The one `skip_if` row that `fix.maxFlakyDeferrals` makes conditional.
 *
 * Matched literally rather than by pattern: the promotion has to be greppable
 * from the YAML, and a fuzzy match would also strip an overlay's own unrelated
 * `flaky` guard.
 *
 * It reads the PARSED class off the marker harvest rather than substring-matching
 * the diagnose phase's output, because the output form matched an agent's prose
 * ("this is not `class=flaky`…"), matched a `{{priorAttempts}}` line replayed
 * from an EARLIER attempt, and evaluated empty across a resume boundary — so the
 * guard silently ran the full sandbox on exactly the verdicts it exists to stop.
 * Keep this string byte-identical to the row in both fix workflow YAMLs.
 */
export const FLAKY_SKIP_IF_EXPRESSION = "scratch.fixMarkers.diagnosis.class == 'flaky'";

/**
 * Promote a third consecutive `flaky` diagnosis to `reproducible` by dropping
 * the `flaky` row from the `fix` phase's `skip_if` for this run.
 *
 * §S1: `flaky` short-circuits the `fix` phase — by its own definition there is
 * nothing to fix — but it is **bounded**. Without the cap, a daily
 * `fix-red-dependency-prs` against a PR with one flaky test produces an
 * unbounded series of free full runs; and if a job reports flaky three times
 * running it is not flaky, it is an intermittent real failure — exactly the PR a
 * human would want attempted. So `fix.maxFlakyDeferrals: 2` deferrals, and the
 * THIRD consecutive `flaky` spends a normal attempt.
 *
 * `flakyDeferrals` counts PRIOR runs, so the off-by-one lands here: `0` and `1`
 * still defer, `2` (the third such diagnosis) runs. Same predicate
 * `renderContext` exposes to the prompts as `{{flakyPromoted}}`.
 *
 * **Why a list edit and not an expression.** `skip_if`'s grammar
 * (`core/loop-eval.ts`) is `contains()` / `==` / `!=` against a dotted path, and
 * the list is OR-ed: there is no negation and no conjunction, so
 * "`class=flaky` AND NOT promoted" is not expressible — and the alternatives
 * (a new operator, or template-rendering the expressions) are engine changes
 * bought for one caller. The conjunction instead lands where its second term
 * already lives: the promotion is a fact about the PR's history, known before
 * the run starts, so the run's guard list is composed from it. The other two
 * rows are unconditional and are never touched.
 *
 * The loaded definition is a process-global cache entry, so a promoted run gets
 * a shallow copy; an unpromoted one gets the definition back by identity.
 */
export function promoteFlakyDiagnosis(
  definition: AgentWorkflowDefinition,
  flakyDeferrals: number | undefined,
  fix: FixConfig,
): AgentWorkflowDefinition {
  if (!isFlakyPromoted(flakyDeferrals, fix)) return definition;
  let promoted = false;
  const phases = definition.phases.map((phase) => {
    const exprs = phaseSkipIfExpressions(phase);
    if (!exprs.includes(FLAKY_SKIP_IF_EXPRESSION)) return phase;
    promoted = true;
    const kept = exprs.filter((e) => e !== FLAKY_SKIP_IF_EXPRESSION);
    // An empty `skip_if` is a schema violation (min 1), so drop the field.
    return { ...phase, skip_if: kept.length > 0 ? kept : undefined };
  });
  return promoted ? { ...definition, phases } : definition;
}

/**
 * Run a named agent workflow against a target.
 *
 * If a workflow_run row already exists for this trigger, we reuse it and let
 * the runner's definition-driven resume pick up after the last completed
 * phase — including the paused/approved/rejected paths. Otherwise we create a
 * fresh row so the dashboard sees it immediately.
 */
export async function runSimpleWorkflow(
  workflowName: string,
  request: SimpleWorkflowRequest,
  config: ExecutorConfig,
  callbacks: RunnerCallbacks,
  db: StateDb,
  models?: ModelConfig,
  approvalConfig?: ApprovalGateConfig,
  bootstrapLabel = "lastlight:bootstrap",
  variants?: VariantConfig,
  concurrency?: { maxWorkflows: number; maxQueueWaitMs: number },
): Promise<WorkflowResult & { backpressure?: boolean; notBefore?: string }> {
  // The run this dispatch holds live (`./live-runs.ts`), from before its row is
  // created or reused until this function returns — so a duplicate trigger in
  // ANY part of that window (the start hooks, the scheduler, the wrap-up) meets
  // a live run rather than a free one (issue #488).
  const hold: LiveHold = { release: () => {} };
  try {
    return await runSimpleWorkflowBody(
      hold, workflowName, request, config, callbacks, db, models, approvalConfig,
      bootstrapLabel, variants, concurrency,
    );
  } finally {
    hold.release();
  }
}

interface LiveHold {
  release: () => void;
}

async function runSimpleWorkflowBody(
  hold: LiveHold,
  workflowName: string,
  request: SimpleWorkflowRequest,
  config: ExecutorConfig,
  callbacks: RunnerCallbacks,
  db: StateDb,
  models: ModelConfig | undefined,
  approvalConfig: ApprovalGateConfig | undefined,
  bootstrapLabel: string,
  variants: VariantConfig | undefined,
  concurrency: { maxWorkflows: number; maxQueueWaitMs: number } | undefined,
): Promise<WorkflowResult & { backpressure?: boolean; notBefore?: string }> {
  // Kill switch — the BACKSTOP copy.
  //
  // The switch is read twice above this line, and has to be: `dispatch` reads
  // it before it reacts 👀 or posts the `last-light/review` placeholder, and
  // `dispatchWorkflow` reads it before the PR state machine spends its GitHub
  // reads. Both of those are about side effects this function is far too late
  // to prevent. This read is kept anyway: it is the invariant itself — no run
  // row is ever created for a disabled workflow — stated at the only place
  // that creates one, rather than only at the two gates that happen to sit in
  // front of today's callers.
  //
  // Returning success=true keeps callers (router, cron tick, etc.) from
  // treating a deliberate setting as an error.
  if (!(await db.isWorkflowEnabled(workflowName))) {
    workflowLog.info("Skipped — disabled in admin dashboard", { workflowName });
    return { success: true, phases: [] };
  }

  // `let`: the fix family's `flaky` cap composes the run's `skip_if` list from
  // the PR's deferral history below (see `promoteFlakyDiagnosis`). Everything
  // else gets the loader's cached definition back by identity.
  let definition = getWorkflow(workflowName);
  const { owner, repo, issueNumber, prNumber } = request;
  const notify = callbacks.postComment || (async () => {});

  // ── Effective (base ⊕ repo) config for this run ────────────────────────────
  //
  // The repo layer was resolved once at dispatch (issue #180). From here down,
  // ONLY the effective maps are used — they're already the merged result, so
  // every downstream consumer (the `{{models.x}}` template chain seeded on
  // `ctx` below, the runner's PhaseResolver, the approval gate) sees one
  // consistent view without re-deriving the merge. No layer ⇒ these are the
  // caller's own maps by identity, so behaviour is unchanged.
  const repoConfig = request.repoConfig;
  const effectiveVariants = repoConfig?.variants ?? variants;
  // The same stage, its OTHER projection: what becomes of the PR this build
  // opens. Read from the operator's config (the gate hands back gates, not a
  // merge policy) and keyed on the same dispatch markers, so an `@bot build`
  // and an autonomous build of the same issue differ here too.
  const autonomyMerge = resolveAutonomyMerge(request.extra, getAutonomyConfig().stages);
  if (autonomyMerge.configured !== autonomyMerge.effective) {
    // The one case where the two disagree. Logged rather than silently
    // downgraded: an operator who asked for `auto-low-impact` and got a parked
    // PR is owed the reason, and it is not a misconfiguration to warn about.
    simpleLog.info("Autonomy merge policy not actionable — parking the PR for a human", {
      workflowName,
      configured: autonomyMerge.configured,
      effective: autonomyMerge.effective,
      reason: "no impact signal exists for a feature PR yet",
    });
  }
  // The approval map: operator ⊕ repo `approval:` (every run), then — for an
  // autonomous dispatch only — the stage's gates and the repo's
  // `autonomy.gates`, each leaf `true` or `false`. See `composeRunApproval`. The
  // effect is that an autonomous build and an `@bot build` of the same repo can
  // differ: same workflow, same repo, different dispatch.
  const baseApproval = repoConfig?.approval ?? approvalConfig;
  const effectiveApproval = composeRunApproval(baseApproval, request.extra, repoConfig?.autonomyGates);
  // The policy blocks have no caller-supplied counterpart (they aren't runner
  // parameters — `runWorkflow.length` is frozen at 9), so the un-overridden case
  // reads the operator's boot config directly. `review` gets no substitution
  // here: nothing in a run consumes it (Phase 7 resolves the trigger mode at
  // dispatch, before a run exists), and it must not reach the template context —
  // see the note on `ctx` below.
  const effectiveFix = repoConfig?.fix ?? operatorFix();
  const effectiveDependencies = repoConfig?.dependencies ?? operatorDependencies();
  // Issue #385: the run's effective gate budget (repo-clamped) and the sandbox's
  // default timeouts, seeded on the context below.
  const runGate = repoConfig?.gate ?? effectiveGate();
  const sandboxTimeouts = getSandboxTimeouts();

  // ── Per-attempt fix policy (04-retry.md §4.4, 09-state-machine.md §S1) ─────
  //
  // Two facts about the PR, both projected onto `request.extra` by
  // `renderContext` at dispatch: how many attempts this problem has already
  // cost, and how many consecutive `flaky` verdicts it has deferred on. They
  // resolve against the run's EFFECTIVE `fix:` block, so a repo that clamped
  // itself down is escalated and promoted on its own numbers.
  const flakyDeferrals = numberFromExtra(request.extra, "flakyDeferrals");
  // The JOURNAL's length, not `attempt` — locked decision 10. `attempt` re-arms
  // on a retry and `priorAttempts` survives one, so this is the field that
  // knows how many times the PR has actually been tried.
  const priorAttempts = Array.isArray(request.extra?.priorAttempts)
    ? request.extra.priorAttempts.length
    : undefined;
  const effectiveModels = escalateFixModel(
    workflowName,
    repoConfig?.models ?? models,
    priorAttempts,
    effectiveFix,
  );
  definition = promoteFlakyDiagnosis(definition, flakyDeferrals, effectiveFix);

  // Identify the trigger uniquely. Issue/PR-scoped workflows include the
  // number; repo-scoped workflows (e.g. health) just identify by repo+name;
  // Slack-initiated runs pass an explicit `slack:*` id for thread scoping.
  const number = issueNumber ?? prNumber;
  const triggerId = request.triggerId
    ?? (number !== undefined
      ? `${owner}/${repo}#${number}`
      : `${owner}/${repo}::${workflowName}`);

  // When the dispatcher passes `prePopulateBranch` (set for pr-review /
  // pr-fix from the actual PR head ref), use that as the `branch` template
  // var too — the agent's workspace is going to be checked out at that
  // ref, so the prompt should reflect reality rather than a lastlight/N-slug
  // name that doesn't exist. Build-style workflows still get the synthesized
  // lastlight/N-slug branch they create themselves.
  // Minted here so the NO-issue-number fallback branch can carry it (keeping two
  // such builds on a repo off one shared `lastlight/<workflow>` branch). Reused
  // as the run id on the fresh path below; the reuse path overrides with the
  // existing run's id and pins the stored branch, so this value is discarded there.
  const freshWorkflowId = randomUUID();
  // `let`, not `const`: when we reuse an existing run below the resolution is
  // redone with the run's stored context so the branch can't drift off the
  // already-pushed name on resume — see `resolveRunBranch`.
  let { branch, prePopulateBranch: effectivePrePopulateBranch } = resolveRunBranch({
    requestPrePopulateBranch: request.prePopulateBranch,
    issueNumber: number,
    issueTitle: request.issueTitle,
    workflowName,
    workflowId: freshWorkflowId,
  });

  // ── Resume handling ────────────────────────────────────────────────────────
  //
  // If a workflow_run already exists for this trigger, reuse its id. The
  // runner re-runs from the top and the executions ledger (`shouldRunPhase`)
  // skips already-completed phases — no per-workflow branching needed.

  // Only reuse a workflow_run row when the existing run is still live
  // (running/paused). `getWorkflowRunByTrigger` already filters out
  // completed rows — a fresh re-trigger for a succeeded run falls through
  // to the `else` branch, creating a new workflow_run_id and a new set of
  // dedup-scoped executions.
  let workflowId: string;
  let taskId: string;
  let issueDir: string;
  let existingRun = await db.runs.getByTrigger(triggerId);
  if (existingRun && existingRun.workflowName === workflowName && !isOwnedRun(existingRun)) {
    // A live run of this workflow for this trigger belongs to another engine
    // (KNOWN_RUN_ENGINES) — a newer release's run, seen after a rollback.
    // Neither reuse it (that would re-run it from the top on this engine) nor
    // start a second one beside it (it still owns the workspace). Report it as
    // parked: the dispatch path treats that as a non-failure.
    simpleLog.warn("Live run for this trigger is owned by another workflow engine — not dispatching", {
      runId: existingRun.id,
      workflowName,
      engine: existingRun.engine,
    });
    return { success: true, paused: true, phases: [] };
  }
  if (existingRun && existingRun.workflowName === workflowName) {
    const claimed = await claimExistingRun(existingRun, db);
    if (!claimed) {
      simpleLog.info("Run is live or already handled — not starting a second scheduler", {
        runId: existingRun.id,
        workflowName,
      });
      // Parked, not failed — the same answer the other-engine guard gives.
      return { success: true, paused: true, phases: [] };
    }
    hold.release = claimed.release;
    existingRun = claimed.run;
    workflowId = existingRun.id;
    const stored = (existingRun.context || {}) as Record<string, unknown>;
    taskId = (stored.taskId as string | undefined) ||
      workflowScopedTaskId(repo, number, workflowName, workflowId);
    // Recover issueDir from stored context so resumed runs use the same
    // workspace path as the original.
    issueDir = (stored.issueDir as string | undefined)
      || `.lastlight/${buildAssetIssueKey(workflowName, number, workflowId)}`;
    // Re-resolve the branch with the run's stored context. A resume event (e.g.
    // an approval response) carries an empty issue title, so the fresh
    // computation above drifts to the `lastlight/N-issue-N` fallback — but the
    // executor already pushed under the original title-slug name. Pinning to the
    // stored branch keeps every re-entered phase's `{{branch}}` correct, most
    // critically the PR phase's `head:` ref (otherwise GitHub 422s on create).
    ({ branch, prePopulateBranch: effectivePrePopulateBranch } = resolveRunBranch({
      stored,
      requestPrePopulateBranch: request.prePopulateBranch,
      issueNumber: number,
      issueTitle: request.issueTitle,
      workflowName,
      // Stored branch wins on resume; this only matters for a legacy row that
      // never stored one, where the run's own id disambiguates as on a fresh run.
      workflowId,
    }));
    const handled = await handleExistingRun(existingRun, definition, notify, db);
    if (handled) return handled;
  } else {
    workflowId = freshWorkflowId;
    // A fresh id cannot be live anywhere yet; register it before `createRun`
    // makes the row visible to `getByTrigger`, so a duplicate trigger that
    // finds the row always finds it live.
    hold.release = markRunLive(workflowId);
    taskId = workflowScopedTaskId(repo, number, workflowName, workflowId);
    // Issue-scoped workflows share a dir by issue number; non-issue
    // workflows (explore, health, etc.) get a run-scoped dir so
    // concurrent sessions never overlap.
    //
    // Server mode + pre-cloned + a whole-workspace backend relocates the docs
    // to the workspace root (reached via `../`) so `git add -A` can't sweep
    // them in; see artifactIssueDir.
    issueDir = artifactIssueDir(
      config,
      buildAssetIssueKey(workflowName, number, workflowId),
      !!effectivePrePopulateBranch,
    );
    // Concurrency authority differs by backend: docker/gondolin use the tuned
    // app-level `maxWorkflows`; the k8s backend defers to the namespace
    // ResourceQuota (spec/09-sandbox.md (Concurrency)) and keeps only an absurdly-high sanity fuse,
    // so it admits freely here and requeues later if a pod-create is quota-rejected.
    const admitCap =
      config.sandbox === "kubernetes" ? K8S_SANITY_FUSE : concurrency?.maxWorkflows ?? Infinity;
    const overCap = (await db.runs.countRunning()) >= admitCap;
    const runStatus: "running" | "queued" = overCap ? "queued" : "running";
    await db.runs.createRun({
      id: workflowId,
      workflowName,
      triggerId,
      owner,
      repo,
      issueNumber: issueNumber ?? prNumber,
      currentPhase: definition.phases[0]?.name || "phase_0",
      status: runStatus,
      // Actor logging (issue #205): the ORIGINAL trigger. Falls back to
      // `sender` so pre-actor callers still attribute to the acting handle.
      triggeredBy: request.triggeredBy ?? request.sender,
      triggerActorType: request.triggerActorType,
      context: {
        kind: definition.kind,
        owner,
        branch,
        taskId,
        issueDir,
        prePopulateBranch: effectivePrePopulateBranch,
        models: effectiveModels as Record<string, unknown> | undefined,
        variants: effectiveVariants as Record<string, unknown> | undefined,
        // What the repo's own `.lastlight/` contributed to THIS run — the tree
        // sha it came from, the leaves it actually won, and everything that was
        // dropped. Persisted (rather than re-derived on read) because the layer
        // is TTL-cached and mutable: by the time anyone asks why a run picked a
        // model, the repo's default branch may have moved on.
        repoConfig: repoConfig ? repoConfigRunRecord(repoConfig) : undefined,
        // The triggering comment is the one thing resume can't re-read (it
        // re-fetches the issue or ticket instead), so it is stored: without it
        // a queued mention ran after admission with nothing asked.
        commentBody: request.commentBody,
        ...request.extra,
      },
      startedAt: new Date().toISOString(),
    });
    simpleLog.info("Created workflow run", { workflowId, workflowName, status: runStatus });
    if (overCap) {
      // On k8s the cap is the runaway-loop sanity fuse (the ResourceQuota is the
      // real authority), not a tuned concurrency limit — word it accurately.
      const capReason =
        config.sandbox === "kubernetes"
          ? `the safety fuse (${admitCap}) is reached`
          : `the concurrency limit (${admitCap}) is reached`;
      const ackId = await notify(
        `\`${workflowName}\` is queued — ${capReason}.` +
        ` It'll start automatically when a slot frees.`,
      );
      // The ack is TRANSIENT: it promises the run will start, so it stops being
      // true the moment the run leaves the queue. Stash the comment handle so
      // the admission controller can retract it on admit / rewrite it on TTL
      // expiry (issue #244) — otherwise a run that starts and then legitimately
      // no-ops leaves this comment as the only trace, reading as "it queued and
      // never came back". GitHub and Jira return where it landed; Slack resolves void.
      if (ackId) {
        await db.runs.mergeScratch(workflowId, { queuedAck: ackId });
      }
      return { success: true, queued: true, phases: [] };
    }
  }

  // The server-store key for this run's artifacts (owner/repo/issueKey). Kept
  // separate from issueDir because issueDir is an agent-facing *path* that may
  // now carry a `../` prefix (relocated runs) — deriving the key by stripping
  // `.lastlight/` off issueDir would then break. `buildAssetsRelocated` reads
  // the decision back off the resolved issueDir so reused/resumed rows stay
  // consistent with however the original dispatch formed it.
  const issueKey = buildAssetIssueKey(workflowName, number, workflowId);
  const buildAssetsRelocated = issueDir.startsWith("../");

  // Surface the run id to the dispatch layer as soon as it's known (either
  // fresh or reused), and WAIT for it.
  //
  // This used to be fire-and-forget, which was safe only because the hook's
  // setup — creating the progress notifier, seeding the checklist, recording
  // the review check — was synchronous and therefore complete before the first
  // `reporter.*` call could observe it. That setup now does real I/O, so
  // letting it run in the background reintroduces the race it was written to
  // avoid: a reporter call landing before the notifier it is supposed to
  // update exists. A failure still only logs — a broken downstream hook must
  // not fail the run — but it can no longer overlap the run it precedes.
  if (callbacks.onRunStart) {
    try {
      await callbacks.onRunStart(workflowId);
    } catch (err: unknown) {
      simpleLog.warn("onRunStart callback threw", { err });
    }
  }

  // ── Seed the in-place progress checklist ───────────────────────────────────
  //
  // For workflows that opt into `status_checklist`, build the task-list model
  // from the definition's phases and publish the initial surface (one GitHub
  // comment / one Slack message that subsequent phases edit in place). On a
  // resumed run we re-seed the SAME surface (the transport re-attaches to the
  // stored comment id / message ts) and mark already-completed phases done.
  if (callbacks.reporter && definition.status_checklist) {
    const completed = new Set(
      (existingRun?.phaseHistory ?? []).map((h) => h.phase),
    );
    const model = buildProgressModel(definition, {
      workflowName,
      number,
      issueTitle: request.issueTitle,
      owner,
      repo,
      branch,
      completed,
      runUrl: runDashboardUrl(callbacks.publicUrl, workflowId, workflowName),
    });
    await callbacks.reporter.start(model).catch((err: unknown) => {
      simpleLog.warn("reporter.start threw", { err });
    });
  }

  // ── Build template context ─────────────────────────────────────────────────
  //
  // The context snapshot is the agent's primary view of the task. All
  // user-provided text is wrapped in <<<USER_CONTENT_UNTRUSTED>>> markers so
  // the agent — anchored by agent-context/security.md — treats them as data
  // rather than instructions. The trigger metadata (sender, branch, issue
  // ref) sits outside the wrappers so identity is established out-of-band.
  //
  // For build/pr-fix/explore workflows the dispatch path (src/server.ts)
  // pre-fetches the real issue body + full comment thread and stitches them
  // into request.extra.combinedContext (one screening call). For everything
  // else we fall back to whatever the envelope carried.

  const contextSnapshot = buildContextSnapshot({
    owner,
    repo,
    issueNumber,
    issueTitle: request.issueTitle,
    issueBody: request.issueBody,
    commentBody: request.commentBody,
    sender: request.sender,
    branch,
    combinedContext: request.extra?.combinedContext as string | undefined,
  });

  const ctx: TemplateContext = {
    owner,
    repo,
    // A PR is its own GitHub number, so for PR-scoped workflows (pr-review /
    // pr-fix, triggered by a `pr.*` webhook that carries only `prNumber`)
    // fall back to it — otherwise `issueNumber` is 0 and the `post-review`
    // action can't find the PR to post against. Mirrors the DB run row and
    // taskId, both of which already key off `issueNumber ?? prNumber`.
    issueNumber: issueNumber ?? prNumber ?? 0,
    // Surface the PR number explicitly too; `post-review` prefers it over
    // `issueNumber`, and PR-scoped prompts can reference `{{prNumber}}`.
    prNumber,
    issueTitle: request.issueTitle || "",
    issueBody: request.issueBody || "",
    issueLabels: request.issueLabels || [],
    commentBody: request.commentBody || "",
    sender: request.sender,
    // The bot's `@mention` handle (e.g. `@last-light`), for approval-gate and
    // command help strings in workflow YAML — `{{botMention}} approve`.
    botMention: `@${getBotName()}`,
    branch,
    taskId,
    issueDir,
    // True only in server mode — prompts gate their `git add .lastlight/ &&
    // commit` behind `{{#if !externalizeArtifacts}}` so the handoff docs are
    // never committed into the target repo (they're harvested to the server
    // store instead). Absent/false ⇒ repo behaviour (commit the docs).
    externalizeArtifacts: config.buildAssets === "server",
    // The agent publishes its own notes unless they are externalized; a
    // claude-code phase also skips it (runner `promptContextFor`).
    skipAgentPublish: config.buildAssets === "server",
    // Dashboard base URL for the {{artifactUrl}} helper (server-mode doc links).
    publicUrl: callbacks.publicUrl,
    // Public, unauthenticated, image-only base URL for inline screenshot embeds
    // in the browser-QA comment (so GitHub's image proxy can fetch them without
    // a login). The agent appends `/<name>.png` per screenshot it saves. Empty
    // when no PUBLIC_URL is configured — the prompt then falls back to
    // filename-only references via `{{#if !artifactBaseUrl}}`. issueKey is
    // issueDir minus the `.lastlight/` prefix.
    artifactBaseUrl: callbacks.publicUrl
      ? `${String(callbacks.publicUrl).replace(/\/+$/, "")}/admin/api/public/artifacts/${owner}/${repo}/${issueKey}`
      : "",
    bootstrapLabel,
    contextSnapshot,
    // Forwarded to the executor (via gitSandboxAccessForWorkflow) so the
    // harness pre-clones this branch into the sandbox workspace before
    // the agent starts. Stored on the workflow_run row above; also lives
    // on ctx so the runner can read it without an extra DB lookup.
    prePopulateBranch: effectivePrePopulateBranch,
    // True when a dependency-update bot owns the branch (`dependabot/…`,
    // `renovate/…`) — the same list `github_publish` refuses. On such a branch
    // `dependabot-ci-fix` drives the bot instead of pushing, so its messages
    // branch on `{{#if botOwnedBranch}}` rather than claiming a push (#442).
    botOwnedBranch: isBotOwnedBranch(branch),
    // EFFECTIVE models — the repo layer is already folded in, so the existing
    // `{{models.<phase>}}` chain in the engine's `resolveModelVariant` needs no
    // knowledge of repo config at all.
    models: effectiveModels as unknown as Record<string, unknown>,
    // Reasoning-effort overrides per phase. Empty/undefined entries skip
    // the --variant flag (model uses its default effort). Effective, as above.
    variants: effectiveVariants as unknown as Record<string, unknown> | undefined,
    // EFFECTIVE policy blocks (issues #251, #252), so a prompt can render
    // `{{fix.maxAttempts}}` / `{{dependencies.autoMergeMaxImpact}}` and state the
    // budget it is actually running under rather than a number frozen in prose.
    //
    // `review` is deliberately NOT seeded here. `renderTemplate` resolves a
    // dotted key against `ctx` FIRST and only falls back to `ctx.phaseOutputs`
    // when the first segment is absent — and `build.yaml`'s reviewer loop emits
    // `output_var: review`, which `prompts/pr.md` reads as `{{review.approved}}`
    // / `{{review.cycles}}`. A top-level `review` object would shadow it and
    // make every build PR claim unresolved reviewer issues. The review policy
    // has no prompt consumer anyway: Phase 7 reads it in code, off
    // `RunRepoConfig.review` / the runtime config.
    fix: effectiveFix as unknown as Record<string, unknown>,
    dependencies: effectiveDependencies as unknown as Record<string, unknown>,
    // The autonomy stage's merge policy for THIS dispatch — `{{#if
    // autonomyMerge.auto}}` in `prompts/pr.md` is the only reader. `none` for
    // every human-triggered build, whatever the stage says; see
    // `resolveAutonomyMerge`. No phase emits an `autonomyMerge` `output_var`,
    // so this shadows nothing (the trap that keeps `review` off this context).
    autonomyMerge: autonomyMerge as unknown as Record<string, unknown>,
    // Issue #385 — every timeout a phase reads comes from here, never a YAML or
    // code literal: `timeout_seconds: { from: gate.timeoutSeconds }`, the prompt's
    // `{{gate.timeoutSeconds}}`, and the engine's `until_bash` fallback
    // (`timeouts.untilBashSeconds`). `gate` is the EFFECTIVE (repo-clamped) block.
    //
    // Both names were checked against every `output_var` in workflows/*.yaml —
    // the shadowing trap that keeps `review` off this context (see above) does
    // not apply: no phase emits `gate` or `timeouts`. `runWorkflow` backfills
    // both for callers that build their own context (resume of an older run,
    // the evals harness).
    gate: runGate as unknown as Record<string, unknown>,
    timeouts: {
      agentSeconds: sandboxTimeouts.agentTimeoutSeconds,
      commandSeconds: sandboxTimeouts.commandTimeoutSeconds,
      untilBashSeconds: sandboxTimeouts.untilBashTimeoutSeconds,
    },
    // Slack-initiated runs need the runner to pause/resume on the thread id,
    // not on owner/repo#N. Passing the override through here keeps the
    // runner's triggerId derivation in one place.
    triggerIdOverride: request.triggerId,
    // Extra workflow-specific args (e.g. mode: scan from cron, or the PR fix
    // payload). These become top-level ctx keys so prompt templates can read
    // them directly via {{failedChecks}} etc.
    ...(request.extra || {}),
  };

  // In server mode, tag the run's config with its artifact identity so the
  // executor's stage-in/harvest seam can locate this run's docs in the store
  // at `<buildAssetsDir>/<owner>/<repo>/<issueKey>/`, plus whether the docs
  // live at the workspace root (relocated) so `hostRepoDirFor` stages/harvests
  // there instead of inside the repo checkout.
  // In repo mode, name the run's own notes dir, so a claude-code phase's notes
  // are published from there alone (never another run's).
  const runConfig: ExecutorConfig =
    config.buildAssets === "server"
      ? {
          ...config,
          buildAssetsKey: { owner, repo, issueKey },
          buildAssetsRelocated,
        }
      : isNotesDir(issueDir)
        ? { ...config, notesDir: issueDir }
        : config;

  try {
    const result = await runWorkflow(
      definition,
      ctx,
      runConfig,
      callbacks,
      db,
      effectiveModels,
      effectiveApproval,
      workflowId,
      effectiveVariants,
      // 10th arg: the repo layer itself, for the per-run asset resolver. The
      // merged config above is already effective; this carries the on-disk
      // layer root the runner appends to the asset stack. Its `approval` is the
      // COMPOSED map, because the runner lays the repo map over the caller's
      // (see `runWorkflowBody`) and the bare repo map would undo the autonomy
      // layers above it.
      withRunApproval(repoConfig, effectiveApproval),
    );

    if (result.success && !result.paused) {
      await db.runs.finishRun(workflowId, "succeeded");
      reapOnSuccess(workflowName, taskId, config);
    } else if (result.backpressure) {
      // k8s ResourceQuota rejected a pod-create: requeue, don't fail. The
      // AdmissionController promotes it again as capacity frees (spec/09-sandbox.md (Concurrency)).
      await db.runs.requeueRunning(workflowId, result.notBefore ? { notBefore: result.notBefore } : {});
      await notify(
        result.notBefore
          ? `\`${workflowName}\` hit its model's usage limit — it'll resume automatically after ${result.notBefore}.`
          : `\`${workflowName}\` is waiting for cluster capacity — it'll start automatically when a slot frees.`,
      );
      return { success: true, queued: true, backpressure: true, phases: result.phases };
    } else if (!result.success && !result.paused) {
      // A run cancelled out from under its runner (the admin cancel, or a
      // superseding review) stops at the next phase boundary and lands here.
      // It already reached its terminal state — and fired its terminal
      // observers — when it was cancelled; re-finishing it `failed` would
      // rewrite that history and conclude its review check a second time.
      if ((await db.runs.getRun(workflowId))?.status !== "cancelled") {
        await db.runs.finishRun(workflowId, "failed", {
          error: result.phases.find((p) => !p.success)?.error || "workflow failed",
        });
      }
    }

    return result;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.runs.finishRun(workflowId, "failed", { error: msg });
    throw err;
  }
}

/**
 * Claim an existing run for this dispatch, or `null` when its scheduler is
 * still executing in this process and the trigger must be a no-op — a second
 * `runWorkflow` on the same run id is the #488 failure.
 *
 * One exception waits instead of refusing: a run whose row says
 * `waiting_approval` has committed its pause and has no phase left to run, but
 * its scheduler is still posting the gate message. An approval that lands in
 * that window must resume the run once the old scheduler returns — refusing it
 * would leave the row `running` with no scheduler at all. The wait has no
 * deadline for the same reason: a slow post must delay the approval, never
 * drop it.
 *
 * After the wait the row decides. Still at `waiting_approval` and live-able
 * (`running` or `paused`) → claim it. Anything else means another dispatch
 * already resumed the run and its scheduler moved it on or finished it, so this
 * one must not start it again.
 */
async function claimExistingRun(
  run: WorkflowRun,
  db: StateDb,
): Promise<{ release: () => void; run: WorkflowRun } | null> {
  let current = run;
  if (run.currentPhase === "waiting_approval" && isRunLive(run.id)) {
    await waitForRunToStop(run.id);
    const now = await db.runs.getRun(run.id);
    if (
      !now ||
      now.currentPhase !== "waiting_approval" ||
      (now.status !== "running" && now.status !== "paused")
    ) {
      return null;
    }
    current = now;
  }
  const release = claimRun(current.id);
  return release ? { release, run: current } : null;
}

/**
 * Short-circuit for a workflow run that already has state. Returns a
 * WorkflowResult to return directly (already complete / rejected / still
 * paused), or `null` to continue into `runWorkflow` for normal resume.
 */
async function handleExistingRun(
  run: WorkflowRun,
  definition: ReturnType<typeof getWorkflow>,
  notify: (msg: string) => Promise<StoredNotice | void>,
  db: StateDb,
): Promise<WorkflowResult | null> {
  // Dedup: a duplicate trigger on an already-queued run must be a no-op.
  // Do NOT fall through to runWorkflow — that would execute it outside the cap.
  if (run.status === "queued") {
    simpleLog.info("Duplicate trigger for queued run — returning queued dedup", {
      runId: run.id,
      workflowName: run.workflowName,
    });
    return { success: true, queued: true, phases: [] };
  }

  // Workflow already completed: currentPhase is a terminal set_phase marker
  // (e.g. "complete") — i.e. not a declared phase, not a generated loop label
  // (`*_fix_N` / `*_recheck_N` / `*_iter_N`), and not the synthetic
  // "waiting_approval" pause marker. Don't re-run.
  if (
    run.currentPhase &&
    run.currentPhase !== "waiting_approval" &&
    !definition.phases.some((p) => p.name === run.currentPhase) &&
    PhaseRef.parse(run.currentPhase).kind === "phase"
  ) {
    await notify(`Workflow \`${run.workflowName}\` is already complete for this trigger.`);
    return {
      success: true,
      phases: [{ phase: "resume", success: true, output: "Already complete" }],
    };
  }

  // Paused awaiting approval — see if a human has responded.
  if (run.status === "paused" && run.currentPhase === "waiting_approval") {
    const pendingApproval = await db.approvals.getPendingForWorkflow(run.id);
    if (pendingApproval?.status === "approved") {
      // Resume is ledger-driven: the runner re-runs from the top and every
      // completed phase skips via `shouldRunPhase` (the executions ledger).
      // No currentPhase manipulation is needed — for an approve gate the
      // gated phase is already `done` so the runner proceeds past it; for a
      // reply gate the loop node resumes from `scratch.iteration`.
      simpleLog.info("Gate response received — resuming", {
        kind: pendingApproval.kind === "reply" ? "reply" : "approval",
        gate: pendingApproval.gate,
        workflowName: run.workflowName,
      });
      await db.runs.setRunning(run.id);
      if (pendingApproval.kind !== "reply") {
        await notify(`**Approval received** — resuming \`${run.workflowName}\`.`);
      }
      return null; // fall through to runWorkflow
    } else if (pendingApproval?.status === "rejected") {
      const reason = pendingApproval.response || "no reason given";
      await db.runs.finishRun(run.id, "failed", { error: `Rejected: ${reason}` });
      await notify(`Workflow \`${run.workflowName}\` was rejected. Reason: ${reason}`);
      return {
        success: false,
        phases: [{ phase: "rejected", success: false, output: `Rejected: ${reason}` }],
      };
    } else {
      await notify(`Workflow \`${run.workflowName}\` is paused, awaiting approval.`);
      return { success: true, phases: [], paused: true };
    }
  }

  // Normal resume — the runner's definition-driven resume takes over.
  simpleLog.info("Resuming", {
    workflowName: run.workflowName,
    triggerId: run.triggerId,
    lastPhase: run.currentPhase,
  });
  return null;
}
