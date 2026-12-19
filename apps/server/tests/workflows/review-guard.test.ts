/**
 * The review guard (`handlers/review-guard.ts`): post-review is the only thing
 * that posts a formal review. A review of the bot's that was not on the PR when
 * the run started was not posted by the harness, and is dismissed.
 */
import { describe, expect, it } from "vitest";
import {
  dismissUnpostedReviews,
  reviewGuardBaseline,
  ROGUE_REVIEW_DISMISS_MESSAGE,
  type ReviewGuardTarget,
} from "#src/workflows/handlers/review-guard.js";

const target: ReviewGuardTarget = { owner: "acme", repo: "widget", prNumber: 3, botLogin: "last-light[bot]" };

type BotReview = { id: number; state: string; submittedAt: string | null; commitId: string | null };

function github(reviews: BotReview[], opts: { listFails?: boolean; dismissFails?: boolean } = {}) {
  const dismissed: Array<{ id: number; message: string }> = [];
  return {
    dismissed,
    client: {
      listBotReviews: async () => {
        if (opts.listFails) throw new Error("502");
        return reviews;
      },
      dismissPullRequestReview: async (_o: string, _r: string, _n: number, id: number, message: string) => {
        if (opts.dismissFails) throw new Error("403");
        dismissed.push({ id, message });
      },
    },
  };
}

const review = (id: number, state: string, submittedAt = "2026-12-19T10:00:00Z"): BotReview => ({ id, state, submittedAt, commitId: "abc" });

describe("review guard", () => {
  it("dismisses a bot APPROVE submitted after the baseline, and reports it", async () => {
    const g = github([review(1, "COMMENTED"), review(2, "APPROVED")]);
    const baseline = { ids: [1], since: "2026-12-19T09:00:00Z" };
    expect(await dismissUnpostedReviews(g.client, target, baseline, "review")).toEqual({
      rogue: [{ id: 2, state: "APPROVED" }],
      dismissed: [2],
    });
    expect(g.dismissed).toEqual([{ id: 2, message: ROGUE_REVIEW_DISMISS_MESSAGE }]);
  });

  it("leaves the reviews that were there when the run started alone", async () => {
    const g = github([review(1, "APPROVED"), review(2, "CHANGES_REQUESTED")]);
    expect(await dismissUnpostedReviews(g.client, target, { ids: [1, 2], since: "x" }, "review")).toEqual({ rogue: [], dismissed: [] });
    expect(g.dismissed).toEqual([]);
  });

  it("reports a COMMENT review it cannot dismiss, and one whose dismissal GitHub refused", async () => {
    const comment = github([review(5, "COMMENTED")]);
    expect(await dismissUnpostedReviews(comment.client, target, { ids: [], since: "x" }, "review")).toEqual({
      rogue: [{ id: 5, state: "COMMENTED" }],
      dismissed: [],
    });
    const refused = github([review(6, "APPROVED")], { dismissFails: true });
    expect(await dismissUnpostedReviews(refused.client, target, { ids: [], since: "x" }, "review")).toEqual({
      rogue: [{ id: 6, state: "APPROVED" }],
      dismissed: [],
    });
  });

  it("with no baseline ids, bounds by the baseline time", async () => {
    const g = github([review(1, "APPROVED", "2026-12-19T08:00:00Z"), review(2, "APPROVED", "2026-12-19T10:00:00Z")]);
    const r = await dismissUnpostedReviews(g.client, target, { ids: null, since: "2026-12-19T09:00:00.000Z" }, "review");
    expect(r.dismissed).toEqual([2]);
  });

  it("throws when it cannot list the reviews: an unverified run does not go on to post", async () => {
    const g = github([], { listFails: true });
    await expect(dismissUnpostedReviews(g.client, target, { ids: [], since: "x" }, "review")).rejects.toThrow("502");
  });

  it("the baseline records the bot's review ids, or degrades to its time when the read fails", async () => {
    const now = new Date("2026-12-19T09:00:00.000Z");
    expect(await reviewGuardBaseline(github([review(1, "APPROVED")]).client, target, now)).toEqual({ ids: [1], since: now.toISOString() });
    expect(await reviewGuardBaseline(github([], { listFails: true }).client, target, now)).toEqual({ ids: null, since: now.toISOString() });
  });
});
