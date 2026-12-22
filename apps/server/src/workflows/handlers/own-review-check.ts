/**
 * The harness-wide review guard: every formal review the bot's account
 * submits is checked against the harness's record of the reviews it posts
 * (`review-record.ts`), whichever workflow, token or moment it came from.
 *
 * Only `post-review` posts a formal review. Every other agent turn that reads
 * untrusted text runs with a `read` token, but build, the fix family,
 * dependabot-pr-merge and security-feedback must hold `pull_requests:write`,
 * and a copied token stays usable until it is revoked. So GitHub's own
 * `pull_request_review.submitted` webhook for a review by the bot is the
 * check point (the connector hands it here, `onOwnReview`): unlike a sweep
 * after a phase, it sees a review on ANY pull request in the repo, at any
 * time, from any phase.
 *
 * A review whose id the record holds is the harness's. One on a commit that
 * another live run's open intent covers, and whose body ends with that
 * intent's nonce (`review-intent-marker.ts`), may be that run's with its id not
 * yet recorded: the check reads again after a pause, a bounded number of
 * times. When the reads run out it is judged like any other. Anything else is
 * logged as an error and, when GitHub allows it (APPROVED, CHANGES_REQUESTED),
 * dismissed. A posting run records its id within moments of the POST, so a
 * review still unrecorded after the reads is not left standing: at worst the
 * harness's own review, from a run stalled between the POST and its record,
 * is dismissed (it then carries no approval), never a foreign one kept.
 */
import type { GitHubClient } from "../../engine/github/github.js";
import { logger } from "../../logging/logger.js";
import { readReviewRecord, type ReviewRecordStore } from "./review-record.js";
import { ROGUE_REVIEW_DISMISS_MESSAGE } from "./review-guard.js";
import { reviewIntentNonce } from "../../engine/github/review-intent-marker.js";

const log = logger("review-guard");

export interface OwnReview {
  owner: string;
  repo: string;
  prNumber: number;
  reviewId: number;
  /** GitHub's state, any case (`approved`, `CHANGES_REQUESTED`, …). */
  state: string;
  /** The commit the review is on. */
  commitId: string | null;
  /** The review body, as the webhook delivered it. */
  body?: string;
}

export type OwnReviewVerdict = "recorded" | "dismissed" | "not-dismissable" | "dismiss-failed";

const DISMISSABLE = new Set(["APPROVED", "CHANGES_REQUESTED"]);

export interface OwnReviewDeps {
  github: Pick<GitHubClient, "dismissPullRequestReview">;
  store: ReviewRecordStore;
  /** Pause between reads while another run's intent covers the commit. */
  wait?: (ms: number) => Promise<void>;
  /** Reads of a covered review before it is judged unrecorded (default 12, 5 s apart). */
  attempts?: number;
  waitMs?: number;
  /** Tries at a failed dismissal before it is reported (default 5, the pause doubling from {@link dismissWaitMs}). */
  dismissAttempts?: number;
  /** First pause before a dismissal is tried again (default 30 s). */
  dismissWaitMs?: number;
}

export async function checkOwnReview(deps: OwnReviewDeps, review: OwnReview): Promise<OwnReviewVerdict> {
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = deps.attempts ?? 12;
  const nonce = reviewIntentNonce(review.body);
  const pr = { owner: review.owner, repo: review.repo, prNumber: review.prNumber };
  const where = { repo: `${review.owner}/${review.repo}`, prNumber: review.prNumber, reviewId: review.reviewId };
  for (let i = 0; i < attempts; i++) {
    // No run of our own: every open intent of a live run counts. A record
    // that cannot be read is read again; once the reads run out the review
    // is judged as not posted (fail closed: an unverified review never stands).
    let record: Awaited<ReturnType<typeof readReviewRecord>>;
    try {
      record = await readReviewRecord(deps.store, pr, "");
    } catch (err) {
      if (i === attempts - 1) {
        log.error("The review record could not be read; judging the review as not posted by the harness", { ...where, err });
        break;
      }
      log.warn("The review record could not be read; reading again", { ...where, err });
      await wait(deps.waitMs ?? 5000);
      continue;
    }
    if (record.postedIds.has(review.reviewId)) return "recorded";
    const covered =
      !!review.commitId &&
      nonce !== null &&
      record.openIntents.some((intent) => intent.headSha === review.commitId && intent.nonce === nonce);
    if (!covered) break;
    if (i === attempts - 1) {
      log.warn("A review by the bot is still unrecorded after every read; judging it as not posted by the harness", where);
      break;
    }
    await wait(deps.waitMs ?? 5000);
  }
  const state = review.state.toUpperCase();
  log.error("A formal review was submitted by the bot that the harness did not post", { ...where, state });
  if (!DISMISSABLE.has(state)) return "not-dismissable";
  // A failed dismissal (a 5xx, or a quota the client already waited out and
  // retried once) is tried again with a doubling pause, so a transient refusal
  // does not leave the review standing.
  const tries = Math.max(1, deps.dismissAttempts ?? 5);
  let pause = deps.dismissWaitMs ?? 30_000;
  for (let i = 0; ; i++) {
    try {
      await deps.github.dismissPullRequestReview(review.owner, review.repo, review.prNumber, review.reviewId, ROGUE_REVIEW_DISMISS_MESSAGE);
      return "dismissed";
    } catch (err) {
      if (i === tries - 1) {
        log.error("Could not dismiss a review the harness did not post; it is still standing", { ...where, attempts: tries, err });
        return "dismiss-failed";
      }
      log.warn("Could not dismiss a review the harness did not post; trying again", { ...where, attempt: i + 1, err });
      await wait(pause);
      pause *= 2;
    }
  }
}
