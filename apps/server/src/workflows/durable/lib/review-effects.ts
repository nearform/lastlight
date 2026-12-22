/**
 * pr-review's post-review as three app effects (#435 Phase 2, slice 13a;
 * design rule 4: a side effect that leaves the process is its own idempotent
 * step, apart from the step that decides it).
 *
 * - {@link REVIEW_PLAN_EFFECT}: read the findings, decide, anchor, rank and
 *   summarise; return the {@link ReviewPlan}. No GitHub writes.
 * - {@link REVIEW_PUBLISH_EFFECT}: post the planned review. Idempotent:
 *   before each POST it asks GitHub whether this run's review is already on
 *   the head (keyed on the head SHA and the dispatch snapshot's review
 *   there, `publishReviewPost`), so a retry after a crash that landed the
 *   POST but not its step record posts nothing.
 * - {@link REVIEW_LEDGER_EFFECT}: record the PR's review ledger on the run's
 *   scratch, once the review has posted (a no-op with `review.analysis` off).
 *
 * With `review.analysis` on (slice 13b) two more:
 *
 * - {@link REVIEW_SURVEY_EFFECT}: the `survey-units` phase, whole: the YAML
 *   handler's own body (`surveyUnitsBody`), one bounded model call per unit
 *   from the harness, over the same `cache/unit-survey/` reply cache and
 *   keys, with its `executions` row, cost and transcript through the durable
 *   projection. It succeeds on every path; the step's abort signal is the
 *   run's cancel.
 * - {@link REVIEW_FANOUT_PLAN_EFFECT}: `scratch.fanout[<phase>]`, the
 *   resolved `site-review` plan (the dashboard's pending chips), written
 *   before any branch runs.
 *
 * Core wires them (`services.ts`) onto the `post-review` code in
 * `handlers/post-review.ts` (`reviewPoster`).
 */
import type { PostReviewPolicy, ReviewPlan, ReviewPostPlan, ReviewPublishResult } from "../../handlers/post-review.js";
import type { ReviewGuardBaseline, ReviewGuardResult } from "../../handlers/review-guard.js";

export const REVIEW_PLAN_EFFECT = "pr-review:plan";
export const REVIEW_PUBLISH_EFFECT = "pr-review:publish";
export const REVIEW_LEDGER_EFFECT = "pr-review:ledger";
export const REVIEW_SURVEY_EFFECT = "pr-review:survey-units";
export const REVIEW_FANOUT_PLAN_EFFECT = "pr-review:fanout-plan";
/** The bot's reviews on the PR when the run starts ({@link ReviewGuardBaseline}). */
export const REVIEW_GUARD_BASELINE_EFFECT = "pr-review:guard-baseline";
/**
 * Dismiss any review the bot submitted since the baseline that the harness did
 * not post, before `post-review` plans (or after a failed review phase).
 * Returns a {@link ReviewGuardResult}; throws when the reviews cannot be read.
 */
export const REVIEW_GUARD_EFFECT = "pr-review:guard";

/** {@link REVIEW_GUARD_EFFECT}'s args. */
export interface ReviewGuardArgs {
  baseline: ReviewGuardBaseline;
  /** The phase the check follows, for the log. */
  after: string;
}

/** {@link REVIEW_SURVEY_EFFECT}'s args, resolved by the port from its frozen options. */
export interface ReviewSurveyArgs {
  /** The phase name: the executions row (`<workflow>:<phase>`), the transcript label. */
  phase: string;
  /** `{{models.review-survey}}`, else `models["survey-units"]`, else `models.default`. Empty degrades. */
  model: string;
  variant: string;
  /** The system prompt's path (`prompts/survey-unit.md`). */
  prompt: string;
  /** The whole-phase deadline: `surveyUnitsTimeoutSeconds`, else `timeouts.agentSeconds`. */
  deadlineSeconds: number;
  /** `surveyUnitConcurrency`. */
  concurrency: number;
}

/** {@link REVIEW_FANOUT_PLAN_EFFECT}'s args: the YAML `scratch.fanout[<phase>]` slot. */
export interface FanoutPlanArgs {
  phase: string;
  planned: Array<{ name: string; model: string | null }>;
  truncated: number;
}

/** {@link REVIEW_PLAN_EFFECT}'s args: the run's frozen review policy. */
export interface ReviewPlanArgs {
  policy: PostReviewPolicy;
  /** `models["review-summary"] || models.default` (the posted summary, under the attention boundary). */
  summaryModel: string;
}

/** {@link REVIEW_LEDGER_EFFECT}'s args. */
export interface ReviewLedgerArgs {
  ledger: Extract<ReviewPlan, { action: "post" }>["ledger"];
  hostRepoDir: string | null;
}

export type { PostReviewPolicy, ReviewGuardBaseline, ReviewGuardResult, ReviewPlan, ReviewPostPlan, ReviewPublishResult };
