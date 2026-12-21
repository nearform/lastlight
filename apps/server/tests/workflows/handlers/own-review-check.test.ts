/**
 * The harness-wide review guard: GitHub's `pull_request_review.submitted`
 * delivery for a review by the bot's own account reaches `onOwnReview`, and a
 * review the harness did not record posting is dismissed, whichever workflow
 * or token submitted it.
 */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitHubWebhookConnector, ownReviewOf } from "#src/connectors/github-webhook.js";
import { resetRuntimeConfigForTests, setRuntimeConfig, type LastLightConfig } from "#src/config/config.js";
import { checkOwnReview, type OwnReview } from "#src/workflows/handlers/own-review-check.js";
import { ROGUE_REVIEW_DISMISS_MESSAGE } from "#src/workflows/handlers/review-guard.js";
import type { ReviewRecordStore } from "#src/workflows/handlers/review-record.js";
import { withReviewIntentMarker } from "#src/engine/github/review-intent-marker.js";

const BOT = "last-light[bot]";
const SECRET = "test-webhook-secret";

function reviewPayload(login: string, state = "approved") {
  return {
    action: "submitted",
    sender: { login, type: login.endsWith("[bot]") ? "Bot" : "User" },
    repository: { full_name: "acme/widgets", owner: { login: "acme" } },
    pull_request: { number: 12, title: "t", user: { login: "outsider" } },
    review: { id: 9001, state, commit_id: "sha-1", user: { login }, body: "" },
  };
}

async function deliver(conn: GitHubWebhookConnector, payload: unknown, id: string) {
  const body = JSON.stringify(payload);
  const res = await conn.honoApp.request("/webhooks/github", {
    method: "POST",
    headers: {
      "x-hub-signature-256": "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex"),
      "x-github-event": "pull_request_review",
      "x-github-delivery": id,
      "content-type": "application/json",
    },
    body,
  });
  return res.json();
}

beforeEach(() => setRuntimeConfig({ managedRepos: ["acme/widgets"] } as unknown as LastLightConfig));
afterEach(() => resetRuntimeConfigForTests());

describe("the webhook hands the bot's own reviews to the guard", () => {
  it("passes the bot's review on, and nobody else's", async () => {
    const seen: OwnReview[] = [];
    const conn = new GitHubWebhookConnector({ port: 0, webhookSecret: SECRET, botLogin: BOT, onOwnReview: (r) => seen.push(r) });
    expect(await deliver(conn, reviewPayload(BOT), "d1")).toEqual({ accepted: true, kind: "own-review-check" });
    await deliver(conn, reviewPayload("alice"), "d2");
    await deliver(conn, reviewPayload("other-app[bot]"), "d3");
    expect(seen).toEqual([{ owner: "acme", repo: "widgets", prNumber: 12, reviewId: 9001, state: "approved", commitId: "sha-1", body: "" }]);
  });

  it("ownReviewOf matches the login case-insensitively and refuses a malformed payload", () => {
    expect(ownReviewOf(reviewPayload("Last-Light[bot]"), BOT)?.reviewId).toBe(9001);
    expect(ownReviewOf({ ...reviewPayload(BOT), review: { id: "x", user: { login: BOT } } }, BOT)).toBeUndefined();
  });
});

/** A review record with these posted ids and open intents (of live runs). */
function store(posted: number[][], intents: Array<{ runId: string; headSha: string; nonce?: string }> = []): ReviewRecordStore {
  let reads = 0;
  return {
    activity: {
      record: async () => undefined as never,
      list: async (q: { action?: string }) => {
        if (q.action === "review.post") {
          const ids = posted[Math.min(reads++, posted.length - 1)] ?? [];
          return { activity: ids.map((id, i) => ({ id: `p${i}`, outcome: "ok", detail: { runId: "r-other", reviewId: id } })) } as never;
        }
        return { activity: intents.map((d, i) => ({ id: `i${i}`, detail: d })) } as never;
      },
    },
    runs: { getRun: async () => ({ status: "running" }) },
  };
}

function github() {
  const dismissed: Array<[number, string]> = [];
  return { dismissed, client: { dismissPullRequestReview: async (_o: string, _r: string, _p: number, id: number, msg: string) => void dismissed.push([id, msg]) } };
}

const NONCE = "b".repeat(32);
const REVIEW: OwnReview = { owner: "acme", repo: "widgets", prNumber: 12, reviewId: 9001, state: "approved", commitId: "sha-1", body: withReviewIntentMarker("Looks good.", NONCE) };

describe("checkOwnReview", () => {
  it("leaves a review the harness recorded posting alone", async () => {
    const gh = github();
    expect(await checkOwnReview({ github: gh.client, store: store([[9001]]) }, REVIEW)).toBe("recorded");
    expect(gh.dismissed).toEqual([]);
  });

  it("dismisses an approval the harness did not post", async () => {
    const gh = github();
    expect(await checkOwnReview({ github: gh.client, store: store([[]]) }, REVIEW)).toBe("dismissed");
    expect(gh.dismissed).toEqual([[9001, ROGUE_REVIEW_DISMISS_MESSAGE]]);
  });

  it("a plain comment review cannot be dismissed, and is only reported", async () => {
    const gh = github();
    expect(await checkOwnReview({ github: gh.client, store: store([[]]) }, { ...REVIEW, state: "commented" })).toBe("not-dismissable");
    expect(gh.dismissed).toEqual([]);
  });

  it("reads again while another run's open intent covers the commit, and accepts the id once recorded", async () => {
    const gh = github();
    const waits: number[] = [];
    const verdict = await checkOwnReview(
      { github: gh.client, store: store([[], [9001]], [{ runId: "r-other", headSha: "sha-1", nonce: NONCE }]), wait: async (ms) => void waits.push(ms) },
      REVIEW,
    );
    expect(verdict).toBe("recorded");
    expect(waits).toHaveLength(1);
    expect(gh.dismissed).toEqual([]);
  });

  it("an intent on another commit covers nothing", async () => {
    const gh = github();
    const verdict = await checkOwnReview({ github: gh.client, store: store([[]], [{ runId: "r-other", headSha: "sha-2", nonce: NONCE }]), wait: async () => {} }, REVIEW);
    expect(verdict).toBe("dismissed");
  });

  it("an intent covers only a review that carries its nonce: anything else on the commit is dismissed at once", async () => {
    const gh = github();
    const waits: number[] = [];
    const intents = [{ runId: "r-other", headSha: "sha-1", nonce: NONCE }];
    for (const body of ["LGTM", withReviewIntentMarker("LGTM", "c".repeat(32))]) {
      expect(await checkOwnReview({ github: gh.client, store: store([[]], intents), wait: async (ms) => void waits.push(ms) }, { ...REVIEW, body })).toBe("dismissed");
    }
    expect(waits).toEqual([]);
  });

  it("does not give up on a covered review: once the reads run out it is treated as not posted and dismissed", async () => {
    const gh = github();
    const verdict = await checkOwnReview(
      { github: gh.client, store: store([[]], [{ runId: "r-other", headSha: "sha-1", nonce: NONCE }]), wait: async () => {}, attempts: 3 },
      REVIEW,
    );
    expect(verdict).toBe("dismissed");
    expect(gh.dismissed).toEqual([[9001, ROGUE_REVIEW_DISMISS_MESSAGE]]);
  });

  it("a record it cannot read is read again, then judged as not posted: the review is dismissed, never left standing", async () => {
    const gh = github();
    let reads = 0;
    const broken: ReviewRecordStore = {
      activity: { record: async () => undefined as never, list: async () => { reads++; throw new Error("database is locked"); } },
      runs: { getRun: async () => null },
    };
    const waits: number[] = [];
    const verdict = await checkOwnReview({ github: gh.client, store: broken, wait: async (ms) => void waits.push(ms), attempts: 3 }, REVIEW);
    expect(verdict).toBe("dismissed");
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(waits.length).toBeGreaterThanOrEqual(2);
    expect(gh.dismissed).toEqual([[9001, ROGUE_REVIEW_DISMISS_MESSAGE]]);
  });

  it("a dismissal that fails is tried again before it is reported as failed", async () => {
    let calls = 0;
    const flaky = {
      dismissPullRequestReview: async () => {
        if (++calls < 3) throw Object.assign(new Error("API rate limit exceeded"), { status: 403 });
      },
    };
    const waits: number[] = [];
    expect(await checkOwnReview({ github: flaky, store: store([[]]), wait: async (ms) => void waits.push(ms) }, REVIEW)).toBe("dismissed");
    expect(calls).toBe(3);
    expect(waits).toHaveLength(2);

    let tries = 0;
    const down = { dismissPullRequestReview: async () => { tries++; throw new Error("502"); } };
    expect(await checkOwnReview({ github: down, store: store([[]]), wait: async () => {}, dismissAttempts: 4 }, REVIEW)).toBe("dismiss-failed");
    expect(tries).toBe(4);
  });
});
