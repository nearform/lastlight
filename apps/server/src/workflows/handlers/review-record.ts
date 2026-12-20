/**
 * The harness's record of the formal pull-request reviews it posts, so the
 * review guard (`review-guard.ts`) of one run can tell a review another run
 * posted from one the harness did not post.
 *
 * Two runs can overlap on one PR (an older pr-review still posting when a newer
 * one starts, or another workflow posting through `publishReviewPost`).
 * Without this record the newer run's guard would see the older run's review
 * as "submitted since my baseline" and dismiss it.
 *
 * Stored in `activity_log` (an append-only audit stream in the state DB, so it
 * survives a restart and every run on the host reads the same rows), targeted
 * at `pr` / `owner/repo#N`:
 *
 * - `review.intent` — written BEFORE the POST: `detail.runId`, `detail.headSha`,
 *   `detail.nonce` (the marker the posted body ends with,
 *   `engine/github/review-intent-marker.ts`).
 * - `review.post` — written after it: `outcome: "ok"` + `detail.reviewId`, or
 *   `"error"` when GitHub rejected it. Either one closes the run's earlier
 *   intents.
 *
 * The intent closes the race where GitHub has accepted run A's review but A
 * has not yet written its id: run B's guard lists the reviews FIRST and reads
 * this record SECOND, so any review it lists was preceded by its intent row.
 * A review with no recorded id is then legitimate only while an open intent of
 * another, still-running run covers its commit — and the guard does not accept
 * it on that basis, it waits for the id (`review-guard.ts`).
 */
import type { ActivityRecord, ActivityStore } from "../../state/activity-store.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";
import { logger } from "../../logging/logger.js";

const log = logger("review-record");

/** What the record needs from the state DB (`StateDb` satisfies it). */
export interface ReviewRecordStore {
  activity: Pick<ActivityStore, "record" | "list">;
  runs: { getRun(id: string): Promise<Pick<WorkflowRun, "status"> | null> };
}

export interface ReviewRecordPr {
  owner: string;
  repo: string;
  prNumber: number;
}

/** One run's writes to the record. */
export interface ReviewRecorder {
  /** Before the POST, with the nonce the posted body will carry. Throws when it cannot be written: the review is then not posted. */
  intent(headSha: string | null, nonce: string): Promise<void>;
  /** After GitHub accepted the review. */
  posted(reviewId: number, headSha: string | null): Promise<void>;
  /** After GitHub rejected it (closes the intent). Best-effort. */
  failed(headSha: string | null): Promise<void>;
  /** The nonces of this run's own intents on the PR, so a retry can find the review it posted. */
  nonces(): Promise<string[]>;
}

/** What the guard reads. */
export interface ReviewRecordView {
  /** Every review id the harness recorded posting on the PR. */
  postedIds: Set<number>;
  /** Intents not yet closed, of OTHER runs that are still in flight (`nonce` empty for one written without). */
  openIntents: Array<{ runId: string; headSha: string; nonce: string }>;
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
/** Newest rows read per verb — far more than one PR ever accumulates between two runs. */
const READ_LIMIT = 500;

const targetId = (pr: ReviewRecordPr): string => `${pr.owner}/${pr.repo}#${pr.prNumber}`;

export function reviewRecorder(store: ReviewRecordStore, pr: ReviewRecordPr, runId: string): ReviewRecorder {
  const base = { actorType: "system" as const, targetType: "pr", targetId: targetId(pr) };
  return {
    async intent(headSha, nonce) {
      await store.activity.record({ ...base, action: "review.intent", detail: { runId, headSha: headSha ?? "", nonce } });
    },
    async posted(reviewId, headSha) {
      await store.activity.record({ ...base, action: "review.post", detail: { runId, headSha: headSha ?? "", reviewId } });
    },
    async failed(headSha) {
      try {
        await store.activity.record({ ...base, action: "review.post", outcome: "error", detail: { runId, headSha: headSha ?? "" } });
      } catch (err) {
        log.warn("Could not record a rejected review post", { prNumber: pr.prNumber, err });
      }
    },
    async nonces() {
      const { activity } = await store.activity.list({ targetType: "pr", targetId: targetId(pr), limit: READ_LIMIT, action: "review.intent" });
      return activity.filter((row) => str(row, "runId") === runId).map((row) => str(row, "nonce")).filter((n) => /^[0-9a-f]{32}$/.test(n));
    },
  };
}

/**
 * The ids of the reviews `runId` itself recorded posting on the PR, newest
 * first. Throws when the record cannot be read.
 */
export async function ownRecordedReviewIds(
  store: { activity: Pick<ActivityStore, "list"> },
  pr: ReviewRecordPr,
  runId: string,
): Promise<number[]> {
  const { activity } = await store.activity.list({ targetType: "pr", targetId: targetId(pr), limit: READ_LIMIT, action: "review.post" });
  return activity
    .filter((row) => row.outcome === "ok" && str(row, "runId") === runId)
    .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map((row) => Number(row.detail?.reviewId))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}

/**
 * Every review id the harness recorded posting on the PR, by any run. Throws
 * when the record cannot be read.
 */
export async function recordedReviewIds(
  store: { activity: Pick<ActivityStore, "list"> },
  pr: ReviewRecordPr,
): Promise<Set<number>> {
  const { activity } = await store.activity.list({ targetType: "pr", targetId: targetId(pr), limit: READ_LIMIT, action: "review.post" });
  const ids = new Set<number>();
  for (const row of activity) {
    const id = Number(row.detail?.reviewId);
    if (row.outcome === "ok" && Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  return ids;
}

/**
 * Read the PR's record. Throws when it cannot be read: the guard must not
 * decide on a record it has not seen (its step's retry policy applies).
 */
export async function readReviewRecord(
  store: ReviewRecordStore,
  pr: ReviewRecordPr,
  selfRunId: string,
): Promise<ReviewRecordView> {
  const query = { targetType: "pr", targetId: targetId(pr), limit: READ_LIMIT };
  const [posts, intents] = await Promise.all([
    store.activity.list({ ...query, action: "review.post" }),
    store.activity.list({ ...query, action: "review.intent" }),
  ]);
  const postedIds = new Set<number>();
  // The newest close (post or rejection) of each run. Ids are creation-ordered.
  const closedAt = new Map<string, string>();
  for (const row of posts.activity) {
    const runId = str(row, "runId");
    const prev = closedAt.get(runId);
    if (runId && (prev === undefined || row.id > prev)) closedAt.set(runId, row.id);
    const id = Number(row.detail?.reviewId);
    if (row.outcome === "ok" && Number.isSafeInteger(id) && id > 0) postedIds.add(id);
  }
  const openIntents: ReviewRecordView["openIntents"] = [];
  const live = new Map<string, boolean>();
  for (const row of intents.activity) {
    const runId = str(row, "runId");
    const headSha = str(row, "headSha");
    // An intent with no head cannot be matched to a review's commit: it covers nothing.
    if (!runId || !headSha || runId === selfRunId) continue;
    const closed = closedAt.get(runId);
    if (closed !== undefined && closed > row.id) continue;
    if (!live.has(runId)) {
      const run = await store.runs.getRun(runId);
      live.set(runId, !!run && !TERMINAL.has(run.status));
    }
    // A finished run posts nothing more: its unclosed intent (a crash between
    // the POST and its record) no longer covers anything.
    if (live.get(runId)) openIntents.push({ runId, headSha, nonce: str(row, "nonce") });
  }
  return { postedIds, openIntents };
}

function str(row: ActivityRecord, key: string): string {
  const v = row.detail?.[key];
  return typeof v === "string" ? v : "";
}
