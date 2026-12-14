/**
 * `publishReviewPost` (#435 slice 13a): the post half of `post-review`, run by
 * the YAML handler in-line and by a durable run as its own recorded step. It
 * must be idempotent — a retry after a crash that landed the POST, or an
 * inline POST that errored after GitHub accepted it, must not post twice.
 */
import { describe, expect, it } from "vitest";
import { publishReviewPost, type ReviewPostPlan } from "#src/workflows/handlers/post-review.js";
import type { GitHubClient } from "#src/engine/github/github.js";

const PLAN: ReviewPostPlan = {
  action: "post",
  owner: "acme",
  repo: "widget",
  prNumber: 3,
  headSha: "abc1234def",
  atDispatch: null,
  explicitRequest: false,
  review: { body: "Two points.", event: "COMMENT", comments: [{ path: "a.ts", line: 3, side: "RIGHT", body: "x" }] },
  bodyOnly: { body: "Two points (inline lost).", event: "COMMENT" },
  summary: "inline",
  bodyOnlySummary: "body-only",
  ledger: null,
  hostRepoDir: "/ws/widget",
};

/** A GitHub that remembers what it accepted; `reject` / `landThenError` script the inline POST. */
function github(opts: { reject?: number; landThenError?: boolean; standing?: boolean } = {}) {
  const posted: Array<{ body: string; commitId?: string }> = [];
  let posts = 0;
  const client = {
    getBotReviewHistory: async () => ({
      atHead: posted.length || opts.standing ? { state: "COMMENTED", submittedAt: "2026-12-14T10:00:00Z", id: 9 } : null,
    }),
    createPullRequestReview: async (_o: string, _r: string, _n: number, review: { body: string; commitId?: string }) => {
      posts++;
      if (opts.landThenError && posts === 1) {
        posted.push({ body: review.body, commitId: review.commitId });
        throw new Error("socket hang up");
      }
      if (opts.reject && posts <= opts.reject) throw new Error(`422 #${posts}`);
      posted.push({ body: review.body, commitId: review.commitId });
    },
  } as unknown as GitHubClient;
  return { client, posted };
}

describe("publishReviewPost", () => {
  it("posts the inline review on the head", async () => {
    const g = github();
    expect(await publishReviewPost(PLAN, g.client)).toEqual({ success: true, summary: "inline", posted: "inline" });
    expect(g.posted).toEqual([{ body: "Two points.", commitId: "abc1234def" }]);
  });

  it("a retry after the POST landed posts nothing", async () => {
    const g = github();
    await publishReviewPost(PLAN, g.client);
    const again = await publishReviewPost(PLAN, g.client);
    expect(again).toMatchObject({ success: true, posted: "already" });
    expect(again.success && again.summary).toMatch(/^already-posted: .* — abc1234$/);
    expect(g.posted).toHaveLength(1);
  });

  it("an inline POST that errored but landed is not followed by a body-only copy", async () => {
    const g = github({ landThenError: true });
    expect(await publishReviewPost(PLAN, g.client)).toEqual({ success: true, summary: "inline", posted: "inline" });
    expect(g.posted).toHaveLength(1);
  });

  it("a rejected inline review falls back to body-only; both rejected fails", async () => {
    const one = github({ reject: 1 });
    expect(await publishReviewPost(PLAN, one.client)).toEqual({ success: true, summary: "body-only", posted: "body-only" });
    expect(one.posted).toEqual([{ body: "Two points (inline lost).", commitId: "abc1234def" }]);
    const both = github({ reject: 2 });
    expect(await publishReviewPost(PLAN, both.client)).toEqual({
      success: false,
      error: "post-review: GitHub rejected the review (inline: 422 #1; body-only: 422 #2)",
    });
  });

  it("a review that stood at dispatch is not this run's: an explicit request posts over it", async () => {
    const standing = { state: "COMMENTED", submittedAt: "2026-12-14T10:00:00Z", id: 9 } as ReviewPostPlan["atDispatch"];
    const g = github({ standing: true });
    expect(await publishReviewPost({ ...PLAN, atDispatch: standing, explicitRequest: true }, g.client)).toMatchObject({ posted: "inline" });
    expect(g.posted).toHaveLength(1);
  });
});
