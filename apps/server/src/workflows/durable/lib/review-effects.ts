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
 * Core wires them (`services.ts`) onto the YAML engine's own
 * `post-review` code (`handlers/post-review.ts`, `reviewPoster`), so both
 * engines post the same review.
 */
import type { PostReviewPolicy, ReviewPlan, ReviewPostPlan, ReviewPublishResult } from "../../handlers/post-review.js";

export const REVIEW_PLAN_EFFECT = "pr-review:plan";
export const REVIEW_PUBLISH_EFFECT = "pr-review:publish";
export const REVIEW_LEDGER_EFFECT = "pr-review:ledger";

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

export type { PostReviewPolicy, ReviewPlan, ReviewPostPlan, ReviewPublishResult };
