/**
 * `pr-review` on the durable engine (#435 Phase 2): review one pull request
 * and post one formal review. Never modifies code.
 *
 * Both review shapes are ported (slice 13a: `review.analysis` off; 13b: on).
 *
 * **Analysis OFF** (the light path):
 *
 * - `triage` (`prompts/review-triage.md`, `{{models.review-triage}}`): a
 *   RE-REVIEW only (`reviewIsRereview`, from the dispatch snapshot), and only
 *   with `review.triage.enabled`; else skipped. Its `REVIEW_DEPTH: light`
 *   marker is a typed `parse` (`parseTriageMarker`, the YAML harvest's), and
 *   the depth is the `scratch.reviewTriage` the review prompt renders (the
 *   YAML seed `{ depth: full, baseline: true }`, or `{ depth: light, light:
 *   true }`), passed to the turn as a var. Every failure means a full
 *   review; a FAILED triage still reviews and posts, then fails the run (the
 *   YAML `all_done` chain, then `anyFailed`).
 * - The evidence pipeline's fourteen phases, each marked skipped.
 * - `review` (`prompts/review.md`, skills `pr-review` + `code-review`):
 *   writes `.lastlight/pr-review/findings.json`, under the YAML
 *   `command_policy`. A failed review posts nothing (`post-review`'s
 *   `none_failed`).
 *
 * **Analysis ON** (the evidence pipeline, in YAML order; triage is skipped,
 * and the seed's `skipReview` skips `review`, because `site-finalize` writes
 * findings.json):
 *
 * - `facts`, `seed`, `units`: bash steps running the script files
 *   `workflows/scripts/pr-review/<step>.sh` (`lib/pr-review-analysis.ts`),
 *   their parameters env and input files from the frozen vars (the
 *   dispatch's `specContext` + `reviewLedgerContext`), never rendered.
 * - `survey-units`: ONE recorded step, the app effect `pr-review:survey-units`
 *   (`services.ts`), which runs the YAML handler's own body
 *   (`surveyUnitsBody`) over the same `cache/unit-survey/` reply cache, so a
 *   replay never re-asks a unit and both engines share keys.
 * - `units-ingest`, `site-plan`: bash steps.
 * - `site-review`: the dynamic fan-out, inside ONE `ctx.sandboxSession`
 *   (`site-review`, opened on the phase model): the manifest read as one
 *   session step (`site-review:manifest`, host-side through `hostAgentCwd`,
 *   resolved by the engine's `resolveDynamicBranches`, concurrency clamped
 *   to the backend ceiling), the plan onto `scratch.fanout` (effect
 *   `site-review:plan`) before any branch, the branches as `ctx.parallel`
 *   lanes (each `site-review_branch_<id>`, its `_retry` on a soft or provider
 *   failure), then every branch's gate after the join, sequentially
 *   (`_check`), one `_regate` turn per branch whose gate said no, and its
 *   gate again (`_check_2`). The node fails only when every branch failed.
 * - `merge` (its stdout is `siteMerge`), `select` (`iterate`, the YAML
 *   `generic_loop`: `select_iter_<i>`, gated by `sites --check-select`;
 *   skipped on `SITE_MERGE_EMPTY`), `site-finalize`, and `reconcile` after
 *   the skipped review.
 *
 * A pipeline phase that fails does not stop the run (the YAML `all_done`
 * chain): the review still posts, then the run fails.
 *
 * **Post-review** (both shapes), three steps (design rule 4): **plan**
 * (decide, anchor, rank; no GitHub writes), **publish** (idempotent: before
 * each POST it reads the head's reviews and posts nothing when this run's
 * review is already there), **ledger** (the PR's review ledger onto the
 * row). All three are `handlers/post-review.ts`'s code, reached as app
 * effects (`lib/review-effects.ts`).
 *
 * Dispatch (`engine/pr-dispatch.ts`): the PR
 * gate (`resolveReviewTrigger`: mode, draft, dedup, supersede) decides BEFORE
 * the run exists, so no skip path runs inside the port; the checkout pins
 * the PR head (`policy.prepopulatePrHeadRef`, a fork through `headFetchRef`);
 * the snapshot's projection (`prState`, `explicitRequest`, `headSha`,
 * `reviewIsRereview`, `priorReview*`, `ciSection`, …) is in the vars, which
 * is where `resolveReviewPost` reads the dispatch-time review from. The
 * `last-light/review` check is opened and bound to the row when it is
 * created, and concluded from the row's terminal transition.
 *
 * **Only the harness posts.** Every agent and bash step runs with `read`
 * GitHub access: no step needs to write to GitHub, and no profile registers a
 * review-submitting tool. `post-review` posts with the harness's own client.
 * As a second line, `review-guard:baseline` records the bot's reviews when the
 * run starts and `post-review:guard` dismisses any formal review the bot
 * submitted since (one the harness did not post) and fails the run without
 * posting.
 *
 * No park point (a usage limit parks inside `ctx.agent`), so a step rename
 * never needs a version bump (decision 21).
 */

import { z } from "zod";
import type { Json, WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import {
  analysisScript,
  BACKEND_MAX_CONCURRENT,
  branchContextAppendix,
  gateRetrySection,
  HOST_READABLE_WORKSPACE,
  isProviderError,
  isSoftOutcome,
  modelFor,
  parseBranchManifest,
  parseTriageMarker,
  phaseNote,
  readAgentText,
  PR_HARVEST_HOOK,
  resolveDynamicBranches,
  REVIEW_FANOUT_PLAN_EFFECT,
  REVIEW_GUARD_BASELINE_EFFECT,
  REVIEW_GUARD_EFFECT,
  REVIEW_LEDGER_EFFECT,
  REVIEW_PLAN_EFFECT,
  REVIEW_PUBLISH_EFFECT,
  REVIEW_SURVEY_EFFECT,
  SELECT_POLICY_REASON,
  SITE_FANOUT,
  SITE_MERGE_EMPTY,
  SITE_POLICY_REASON,
  siteGateCheckText,
  siteGateScript,
  turnFailed,
  variantFor,
  type DurableConfigView,
  type FanoutPlanArgs,
  type ReviewGuardArgs,
  type ReviewGuardBaseline,
  type ReviewGuardResult,
  type ReviewLedgerArgs,
  type ReviewPlan,
  type ReviewPlanArgs,
  type ReviewPublishResult,
  type ReviewSurveyArgs,
  type ReviewTriageScratch,
  requestedFromBot,
  reviewRequestLabel,
  slackRepoTarget,
} from "lastlight-core/workflows";
import { defineWorkflow, iterate, type DurableSandboxSession } from "lastlight-workflow-engine/durable";
import type { AgentResult, AgentStepOptions } from "lastlight-workflow-engine/durable";

export const options = z.object({
  triageModel: z.string().default(""),
  triageVariant: z.string().default(""),
  reviewModel: z.string().default(""),
  reviewVariant: z.string().default(""),
  /** `models["review-summary"] || models.default`: the posted summary under the attention boundary (analysis on). */
  summaryModel: z.string().default(""),
  /** `review.triage`: the depth pass on a re-review. Off without a review block (the YAML's `triageEnabled: "false"`). */
  triage: z
    .object({ enabled: z.boolean().default(false), timeoutSeconds: z.number().int().nonnegative().default(0) })
    .default({ enabled: false, timeoutSeconds: 0 }),
  /** `review.analysis.enabled` (operator-only): the evidence pipeline. */
  analysisEnabled: z.boolean().default(false),
  /** `survey-units`: `{{models.review-survey}}` / `{{variants.review-survey}}`, else the phase's keys. */
  surveyModel: z.string().default(""),
  surveyVariant: z.string().default(""),
  /** `site-review`'s phase model (`review-site`, else `review-survey`): the session's, and every unpaired branch's. */
  siteModel: z.string().default(""),
  siteVariant: z.string().default(""),
  /** `models["review-site-pair"]`: a manifest item with `pair: true` runs on it (and `sites --plan --pair`). */
  sitePairModel: z.string().default(""),
  /** `select`: `review-select`, else `review`. */
  selectModel: z.string().default(""),
  selectVariant: z.string().default(""),
  /**
   * The YAML fan-out's `skip_satisfied_branches`: run each branch's gate
   * before the pool and start no session for a branch it already closes.
   * The packaged `site-review` does not set it.
   */
  skipSatisfiedBranches: z.boolean().default(false),
  /** `review.analysis`'s phase budgets and ceilings (seconds; 0 = the sandbox default). */
  analysis: z
    .object({
      factsTimeoutSeconds: z.number().int().nonnegative().default(0),
      seedTimeoutSeconds: z.number().int().nonnegative().default(0),
      reconcileTimeoutSeconds: z.number().int().nonnegative().default(0),
      surveyUnitsTimeoutSeconds: z.number().int().nonnegative().default(0),
      surveyUnitConcurrency: z.number().int().nonnegative().default(0),
      siteConcurrency: z.number().int().nonnegative().default(0),
    })
    .default({
      factsTimeoutSeconds: 0,
      seedTimeoutSeconds: 0,
      reconcileTimeoutSeconds: 0,
      surveyUnitsTimeoutSeconds: 0,
      surveyUnitConcurrency: 0,
      siteConcurrency: 0,
    }),
  /** `review.trigger`: `post-review`'s stale guard never drops a review under `on-request`. */
  trigger: z.enum(["eager", "after-checks", "on-request"]).default("on-request"),
  /** `review.generatedPaths`: a push touching only these is not material (the stale guard). */
  generatedPaths: z.array(z.string()).default([]),
});

export type PrReviewOptions = z.output<typeof options>;

/**
 * Models and variants through `modelFor` / `variantFor`; the review policy
 * from the run's EFFECTIVE (repo-clamped) `review:` block, frozen: the block
 * the dispatch gate decided with, so the post's stale guard (`trigger` /
 * `generatedPaths`) and the gate agree.
 */
export function configLayer(cfg: DurableConfigView): Partial<PrReviewOptions> {
  return {
    triageModel: modelFor(cfg, "review-triage", "triage"),
    triageVariant: variantFor(cfg, undefined, "triage"),
    reviewModel: modelFor(cfg, "review", "review"),
    reviewVariant: variantFor(cfg, "review", "review"),
    summaryModel: modelFor(cfg, undefined, "review-summary"),
    surveyModel: modelFor(cfg, "review-survey", "survey-units"),
    surveyVariant: variantFor(cfg, "review-survey", "survey-units"),
    // `{{#if models.review-site}}…{{/if}}{{#if !models.review-site}}{{models.review-survey}}{{/if}}`.
    siteModel: cfg.models["review-site"] || modelFor(cfg, "review-survey", "site-review"),
    siteVariant: variantFor(cfg, undefined, "site-review"),
    sitePairModel: cfg.models["review-site-pair"] || "",
    // `{{#if models.review-select}}…{{/if}}{{#if !models.review-select}}{{models.review}}{{/if}}`.
    selectModel: cfg.models["review-select"] || modelFor(cfg, "review", "select"),
    selectVariant: variantFor(cfg, "review", "select"),
    ...(cfg.review
      ? {
          triage: { enabled: cfg.review.triage.enabled, timeoutSeconds: cfg.review.triage.timeoutSeconds },
          analysisEnabled: cfg.review.analysis.enabled,
          analysis: {
            factsTimeoutSeconds: cfg.review.analysis.factsTimeoutSeconds,
            seedTimeoutSeconds: cfg.review.analysis.seedTimeoutSeconds,
            reconcileTimeoutSeconds: cfg.review.analysis.reconcileTimeoutSeconds,
            surveyUnitsTimeoutSeconds: cfg.review.analysis.surveyUnitsTimeoutSeconds,
            surveyUnitConcurrency: cfg.review.analysis.surveyUnitConcurrency,
            siteConcurrency: cfg.review.analysis.siteConcurrency,
          },
          trigger: cfg.review.trigger,
          generatedPaths: [...cfg.review.generatedPaths],
        }
      : {}),
  };
}

/**
 * The `review` phase's YAML `command_policy` with the pipeline off
 * (`reviewInstallPolicy` absent → `allow`). With it on, `install` is
 * `block` (`reviewInstallPolicy: "block"`, {@link reviewCommandPolicy}).
 */
export const REVIEW_COMMAND_POLICY = {
  install: "allow",
  test: "block",
  host: "block",
  reason:
    "This phase does not run the build, the linter or the test suite: CI already answered those, in the Context section. Cite it, or report the claim as unverified. Nothing outside the checkout counts: never search the machine for a missing dependency — stop, and leave the claim unprobed.",
} as const;

/**
 * The `review` turn's policy: the YAML `install: { from: reviewInstallPolicy,
 * default: allow }`, and `block` for a head that is not the base repository's
 * own branch ({@link sameRepoHead}): installing a fork's dependencies runs its
 * lifecycle scripts, which is running the PR author's code.
 */
export function reviewCommandPolicy(analysisEnabled: boolean, sameRepo: boolean) {
  return { ...REVIEW_COMMAND_POLICY, install: analysisEnabled || !sameRepo ? ("block" as const) : REVIEW_COMMAND_POLICY.install };
}

/**
 * Is the PR head a branch of the base repository itself, which only someone
 * with write access can push? From the dispatch snapshot (`prState.isFork`,
 * false only when the head repo is known to be the base repo). A fork, a head
 * fetched by `refs/pull/<n>/head`, or no snapshot at all is not: those PRs may
 * install nothing and run nothing of the head's.
 */
export function sameRepoHead(vars: Record<string, Json>): boolean {
  if (typeof vars.headFetchRef === "string" && vars.headFetchRef) return false;
  const state = vars.prState;
  if (!state || typeof state !== "object" || Array.isArray(state)) return false;
  return (state as Record<string, Json>).isFork === false;
}

/** The YAML run's `scratch.reviewTriage` seed with the pipeline off (`reviewTriageSeed`). */
const FULL_REVIEW: ReviewTriageScratch = { depth: "full", baseline: true };
/** The seed with the pipeline on: `site-finalize` writes findings.json, so `review` is skipped. */
const PIPELINE_REVIEW: ReviewTriageScratch = { depth: "full", baseline: true, skipReview: true };
/** What the YAML harvest writes over it on `REVIEW_DEPTH: light`. */
const LIGHT_REVIEW: ReviewTriageScratch = { depth: "light", light: true };

/**
 * The evidence pipeline's phases ahead of `review`, skipped with
 * `review.analysis` off (the YAML's `analysisEnabled != true`), in
 * declaration order (`reconcile`, after `review`, is skipped there).
 */
async function skipAnalysisPhases(ctx: WorkflowContext<unknown>): Promise<void> {
  await phaseNote(ctx, "prepare", "skipped");
  await phaseNote(ctx, "facts", "skipped");
  await phaseNote(ctx, "seed", "skipped");
  await phaseNote(ctx, "units", "skipped");
  await phaseNote(ctx, "survey-units", "skipped");
  await phaseNote(ctx, "units-ingest", "skipped");
  await phaseNote(ctx, "site-plan", "skipped");
  await phaseNote(ctx, "site-review", "skipped");
  await phaseNote(ctx, "merge", "skipped");
  await phaseNote(ctx, "select", "skipped");
  await phaseNote(ctx, "site-finalize", "skipped");
  await phaseNote(ctx, "probe-plan", "skipped");
  await phaseNote(ctx, "falsify", "skipped");
}

export async function run(ctx: WorkflowContext<PrReviewOptions>, opts: PrReviewOptions = ctx.options): Promise<WorkflowOutcome> {
  // The bot's reviews before any step runs: anything of the bot's after this
  // that post-review did not post is dismissed (`reviewGuard`).
  const baseline = await ctx.effect<ReviewGuardBaseline & Json>("review-guard:baseline", REVIEW_GUARD_BASELINE_EFFECT, null);
  // ── triage: how much review this push is owed (a re-review only; never
  // with the pipeline on, the YAML's `analysisEnabled == true` skip) ──────
  let depth = opts.analysisEnabled ? PIPELINE_REVIEW : FULL_REVIEW;
  let triageError: string | undefined;
  if (!opts.analysisEnabled && opts.triage.enabled && ctx.vars.reviewIsRereview === "true") {
    const triage = await ctx.agent("triage", {
      prompt: "prompts/review-triage.md",
      model: opts.triageModel || undefined,
      variant: opts.triageVariant || undefined,
      ...(opts.triage.timeoutSeconds > 0 ? { timeoutSeconds: opts.triage.timeoutSeconds } : {}),
      access: "read",
      turnHook: PR_HARVEST_HOOK,
      deferPhaseRecord: true,
      parse: (output) => parseTriageMarker(output),
    });
    if (triage.success) {
      await phaseNote(ctx, "triage", "success", {}, undefined, "phase");
      if (triage.value === "light") depth = LIGHT_REVIEW;
    } else {
      triageError = turnFailed("triage", triage).summary;
    }
  } else {
    await phaseNote(ctx, "triage", "skipped");
  }

  // ── the evidence pipeline (analysis on), or its skips ───────────────────
  const failures: string[] = [];
  if (opts.analysisEnabled) failures.push(...(await evidencePipeline(ctx, opts)));
  else await skipAnalysisPhases(ctx);

  // ── review: writes .lastlight/pr-review/findings.json (the pipeline wrote
  // it already when on: `skipReview`) ─────────────────────────────────────
  if (depth.skipReview) {
    await phaseNote(ctx, "review", "skipped");
    const reconcile = await ctx.bash("reconcile", analysisScript("reconcile", ctx.vars), {
      timeoutSeconds: opts.analysis.reconcileTimeoutSeconds || undefined,
      access: "read",
    });
    if (!reconcile.success) failures.push(phaseFailed("reconcile", reconcile));
    return postReview(ctx, opts, baseline, [...failures, ...(triageError ? [triageError] : [])]);
  }
  const review = await ctx.agent("review", {
    prompt: "prompts/review.md",
    skills: ["pr-review", "code-review"],
    model: opts.reviewModel || undefined,
    variant: opts.reviewVariant || undefined,
    access: "read",
    commandPolicy: reviewCommandPolicy(opts.analysisEnabled, sameRepoHead(ctx.vars)),
    vars: { scratch: { reviewTriage: depth as unknown as Json } },
    turnHook: PR_HARVEST_HOOK,
    deferPhaseRecord: true,
  });
  if (!review.success) {
    const rogue = await reviewGuard(ctx, baseline, "review");
    await phaseNote(ctx, "reconcile", "skipped");
    await phaseNote(ctx, "post-review", "skipped");
    return rogue ?? turnFailed("review", review);
  }
  await phaseNote(ctx, "review", "success", {}, undefined, "phase");
  await phaseNote(ctx, "reconcile", "skipped");
  return postReview(ctx, opts, baseline, triageError ? [triageError] : []);
}

/**
 * The review guard: a formal review of the bot's that post-review did not
 * post (none has posted yet) is dismissed and fails the run, which then posts
 * nothing. Null when there is none.
 */
async function reviewGuard(ctx: WorkflowContext<PrReviewOptions>, baseline: ReviewGuardBaseline, after: string): Promise<WorkflowOutcome | null> {
  const args: ReviewGuardArgs = { baseline, after };
  const guard = await ctx.effect<ReviewGuardResult & Json>("post-review:guard", REVIEW_GUARD_EFFECT, args as unknown as Json);
  if (guard.rogue.length === 0) return null;
  return {
    success: false,
    summary:
      `post-review: ${guard.rogue.length} formal review(s) on this pull request were not posted by the review harness ` +
      `(dismissed ${guard.dismissed.length}); not posting a review`,
  };
}

/**
 * `post-review`: plan → publish (idempotent) → ledger. `failures` are the
 * earlier phases that failed without stopping the run (the YAML `all_done`
 * chain): the review posts, then the run fails with the first.
 */
async function postReview(
  ctx: WorkflowContext<PrReviewOptions>,
  opts: PrReviewOptions,
  baseline: ReviewGuardBaseline,
  failures: string[],
): Promise<WorkflowOutcome> {
  const rogue = await reviewGuard(ctx, baseline, "review");
  if (rogue) {
    await phaseNote(ctx, "post-review", "failure", {}, undefined, "phase");
    return rogue;
  }
  const planArgs: ReviewPlanArgs = {
    policy: { analysisEnabled: opts.analysisEnabled, trigger: opts.trigger, generatedPaths: [...opts.generatedPaths] },
    summaryModel: opts.summaryModel,
  };
  const plan = await ctx.effect<ReviewPlan & Json>("post-review:plan", REVIEW_PLAN_EFFECT, planArgs as unknown as Json);
  if (plan.action === "fail") {
    await phaseNote(ctx, "post-review", "failure", {}, undefined, "phase");
    return { success: false, summary: plan.error };
  }
  let summary = plan.action === "done" ? plan.summary : "";
  if (plan.action === "post") {
    const published = await ctx.effect<ReviewPublishResult & Json>("post-review:publish", REVIEW_PUBLISH_EFFECT, plan as unknown as Json);
    if (!published.success) {
      await phaseNote(ctx, "post-review", "failure", {}, undefined, "phase");
      return { success: false, summary: published.error };
    }
    summary = published.summary;
  }
  const ledgerArgs: ReviewLedgerArgs = { ledger: plan.ledger ?? null, hostRepoDir: plan.hostRepoDir ?? null };
  await ctx.effect("post-review:ledger", REVIEW_LEDGER_EFFECT, ledgerArgs as unknown as Json);
  await phaseNote(ctx, "post-review", "success", {}, undefined, "phase");

  if (failures.length > 0) return { success: false, summary: failures[0]! };
  return { success: true, summary };
}

/** A failed phase's one-line reason. */
function phaseFailed(phase: string, r: { error?: string; stopReason?: string }): string {
  return `${phase} failed: ${r.error || r.stopReason || "unknown error"}`;
}

/** A positive number of seconds off the frozen vars' `timeouts` (the YAML ctx's), else undefined. */
function timeoutVar(ctx: WorkflowContext<unknown>, key: "agentSeconds" | "untilBashSeconds"): number | undefined {
  const t = ctx.vars.timeouts;
  const v = t && typeof t === "object" && !Array.isArray(t) ? (t as Record<string, Json>)[key] : undefined;
  return typeof v === "number" && v > 0 ? v : undefined;
}

/**
 * The evidence pipeline, `facts` through `site-finalize` (`reconcile` runs
 * after the skipped `review`). Returns the phases that failed; none of them
 * stops the pipeline (each YAML phase is `trigger_rule: all_done`).
 */
async function evidencePipeline(ctx: WorkflowContext<PrReviewOptions>, opts: PrReviewOptions): Promise<string[]> {
  const failures: string[] = [];
  const a = opts.analysis;
  // `prepare` / `probe-plan` / `falsify` need `falsifyAttached`, which no
  // dispatch projects: they stay detached.
  await phaseNote(ctx, "prepare", "skipped");

  const facts = await ctx.bash("facts", analysisScript("facts", ctx.vars), { timeoutSeconds: a.factsTimeoutSeconds || undefined, access: "read" });
  if (!facts.success) failures.push(phaseFailed("facts", facts));
  const seed = await ctx.bash("seed", analysisScript("seed", ctx.vars), { timeoutSeconds: a.seedTimeoutSeconds || undefined, access: "read" });
  if (!seed.success) failures.push(phaseFailed("seed", seed));
  const units = await ctx.bash("units", analysisScript("units", ctx.vars), { timeoutSeconds: a.factsTimeoutSeconds || undefined, access: "read" });
  if (!units.success) failures.push(phaseFailed("units", units));

  // ── survey-units: one recorded step, in the harness, over the reply cache ─
  const deadlineSeconds = a.surveyUnitsTimeoutSeconds || timeoutVar(ctx, "agentSeconds") || 0;
  const surveyArgs: ReviewSurveyArgs = {
    phase: "survey-units",
    model: opts.surveyModel,
    variant: opts.surveyVariant,
    prompt: "prompts/survey-unit.md",
    deadlineSeconds,
    concurrency: Math.max(1, a.surveyUnitConcurrency || 1),
  };
  const survey = await ctx.effect<{ success: boolean; output: string; costUsd: number }>(
    "survey-units",
    REVIEW_SURVEY_EFFECT,
    surveyArgs as unknown as Json,
    // The body has its own deadline; the step's must not cut it short.
    deadlineSeconds > 0 ? { timeoutMs: (deadlineSeconds + SURVEY_GRACE_SECONDS) * 1000 } : {},
  );
  if (!survey.success) failures.push(`survey-units failed: ${survey.output.split("\n")[0] ?? ""}`);

  const ingest = await ctx.bash("units-ingest", analysisScript("units-ingest", ctx.vars), { timeoutSeconds: a.seedTimeoutSeconds || undefined, access: "read" });
  if (!ingest.success) failures.push(phaseFailed("units-ingest", ingest));
  const sitePlan = await ctx.bash("site-plan", analysisScript("site-plan", ctx.vars, opts.sitePairModel), {
    timeoutSeconds: a.seedTimeoutSeconds || undefined,
    access: "read",
  });
  if (!sitePlan.success) failures.push(phaseFailed("site-plan", sitePlan));

  // ── site-review: the fan-out, in one session ─────────────────────────────
  const fanout = await ctx.sandboxSession("site-review", { model: opts.siteModel || undefined, variant: opts.siteVariant || undefined, access: "read" }, (s) =>
    siteReview(ctx, s, opts),
  );
  if (fanout.error) {
    await phaseNote(ctx, "site-review", "failure", {}, undefined, "phase");
    failures.push(fanout.error);
  } else {
    await phaseNote(ctx, "site-review", "success", {}, undefined, "phase");
  }

  // ── merge → select → site-finalize ───────────────────────────────────────
  const merge = await ctx.bash("merge", analysisScript("merge", ctx.vars), { timeoutSeconds: a.reconcileTimeoutSeconds || undefined, access: "read" });
  if (!merge.success) failures.push(phaseFailed("merge", merge));
  if (merge.output.startsWith(SITE_MERGE_EMPTY)) {
    await phaseNote(ctx, "select", "skipped");
  } else {
    const select = await iterate(ctx, {
      name: "select",
      maxIterations: 2,
      freshContext: true,
      onSoftFailure: { retries: 1, then: "complete" },
      agent: () => ({
        prompt: "prompts/review-select.md",
        model: opts.selectModel || undefined,
        variant: opts.selectVariant || undefined,
        access: "read",
        commandPolicy: { ...SELECT_COMMAND_POLICY },
        // `{{phaseOutputs.siteMerge}}`: merge's stdout (`output_var: siteMerge`).
        vars: { phaseOutputs: { siteMerge: merge.output } },
        deferPhaseRecord: true,
      }),
      untilBash: { command: analysisScript("select-gate", ctx.vars), timeoutSeconds: timeoutVar(ctx, "untilBashSeconds"), access: "read" },
    });
    if (select.failed) failures.push(phaseFailed("select", select.last ?? {}));
  }
  const finalize = await ctx.bash("site-finalize", analysisScript("site-finalize", ctx.vars), { timeoutSeconds: a.reconcileTimeoutSeconds || undefined, access: "read" });
  if (!finalize.success) failures.push(phaseFailed("site-finalize", finalize));
  await phaseNote(ctx, "probe-plan", "skipped");
  await phaseNote(ctx, "falsify", "skipped");
  return failures;
}

/** Headroom over the survey's own deadline before the step's timeout fires. */
const SURVEY_GRACE_SECONDS = 60;

/**
 * `site-review`'s branch `command_policy` (`install-scratch: { from:
 * probeScratchInstallPolicy, default: block }`); `block` for a head that is
 * not the base repository's own branch ({@link sameRepoHead}).
 */
export function siteCommandPolicy(ctx: Pick<WorkflowContext<unknown>, "vars">) {
  const scratch = ctx.vars.probeScratchInstallPolicy;
  const configured = scratch === "allow" || scratch === "log" || scratch === "block" ? scratch : "block";
  const mode = sameRepoHead(ctx.vars) ? configured : "block";
  return { install: "block", "install-scratch": mode, test: "block", host: "block", reason: SITE_POLICY_REASON } as const;
}

/** `select`'s YAML `command_policy`. */
export const SELECT_COMMAND_POLICY = { install: "block", test: "block", host: "block", reason: SELECT_POLICY_REASON } as const;

/** Most bytes of the site-review branch manifest read into the harness. */
const SITE_MANIFEST_MAX_BYTES = 256 * 1024;

/** One planned branch: a manifest item, resolved through the YAML `branch:` template. */
interface SiteBranch {
  id: string;
  /** The pair model for a `pair` item, else the phase's. */
  model: string;
  contextFile: string;
}

/** What the manifest step records: the plan, or why the phase failed. */
type SitePlan =
  | { error: string }
  | { branches: SiteBranch[]; truncated: number; concurrency: number; hostReadable: boolean; backend: string };

/**
 * Read and resolve `branches_from` host-side (the YAML `resolveManifest`),
 * and clamp the concurrency to the backend's ceiling (`resolveConcurrency`).
 * A missing or bad manifest is the plan's `error`: the phase fails, no
 * branch starts, the run goes on.
 */
function readSitePlan(hostAgentCwd: string | undefined, backend: string, opts: PrReviewOptions): SitePlan {
  const file = SITE_FANOUT.branches_from!.file;
  const readable = HOST_READABLE_WORKSPACE[backend as keyof typeof HOST_READABLE_WORKSPACE] ?? false;
  if (!readable || !hostAgentCwd) {
    return { error: `site-review: \`branches_from\` needs a host-readable workspace; backend \`${backend}\` is not` };
  }
  let resolved: ReturnType<typeof resolveDynamicBranches>;
  try {
    // The checkout is the agent's: no link followed anywhere on the path, no
    // FIFO or device opened, and a byte cap (a missing file is the error).
    const raw = readAgentText(hostAgentCwd, file, { maxBytes: SITE_MANIFEST_MAX_BYTES });
    if (raw === undefined) throw new Error("no such file");
    resolved = resolveDynamicBranches(SITE_FANOUT, parseBranchManifest(raw), { models: { "review-site-pair": opts.sitePairModel } } as never);
  } catch (err: unknown) {
    return { error: `site-review: branches_from \`${file}\`: ${err instanceof Error ? err.message : String(err)}` };
  }
  const count = resolved.branches.length;
  const wanted = Math.max(1, opts.analysis.siteConcurrency || count);
  const ceiling = BACKEND_MAX_CONCURRENT[backend as keyof typeof BACKEND_MAX_CONCURRENT] ?? 1;
  return {
    branches: resolved.branches.map((b) => ({
      id: b.name,
      model: b.model || opts.siteModel,
      contextFile: b.context_file ?? "",
    })),
    truncated: resolved.truncated,
    concurrency: Math.min(wanted, ceiling, Math.max(1, count)),
    hostReadable: readable,
    backend,
  };
}

/** A branch's outcome, as the YAML fan-out folds it. */
interface SiteOutcome {
  branch: SiteBranch;
  result: AgentResult;
  /** Settled by the pre-gate: no turn ran, no gate runs after the join. */
  settled: boolean;
  gate?: { met: boolean; timedOut: boolean; output: string };
  /** Gates run so far (names the next one: `_check`, `_check_2`). */
  checks: number;
}

/**
 * The `site-review` fan-out, inside its session: the manifest, the plan on
 * the row, the lanes, the gates after the join, one regate round. Returns
 * the phase's failure, if it failed (no manifest, or every branch failed).
 */
async function siteReview(ctx: WorkflowContext<PrReviewOptions>, s: DurableSandboxSession, opts: PrReviewOptions): Promise<{ error?: string }> {
  const plan = await s.step("site-review:manifest", (env) =>
    readSitePlan(env.hostAgentCwd, ctx.host?.sandbox ?? "gondolin", opts) as unknown as Json,
  ) as unknown as SitePlan;
  if ("error" in plan) {
    ctx.log.error("fan-out failed before any branch ran", { phase: "site-review", error: plan.error });
    return { error: plan.error };
  }
  if (plan.truncated > 0) ctx.log.warn("dynamic fan-out manifest exceeds max; extra items dropped", { phase: "site-review", truncated: plan.truncated });
  const planArgs: FanoutPlanArgs = {
    phase: "site-review",
    planned: plan.branches.map((b) => ({ name: b.id, model: b.model || null })),
    truncated: plan.truncated,
  };
  await ctx.effect("site-review:plan", REVIEW_FANOUT_PLAN_EFFECT, planArgs as unknown as Json);

  const gateTimeout = timeoutVar(ctx, "untilBashSeconds");
  const turn = (b: SiteBranch, gateFeedback?: string): AgentStepOptions => ({
    prompt: "prompts/review-site.md",
    model: b.model || undefined,
    variant: opts.siteVariant || undefined,
    access: "read",
    commandPolicy: siteCommandPolicy(ctx),
    deferPhaseRecord: true,
    // The context file LAST (the shared prompt prefix stays cacheable), then
    // the gate's feedback on a regate.
    appendPrompt: (env) => {
      const context = b.contextFile
        ? branchContextAppendix(plan.hostReadable ? env.hostAgentCwd : undefined, b.contextFile, { phase: "site-review", branch: b.id })
        : "";
      return [context.trimEnd(), gateFeedback ?? ""].filter(Boolean).join("\n\n");
    },
  });
  const gate = async (o: SiteOutcome): Promise<void> => {
    o.checks += 1;
    const r = await s.bash(o.checks === 1 ? `site-review_branch_${o.branch.id}_check` : `site-review_branch_${o.branch.id}_check_${o.checks}`, siteGateScript(o.branch.id), {
      condition: true,
      timeoutSeconds: gateTimeout,
    });
    o.gate = { met: r.success, timedOut: r.stopReason === "error_timeout", output: r.output };
  };

  // `skip_satisfied_branches`: each gate BEFORE the pool, sequentially.
  const outcomes: SiteOutcome[] = plan.branches.map((branch) => ({ branch, result: { success: false, output: "" }, settled: false, checks: 0 }));
  if (opts.skipSatisfiedBranches) {
    for (const o of outcomes) {
      await gate(o);
      if (o.gate?.met) {
        o.settled = true;
        o.result = { success: true, output: "" };
      }
    }
  }

  // The lanes: each branch's turn, its one soft retry (`on_branch_soft_failure:
  // { retries: 1 }`) and its one provider-error retry.
  await ctx.parallel(outcomes, { max: plan.concurrency }, async (o) => {
    if (o.settled) return null;
    const id = o.branch.id;
    let result: AgentResult = await s.agent(`site-review_branch_${id}`, turn(o.branch));
    // The YAML attempt loop: a provider error is retried once whatever the
    // soft policy says, and counts as the attempt a soft retry would use.
    let providerRetried = false;
    for (let attempt = 1; ; attempt++) {
      if (!providerRetried && isProviderError(result)) providerRetried = true;
      else if (attempt > 1 || result.success || !isSoftOutcome(result)) break;
      result = await s.agent(attempt === 1 ? `site-review_branch_${id}_retry` : `site-review_branch_${id}_retry_${attempt}`, turn(o.branch));
    }
    o.result = result;
    return null;
  });

  // The gates, AFTER the join and sequentially (the YAML `runGates`).
  for (const o of outcomes) if (!o.settled) await gate(o);

  // `on_branch_gate_failure: { retries: 1 }`: a gate that RAN and said no
  // buys its branch one directed re-run, then the gate again.
  const failing = outcomes.filter(
    (o) => !o.settled && o.gate && !o.gate.met && !o.gate.timedOut && (o.result.success || isSoftOutcome(o.result)),
  );
  if (failing.length > 0) {
    await ctx.parallel(failing, { max: plan.concurrency }, async (o) => {
      const rerun = await s.agent(`site-review_branch_${o.branch.id}_regate`, turn(o.branch, gateRetrySection(siteGateCheckText(o.branch.id), o.gate?.output ?? "")));
      if (rerun.success) o.result = rerun;
      return null;
    });
    for (const o of failing) await gate(o);
  }

  // The fold (`report`): a soft branch completes (`then: complete`); the
  // node fails only when every branch failed.
  const failed = outcomes.filter((o) => !(o.result.success || isSoftOutcome(o.result)));
  if (outcomes.length > 0 && failed.length === outcomes.length) {
    return {
      error: `every fan-out branch failed: ${failed.map((o) => o.result.error || `site-review_branch_${o.branch.id}`).join("; ")}`,
    };
  }
  ctx.log.info("site-review fan-out done", {
    branches: `${outcomes.length - failed.length}/${outcomes.length}`,
    failed: failed.map((o) => o.branch.id),
  });
  return {};
}

export const definition = defineWorkflow({
  name: "pr-review",
  version: "1",
  description: "Review a single pull request: read the diff, check for issues, and post one\nformal review. Never modifies code.\n",
  options,
  policy: { gitAccess: "review-write", workspace: "per-target-reuse", prScoped: true, prepopulatePrHeadRef: true },
  // What the classifier and router read for this workflow (`catalog.ts`); the
  // `7db4fdb1` block: "approve this PR" is a REVIEW.
  classification: {
    intent: "review",
    description:
      'REVIEW — The user wants a code review. Either repo-wide ("review cliftonc/repo", "check PRs", "can you review PRs on <repo>?") OR, when the comment is a reply on a PR (ISSUE TITLE present), a request to review THIS PR: "review this", "can you review this?", "please review", "take a look at this PR", "give this a review". Asking the bot to APPROVE or sign off THIS PR is also REVIEW — "can you approve this?", "approve this PR", "please approve", "can you sign this off?", "give it a green tick" — because a review is the only way the bot approves a PR (it approves when the review finds nothing to raise). The deliverable is a formal PR review (inline comments on the diff). Prefer REVIEW over CHAT whenever there\'s a clear "review"/"take a look"/"approve this PR" request on a PR.\n',
    examples: [
      '"please review https://github.com/foo/bar/pull/42" → INTENT: REVIEW, REPO: foo/bar, ISSUE: 42, REASON: NONE',
      '"can you review this?" with ISSUE TITLE "Add HTML sanitizer for messages" → INTENT: REVIEW, REPO: NONE, ISSUE: NONE, REASON: NONE',
      '"take a look at this PR when you get a chance" with ISSUE TITLE "Port fastify adapter" → INTENT: REVIEW, REPO: NONE, ISSUE: NONE, REASON: NONE',
      '"can you approve this?" replying on an existing PR with ISSUE TITLE "fix(backend): stop formSync reverting saves" → INTENT: REVIEW, REPO: NONE, ISSUE: NONE, REASON: NONE',
    ],
  },
  chat: {
    trigger: "review PRs on owner/repo",
    summary: "Review the open PRs on a repo",
    deflect: ["review PRs on <repo>", "check open PRs"],
  },
  on: [
    // Every PR-attention event deserves a review of the current head; the
    // review.trigger mode is enforced at the dispatch gate, not here.
    { event: ["pr.opened", "pr.synchronize", "pr.reopened"] },
    { event: "pr.checks_settled" },
    { event: "pr.labeled", guard: reviewRequestLabel },
    { event: "pr.review_requested", guard: requestedFromBot },
    { intent: "review", in: ["pr"] },
    { intent: "review", in: ["slack"], guard: slackRepoTarget({ missing: "Which repo should I review PRs for? e.g. `review cliftonc/repo`" }) },
  ],
  assets: {
    prompts: [
      "prompts/review-select.md",
      "prompts/review-site.md",
      "prompts/review-triage.md",
      "prompts/review.md",
      "prompts/survey-unit.md",
    ],
    skills: ["code-review", "pr-review"],
  },
  run: (ctx) => run(ctx),
});
