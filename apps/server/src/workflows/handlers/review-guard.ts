/**
 * The review guard: `post-review` is the only thing that posts a formal review
 * on a pull request.
 *
 * pr-review's agent and bash steps run with `read` GitHub access and no
 * profile registers a review-submitting tool, so an agent has no way to post
 * one. This is the second line, for a token or a path nobody foresaw: the run
 * records the bot's reviews when it starts ({@link reviewGuardBaseline}), and
 * before `post-review` plans (or when the review phase failed) it lists them
 * again ({@link dismissUnpostedReviews}). A review of the bot's that is not in
 * the baseline may still be the harness's own: another run on the same PR
 * (an older pr-review still posting, another workflow) records every review
 * it posts in the state DB (`review-record.ts`). One in that record is left
 * alone. One that is not is logged as an error and, when GitHub allows
 * (APPROVED / CHANGES_REQUESTED), dismissed; the run then fails without
 * posting: whatever submitted that review also had the workspace that holds
 * the findings.
 *
 * The record is written after GitHub returns, so a review another run has just
 * posted can be listed before its id is recorded. That run wrote an intent
 * (PR, head SHA, run id) BEFORE posting, and the guard lists the reviews
 * before it reads the record, so such a review is always covered by an open
 * intent of a live run on its commit. The guard does not accept it on that
 * ground: it throws {@link ReviewGuardPendingError}, and the step's retry
 * reads again once the id is there. Only as many unrecorded reviews as there
 * are open intents on a commit can be pending; more than that and every one
 * on the commit is treated as not posted by the harness.
 */
import type { GitHubClient } from "../../engine/github/github.js";
import { logger } from "../../logging/logger.js";
import type { ReviewRecordView } from "./review-record.js";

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
 * Reviews another live run is posting right now (an open intent covers each,
 * its id not yet recorded). Thrown so the guard's step retries and reads the
 * record again; nothing is dismissed and nothing is posted meanwhile.
 */
export class ReviewGuardPendingError extends Error {
  constructor(readonly pending: number[]) {
    super(`review guard: ${pending.length} review(s) on this pull request are being recorded by another run; reading again`);
    this.name = "ReviewGuardPendingError";
  }
}

/**
 * Find the bot's reviews that are not in `baseline` and that the harness did
 * not record posting (`readRecord`), dismiss each that GitHub lets us, and
 * report them. Throws when the reviews or the record cannot be read (an
 * unverified run must not go on to post), and {@link ReviewGuardPendingError}
 * while another run's review is still being recorded; the step's retry policy
 * applies to both. Without `readRecord` (no state DB) every review since the
 * baseline counts as not posted by the harness.
 */
export async function dismissUnpostedReviews(
  github: Pick<GitHubClient, "listBotReviews" | "dismissPullRequestReview">,
  target: ReviewGuardTarget,
  baseline: ReviewGuardBaseline,
  phase: string,
  readRecord?: () => Promise<ReviewRecordView>,
): Promise<ReviewGuardResult> {
  // List FIRST, read the record SECOND: a run writes its intent before it
  // posts, so every review listed here is covered by a row read below.
  const reviews = await github.listBotReviews(target.owner, target.repo, target.prNumber, target.botLogin);
  const known = baseline.ids ? new Set(baseline.ids) : null;
  const since = reviews.filter((r) =>
    known ? !known.has(r.id) : r.submittedAt === null || r.submittedAt >= baseline.since,
  );
  const record = since.length && readRecord ? await readRecord() : null;
  const unrecorded = record ? since.filter((r) => !record.postedIds.has(r.id)) : since;
  const pending = record ? coveredByIntents(unrecorded, record.openIntents) : new Set<number>();
  const rogue = unrecorded.filter((r) => !pending.has(r.id));
  for (const r of since) {
    if (record?.postedIds.has(r.id)) {
      log.info("A review submitted since the run started was posted by another run of the harness", {
        repo: `${target.owner}/${target.repo}`,
        prNumber: target.prNumber,
        reviewId: r.id,
        phase,
      });
    }
  }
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
  if (rogue.length === 0 && pending.size > 0) {
    log.warn("Reviews another run is posting have no recorded id yet; the guard reads again", {
      repo: `${target.owner}/${target.repo}`,
      prNumber: target.prNumber,
      reviewIds: [...pending],
      phase,
    });
    throw new ReviewGuardPendingError([...pending]);
  }
  return { rogue: rogue.map((r) => ({ id: r.id, state: r.state })), dismissed };
}

/**
 * The unrecorded reviews an open intent can account for: per commit, only when
 * there are no more of them than open intents on that commit. One extra and
 * none on the commit is accounted for — which of them is the other run's is
 * then unknowable, and the guard fails closed.
 */
function coveredByIntents(
  unrecorded: Array<{ id: number; commitId: string | null }>,
  intents: ReviewRecordView["openIntents"],
): Set<number> {
  const intentsPerCommit = new Map<string, number>();
  for (const i of intents) intentsPerCommit.set(i.headSha, (intentsPerCommit.get(i.headSha) ?? 0) + 1);
  const reviewsPerCommit = new Map<string, number[]>();
  for (const r of unrecorded) {
    if (!r.commitId) continue;
    reviewsPerCommit.set(r.commitId, [...(reviewsPerCommit.get(r.commitId) ?? []), r.id]);
  }
  const covered = new Set<number>();
  for (const [commit, ids] of reviewsPerCommit) {
    if (ids.length <= (intentsPerCommit.get(commit) ?? 0)) for (const id of ids) covered.add(id);
  }
  return covered;
}
