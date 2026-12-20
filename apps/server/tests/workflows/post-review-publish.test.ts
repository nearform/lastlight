/**
 * `publishReviewPost` (#435 slice 13a): the post half of `post-review`, run by
 * the YAML handler in-line and by a durable run as its own recorded step. It
 * must be idempotent — a retry after a crash that landed the POST, or an
 * inline POST that errored after GitHub accepted it, must not post twice.
 */
import { describe, expect, it } from "vitest";
import { publishReviewPost, type ReviewPostPlan } from "#src/workflows/handlers/post-review.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import type { ReviewRecorder } from "#src/workflows/handlers/review-record.js";
import { reviewIntentNonce, stripReviewIntentMarker, withReviewIntentMarker } from "#src/engine/github/review-intent-marker.js";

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
        posted.push({ body: stripReviewIntentMarker(review.body), commitId: review.commitId });
        throw new Error("socket hang up");
      }
      if (opts.reject && posts <= opts.reject) throw new Error(`422 #${posts}`);
      posted.push({ body: stripReviewIntentMarker(review.body), commitId: review.commitId });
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

/**
 * Only a review this run posted is recorded as the harness's: one whose id
 * GitHub returned to this run's POST, or whose body carries the nonce of one
 * of this run's intents. Any other bot review on the head (another run's agent
 * using its token) is neither recorded nor taken as this run's post.
 */
describe("publishReviewPost — only this run's own review is recorded", () => {
  interface HeadReview { id: number; state: string; body: string; submittedAt: string }
  function recordingGitHub(foreign: HeadReview[] = []) {
    const atHead: HeadReview[] = [...foreign];
    const dismissed: number[] = [];
    let nextId = 100;
    const client = {
      getBotReviewHistory: async () => ({
        atHead: atHead.length ? atHead[atHead.length - 1] : null,
        atHeadAll: [...atHead].reverse(),
        latest: null,
        changesRequestedBy: [],
      }),
      createPullRequestReview: async (_o: string, _r: string, _n: number, review: { body: string; event: string }) => {
        const id = nextId++;
        const state = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }[review.event] ?? review.event;
        atHead.push({ id, state, body: review.body, submittedAt: "2026-12-20T10:00:00Z" });
        return { id };
      },
      dismissPullRequestReview: async (_o: string, _r: string, _n: number, reviewId: number) => {
        dismissed.push(reviewId);
        const r = atHead.find((x) => x.id === reviewId);
        if (r) r.state = "DISMISSED";
      },
    } as unknown as GitHubClient;
    return { client, atHead, dismissed };
  }
  function memoryRecorder() {
    const intents: string[] = [];
    const posted: number[] = [];
    const recorder: ReviewRecorder = {
      intent: async (_head, nonce) => void intents.push(nonce),
      posted: async (id) => void posted.push(id),
      failed: async () => undefined,
      nonces: async () => [...intents],
    };
    return { recorder, intents, posted };
  }
  const ROGUE: HeadReview = { id: 55, state: "APPROVED", body: "LGTM", submittedAt: "2026-12-20T09:59:00Z" };

  it("a bot review on the head this run did not post is not recorded, and this run still posts", async () => {
    const g = recordingGitHub([ROGUE]);
    const r = memoryRecorder();
    expect(await publishReviewPost(PLAN, g.client, r.recorder)).toEqual({ success: true, summary: "inline", posted: "inline" });
    expect(r.posted).toEqual([100]);
    expect(g.atHead.map((x) => x.id)).toEqual([55, 100]);
  });

  it("a rogue review that copies another run's marker is still not this run's", async () => {
    const g = recordingGitHub([{ ...ROGUE, body: withReviewIntentMarker("LGTM", "a".repeat(32)) }]);
    const r = memoryRecorder();
    await publishReviewPost(PLAN, g.client, r.recorder);
    expect(r.posted).toEqual([100]);
  });

  it("the posted body carries this run's intent nonce, and a retry recognises its own review by it", async () => {
    const g = recordingGitHub();
    const r = memoryRecorder();
    await publishReviewPost(PLAN, g.client, r.recorder);
    expect(r.intents).toHaveLength(1);
    expect(reviewIntentNonce(g.atHead[0]!.body)).toBe(r.intents[0]);
    // A foreign review lands on top before the retry: the retry still finds its own.
    g.atHead.push({ ...ROGUE, id: 56 });
    const again = await publishReviewPost(PLAN, g.client, r.recorder);
    expect(again).toMatchObject({ success: true, posted: "already" });
    expect(r.posted).toEqual([100, 100]);
    expect(g.atHead.map((x) => x.id)).toEqual([100, 56]);
  });

  it("a retry does not take a copied nonce on a review of another event as this run's: it fails and dismisses it", async () => {
    const g = recordingGitHub();
    const r = memoryRecorder();
    await publishReviewPost(PLAN, g.client, r.recorder);
    // Another holder of a bot token copies the run's marker onto an APPROVE.
    g.atHead.push({ ...ROGUE, id: 57, body: withReviewIntentMarker("LGTM", r.intents[0]!) });
    await expect(publishReviewPost(PLAN, g.client, r.recorder)).rejects.toThrow(/nonce/);
    expect(g.dismissed).toEqual([57]);
    expect(r.posted).toEqual([100]);
    // Once that copy is dismissed, the next retry finds the run's own review.
    expect(await publishReviewPost(PLAN, g.client, r.recorder)).toMatchObject({ success: true, posted: "already" });
    expect(r.posted).toEqual([100, 100]);
  });

  it("a lone nonce-carrying review whose state is not the planned event is not recorded", async () => {
    const g = recordingGitHub();
    const r = memoryRecorder();
    r.intents.push("b".repeat(32));
    g.atHead.push({ ...ROGUE, id: 58, body: withReviewIntentMarker("LGTM", "b".repeat(32)) });
    await expect(publishReviewPost(PLAN, g.client, r.recorder)).rejects.toThrow(/nonce/);
    expect(g.dismissed).toEqual([58]);
    expect(r.posted).toEqual([]);
  });
});
