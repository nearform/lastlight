/**
 * The record of the reviews the harness posts (`handlers/review-record.ts`)
 * and the review guard reading it: two pr-review runs can overlap on one PR,
 * and the newer run's guard must not dismiss the older run's review, while a
 * bot review no run recorded is still dismissed. The record lives in the state
 * DB, so a guard in a restarted process reads what an earlier one wrote.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publishReviewPost, type ReviewPostPlan } from "#src/workflows/handlers/post-review.js";
import {
  dismissUnpostedReviews,
  ReviewGuardPendingError,
  type ReviewGuardTarget,
} from "#src/workflows/handlers/review-guard.js";
import { readReviewRecord, reviewRecorder } from "#src/workflows/handlers/review-record.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import type { StateDb } from "#src/state/db.js";
import { lastTestDbDir, makeTestDb, makeTestDbAt } from "../helpers/state-db.js";

const HEAD = "abc1234def";
const target: ReviewGuardTarget = { owner: "acme", repo: "widget", prNumber: 3, botLogin: "last-light[bot]" };
const pr = { owner: "acme", repo: "widget", prNumber: 3 };

const PLAN: ReviewPostPlan = {
  action: "post",
  owner: "acme",
  repo: "widget",
  prNumber: 3,
  headSha: HEAD,
  atDispatch: null,
  explicitRequest: false,
  review: { body: "Two points.", event: "REQUEST_CHANGES", comments: [] },
  bodyOnly: { body: "Two points.", event: "REQUEST_CHANGES" },
  summary: "inline",
  bodyOnlySummary: "body-only",
  ledger: null,
  hostRepoDir: "/ws/widget",
};

type Review = { id: number; state: string; submittedAt: string; commitId: string };

/** One PR's bot reviews: the harness posts through it, the guard lists and dismisses through it. */
function fakeGitHub() {
  const reviews: Review[] = [];
  const dismissed: number[] = [];
  let nextId = 100;
  const add = (state: string, commitId = HEAD): number => {
    const id = ++nextId;
    reviews.push({ id, state, submittedAt: "2026-12-19T10:00:00Z", commitId });
    return id;
  };
  const client = {
    getBotReviewHistory: async (_o: string, _r: string, _n: number, sha: string) => {
      const at = [...reviews].reverse().find((r) => r.commitId === sha);
      return { atHead: at ? { id: at.id, state: at.state, body: null, submittedAt: at.submittedAt } : null, latest: null, changesRequestedBy: [] };
    },
    createPullRequestReview: async (_o: string, _r: string, _n: number, review: { event: string; commitId?: string }) => ({
      id: add(review.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED", review.commitId),
    }),
    listBotReviews: async () => reviews.map((r) => ({ ...r })),
    dismissPullRequestReview: async (_o: string, _r: string, _n: number, id: number) => {
      dismissed.push(id);
    },
  };
  return { client: client as unknown as GitHubClient & typeof client, reviews, dismissed, add };
}

async function startRun(db: StateDb, id: string): Promise<void> {
  await db.runs.createRun({
    id,
    workflowName: "pr-review",
    triggerId: "acme/widget#3",
    owner: "acme",
    repo: "widget",
    issueNumber: 3,
    currentPhase: "review",
    status: "running",
    startedAt: new Date().toISOString(),
  });
}

/** Run B's guard, baseline taken when no bot review was on the PR. */
const guardB = (db: StateDb, gh: ReturnType<typeof fakeGitHub>) =>
  dismissUnpostedReviews(gh.client, target, { ids: [], since: "2026-12-19T09:00:00Z" }, "review", () =>
    readReviewRecord(db, pr, "run-b"),
  );

const NONCE = "f".repeat(32);

describe("review record + guard: overlapping runs", () => {
  it("run B's guard leaves run A's posted review alone", async () => {
    const db = await makeTestDb();
    await startRun(db, "run-a");
    await startRun(db, "run-b");
    const gh = fakeGitHub();
    const posted = await publishReviewPost(PLAN, gh.client, reviewRecorder(db, pr, "run-a"));
    expect(posted).toMatchObject({ success: true, posted: "inline" });

    expect(await guardB(db, gh)).toEqual({ rogue: [], dismissed: [] });
    expect(gh.dismissed).toEqual([]);
  });

  it("a bot review no run recorded is still dismissed, beside one that was", async () => {
    const db = await makeTestDb();
    await startRun(db, "run-a");
    await startRun(db, "run-b");
    const gh = fakeGitHub();
    await publishReviewPost(PLAN, gh.client, reviewRecorder(db, pr, "run-a"));
    const rogue = gh.add("APPROVED");

    expect(await guardB(db, gh)).toEqual({ rogue: [{ id: rogue, state: "APPROVED" }], dismissed: [rogue] });
    expect(gh.dismissed).toEqual([rogue]);
  });

  it("restart-safe: a guard on a reopened database reads the record an earlier process wrote", async () => {
    const first = await makeTestDb();
    const path = join(lastTestDbDir(), "state.db");
    await startRun(first, "run-a");
    await startRun(first, "run-b");
    const gh = fakeGitHub();
    await publishReviewPost(PLAN, gh.client, reviewRecorder(first, pr, "run-a"));
    await first.close();

    const reopened = await makeTestDbAt(path);
    expect(await guardB(reopened, gh)).toEqual({ rogue: [], dismissed: [] });
    expect(gh.dismissed).toEqual([]);
  });

  it("a review run A has posted but not yet recorded is not accepted on its intent: the guard reads again", async () => {
    const db = await makeTestDb();
    await startRun(db, "run-a");
    await startRun(db, "run-b");
    const gh = fakeGitHub();
    // Run A wrote its intent and GitHub accepted the review; its id is not recorded yet.
    const recA = reviewRecorder(db, pr, "run-a");
    await recA.intent(HEAD, NONCE);
    const id = gh.add("CHANGES_REQUESTED");

    await expect(guardB(db, gh)).rejects.toBeInstanceOf(ReviewGuardPendingError);
    expect(gh.dismissed).toEqual([]);

    await recA.posted(id, HEAD);
    expect(await guardB(db, gh)).toEqual({ rogue: [], dismissed: [] });
  });

  it("more unrecorded reviews on a commit than open intents there: none of them is covered", async () => {
    const db = await makeTestDb();
    await startRun(db, "run-a");
    await startRun(db, "run-b");
    const gh = fakeGitHub();
    await reviewRecorder(db, pr, "run-a").intent(HEAD, NONCE);
    const one = gh.add("CHANGES_REQUESTED");
    const two = gh.add("APPROVED");

    const r = await guardB(db, gh);
    expect(r.rogue.map((x) => x.id)).toEqual([one, two]);
    expect(gh.dismissed).toEqual([one, two]);
  });

  it("an intent covers nothing once its run has finished, or on another commit, or from the guard's own run", async () => {
    for (const setup of [
      async (db: StateDb) => {
        await reviewRecorder(db, pr, "run-a").intent(HEAD, NONCE);
        await db.runs.finishRun("run-a", "failed");
      },
      async (db: StateDb) => reviewRecorder(db, pr, "run-a").intent("0ther5ha", NONCE),
      async (db: StateDb) => reviewRecorder(db, pr, "run-b").intent(HEAD, NONCE),
    ]) {
      const db = await makeTestDb();
      await startRun(db, "run-a");
      await startRun(db, "run-b");
      await setup(db);
      const gh = fakeGitHub();
      const id = gh.add("APPROVED");
      expect(await guardB(db, gh)).toEqual({ rogue: [{ id, state: "APPROVED" }], dismissed: [id] });
    }
  });

  it("a rejected post closes its intent", async () => {
    const db = await makeTestDb();
    await startRun(db, "run-a");
    await startRun(db, "run-b");
    const rec = reviewRecorder(db, pr, "run-a");
    await rec.intent(HEAD, NONCE);
    await rec.failed(HEAD);
    expect((await readReviewRecord(db, pr, "run-b")).openIntents).toEqual([]);
  });

  it("a run reads back only its own intents' nonces, and another run's open intent carries its nonce", async () => {
    const db = await makeTestDb();
    await db.runs.createRun({ id: "run-a", workflowName: "pr-review", triggerId: "t", owner: "acme", repo: "widgets", issueNumber: 3, currentPhase: "p", status: "running", context: {}, startedAt: new Date().toISOString() });
    const pr = { owner: "acme", repo: "widgets", prNumber: 3 };
    await reviewRecorder(db, pr, "run-a").intent("sha-1", "a".repeat(32));
    await reviewRecorder(db, pr, "run-b").intent("sha-1", "b".repeat(32));
    expect(await reviewRecorder(db, pr, "run-a").nonces()).toEqual(["a".repeat(32)]);
    const view = await readReviewRecord(db, pr, "run-b");
    expect(view.openIntents).toEqual([{ runId: "run-a", headSha: "sha-1", nonce: "a".repeat(32) }]);
  });
});
