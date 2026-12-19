/**
 * The review guard: `post-review` is the only thing that posts a formal review
 * on a pull request.
 *
 * pr-review's agent and bash steps run with `read` GitHub access and no
 * profile registers a review-submitting tool, so an agent has no way to post
 * one. This is the second line, for a token or a path nobody foresaw: the run
 * records the bot's reviews when it starts ({@link reviewGuardBaseline}), and
 * before `post-review` plans (or when the review phase failed) it lists them
 * again ({@link dismissUnpostedReviews}). Any review of the bot's that is not
 * in the baseline was not posted by the harness — `post-review` has not posted
 * yet, and one PR-scoped run holds a PR at a time — so it is logged as an
 * error and, when GitHub allows (APPROVED / CHANGES_REQUESTED), dismissed. The
 * run then fails without posting: whatever submitted that review also had the
 * workspace that holds the findings.
 */
import type { GitHubClient } from "../../engine/github/github.js";
import { logger } from "../../logging/logger.js";

const log = logger("review-guard");

/** The bot's reviews on the PR when the run started. */
export interface ReviewGuardBaseline {
  /** Their ids; null when the read failed — {@link since} bounds the check instead. */
  ids: number[] | null;
  /** When the baseline was taken (ISO). */
  since: string;
}

export interface ReviewGuardResult {
  /** Reviews of the bot's the harness did not post. */
  rogue: Array<{ id: number; state: string }>;
  /** The ids of those dismissed. */
  dismissed: number[];
}

export interface ReviewGuardTarget {
  owner: string;
  repo: string;
  prNumber: number;
  botLogin: string;
}

/** Dismissal is only possible for these states. */
const DISMISSABLE = new Set(["APPROVED", "CHANGES_REQUESTED"]);

export const ROGUE_REVIEW_DISMISS_MESSAGE =
  "Dismissed by Last Light: this review was not posted by the review harness.";

/** Record the bot's reviews on the PR. A failed read degrades to a timestamp bound. */
export async function reviewGuardBaseline(
  github: Pick<GitHubClient, "listBotReviews">,
  target: ReviewGuardTarget,
  now: Date = new Date(),
): Promise<ReviewGuardBaseline> {
  const since = now.toISOString();
  try {
    const reviews = await github.listBotReviews(target.owner, target.repo, target.prNumber, target.botLogin);
    return { ids: reviews.map((r) => r.id), since };
  } catch (err) {
    log.warn("Could not read the bot's reviews at run start — bounding the review guard by time", {
      repo: `${target.owner}/${target.repo}`,
      prNumber: target.prNumber,
      err,
    });
    return { ids: null, since };
  }
}

/**
 * Find the bot's reviews that are not in `baseline`, dismiss each that GitHub
 * lets us, and report them. Throws when the reviews cannot be listed: an
 * unverified run must not go on to post (the step's retry policy applies).
 */
export async function dismissUnpostedReviews(
  github: Pick<GitHubClient, "listBotReviews" | "dismissPullRequestReview">,
  target: ReviewGuardTarget,
  baseline: ReviewGuardBaseline,
  phase: string,
): Promise<ReviewGuardResult> {
  const reviews = await github.listBotReviews(target.owner, target.repo, target.prNumber, target.botLogin);
  const known = baseline.ids ? new Set(baseline.ids) : null;
  const rogue = reviews.filter((r) =>
    known ? !known.has(r.id) : r.submittedAt === null || r.submittedAt >= baseline.since,
  );
  const dismissed: number[] = [];
  for (const r of rogue) {
    log.error("A formal review was submitted on the pull request that the harness did not post", {
      repo: `${target.owner}/${target.repo}`,
      prNumber: target.prNumber,
      reviewId: r.id,
      state: r.state,
      phase,
    });
    if (!DISMISSABLE.has(r.state)) continue;
    try {
      await github.dismissPullRequestReview(target.owner, target.repo, target.prNumber, r.id, ROGUE_REVIEW_DISMISS_MESSAGE);
      dismissed.push(r.id);
    } catch (err) {
      log.error("Could not dismiss a review the harness did not post", {
        repo: `${target.owner}/${target.repo}`,
        prNumber: target.prNumber,
        reviewId: r.id,
        err,
      });
    }
  }
  return { rogue: rogue.map((r) => ({ id: r.id, state: r.state })), dismissed };
}
