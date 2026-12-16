/**
 * Admission controller tests (#172).
 * Uses an in-memory DB and a stubbed durable dispatch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { sql } from "drizzle-orm";
import { createAdmissionController, K8S_SANITY_FUSE } from "#src/workflows/admission.js";
import type { StateDb } from "#src/state/db.js";
import { makeTestDb } from "../helpers/state-db.js";
import { run as runSql } from "#src/state/dialect.js";
import { PREDATES_DURABLE_ERROR } from "#src/workflows/durable/retire-yaml-runs.js";
import { fixtureWorkflow, installCatalog, resetWorkflowCatalogForTest } from "./support/catalog.js";

/** The durable engine's admission branch: every admitted durable row lands here. */
const mockDispatch = vi.fn(async (_run: { id: string }) => {});

function makeDb(): Promise<StateDb> {
  return makeTestDb();
}

/** The controller's posting deps and durable branch; `github` for the ack tests. */
function admissionDeps(github: unknown = null) {
  return {
    transports: { github: github as never, slackConnector: null },
    durable: { engine: "durable", dispatch: mockDispatch },
  };
}

/** Let fire-and-forget work (the ack retract) settle: the stubs resolve without timers. */
const settle = () => new Promise((r) => setImmediate(r));

async function makeQueuedRun(db: StateDb, id: string, startedAt: string): Promise<void> {
  await db.runs.createRun({
    id,
    workflowName: "explore",
    triggerId: `acme/widgets#${id.slice(-2)}`,
    currentPhase: "socratic",
    status: "queued",
    startedAt,
    engine: "durable",
  });
}

/**
 * A queued GitHub-triggered run that left an enqueue ack behind — the shape
 * a queued dispatch persists when it posts the "…is queued" comment (#244).
 */
async function makeQueuedRunWithAck(
  db: StateDb,
  id: string,
  startedAt: string,
  commentId: number,
): Promise<void> {
  await db.runs.createRun({
    id,
    workflowName: "issue-triage",
    triggerId: `acme/widgets#${id.slice(-2)}`,
    owner: "acme",
    repo: "widgets",
    issueNumber: 215,
    currentPhase: "triage",
    status: "queued",
    startedAt,
    engine: "durable",
  });
  await db.runs.mergeScratch(id, { queuedAck: { commentId } });
}

/**
 * The same run, but written the way a process that predates the #279 backfill
 * wrote it: the qualified `owner/repo` in the `repo` column. Raw SQL, because
 * `createRun` now normalizes that shape away — which is the point.
 *
 * Octokit takes `(owner, repo)` positionally with no normalization of its own,
 * so a row like this reaching `deleteComment` unsplit would address
 * `/repos/acme/acme%2Fwidgets/...`.
 */
async function makeLegacyQueuedRunWithAck(
  db: StateDb,
  id: string,
  startedAt: string,
  commentId: number,
): Promise<void> {
  await runSql(
    db.client,
    sql`INSERT INTO workflow_runs (id, workflow_name, trigger_id, owner, repo, issue_number, current_phase, status, started_at, updated_at, engine)
        VALUES (${id}, 'issue-triage', ${`acme/widgets#${id.slice(-2)}`}, NULL, 'acme/widgets', 215, 'triage', 'queued', ${startedAt}, ${startedAt}, 'durable')`,
  );
  await db.runs.mergeScratch(id, { queuedAck: { commentId } });
}

function makeGithubStub() {
  return {
    postComment: vi.fn(async () => 1),
    updateComment: vi.fn(async () => {}),
    deleteComment: vi.fn(async () => {}),
  };
}

async function makeRunningRun(db: StateDb, id: string): Promise<void> {
  await db.runs.createRun({
    id,
    workflowName: "build",
    triggerId: `acme/widgets#${id.slice(-2)}`,
    currentPhase: "architect",
    status: "running",
    startedAt: new Date().toISOString(),
    engine: "durable",
  });
}

describe("createAdmissionController", () => {
  let db: StateDb;

  beforeEach(async () => {
    db = await makeDb();
    mockDispatch.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("admitNext: does nothing when no queued runs exist", async () => {
    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.admitNext();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("admitNext: promotes a queued run to running when under cap", async () => {
    await makeQueuedRun(db, "run-01", "2024-01-01T00:00:00.000Z");

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.admitNext();

    // CAS should have changed the row to running
    expect((await db.runs.getRun("run-01"))!.status).toBe("running");
    await settle();
    expect(mockDispatch).toHaveBeenCalledOnce();
  });

  it("admitNext: admits multiple runs up to the cap", async () => {
    await makeQueuedRun(db, "run-01", "2024-01-01T00:00:00.000Z");
    await makeQueuedRun(db, "run-02", "2024-01-01T00:01:00.000Z");
    await makeQueuedRun(db, "run-03", "2024-01-01T00:02:00.000Z");

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 2,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.admitNext();
    await settle();

    // Only 2 should have been admitted (cap = 2)
    expect((await db.runs.getRun("run-01"))!.status).toBe("running");
    expect((await db.runs.getRun("run-02"))!.status).toBe("running");
    expect((await db.runs.getRun("run-03"))!.status).toBe("queued"); // still waiting
    expect(mockDispatch).toHaveBeenCalledTimes(2);
  });

  it("admitNext: FIFO order — oldest run is admitted first", async () => {
    await makeQueuedRun(db, "run-late", "2024-01-01T00:05:00.000Z");
    await makeQueuedRun(db, "run-early", "2024-01-01T00:00:00.000Z");

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 1,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.admitNext();
    await settle();

    expect((await db.runs.getRun("run-early"))!.status).toBe("running");
    expect((await db.runs.getRun("run-late"))!.status).toBe("queued");
    const call = mockDispatch.mock.calls[0];
    expect((call[0] as { id: string }).id).toBe("run-early");
  });

  it("admitNext: does not admit when at or over cap", async () => {
    // Create running runs to fill the cap
    await db.runs.createRun({
      id: "running-1",
      workflowName: "build",
      triggerId: "acme/widgets#100",
      currentPhase: "architect",
      status: "running",
      startedAt: new Date().toISOString(),
    });
    await makeQueuedRun(db, "run-01", "2024-01-01T00:00:00.000Z");

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 1,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.admitNext();

    expect((await db.runs.getRun("run-01"))!.status).toBe("queued"); // still waiting
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it("sweep: expires queued runs older than maxQueueWaitMs", async () => {
    // A run enqueued 1 hour ago (3600000 ms)
    const oldTime = new Date(Date.now() - 3_600_000).toISOString();
    await makeQueuedRun(db, "stale-run", oldTime);

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000, // 30 min — stale-run is 60 min old
    });
    await ctrl.sweep();

    const run = (await db.runs.getRun("stale-run"))!;
    expect(run.status).toBe("cancelled");
    expect(run.context?.error).toMatch(/waiting too long/);
  });

  it("sweep: does not expire a recently queued run", async () => {
    const recentTime = new Date(Date.now() - 60_000).toISOString(); // 1 min ago
    await makeQueuedRun(db, "fresh-run", recentTime);
    // Fill the cap so admitNext won't promote it
    await db.runs.createRun({
      id: "blocker",
      workflowName: "build",
      triggerId: "acme/widgets#999",
      currentPhase: "architect",
      status: "running",
      startedAt: new Date().toISOString(),
    });

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 1, // cap = 1, blocker holds the slot
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.sweep();

    // Should still be queued — not expired (it's only 1 min old)
    expect((await db.runs.getRun("fresh-run"))!.status).toBe("queued");
  });

  it("sweep: reads the ENQUEUE clock, not started_at — an old run freshly enqueued survives (#519)", async () => {
    // The run's real start was an hour ago, but it only entered the queue a
    // minute ago (e.g. a build paused at a gate, then approved). The TTL must
    // measure from the enqueue, so it is NOT reaped — the started_at/enqueued_at
    // split is what makes that true without rewriting the real start.
    const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
    const aMinuteAgo = new Date(Date.now() - 60_000).toISOString();
    await db.runs.createRun({
      id: "old-start-fresh-queue",
      workflowName: "build",
      triggerId: "acme/widgets#77",
      currentPhase: "executor",
      status: "queued",
      startedAt: anHourAgo,
      enqueuedAt: aMinuteAgo,
    });
    // Fill the cap so admitNext leaves it queued for the sweep to judge.
    await makeRunningRun(db, "blocker");

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 1, // blocker holds the one slot
      maxQueueWaitMs: 1_800_000, // 30 min — the 60-min START would expire, the 1-min ENQUEUE must not
    });
    await ctrl.sweep();

    const run = (await db.runs.getRun("old-start-fresh-queue"))!;
    expect(run.status).toBe("queued");
    expect(run.startedAt).toBe(anHourAgo); // and the real start is still the real start
  });

  it("sweep: falls back to started_at when enqueued_at is NULL (pre-#519 rows)", async () => {
    // A queued row written before the column exists has NULL enqueued_at; the TTL
    // must fall back to started_at so legacy queued orphans still expire as before.
    const oldTime = new Date(Date.now() - 3_600_000).toISOString();
    await makeQueuedRun(db, "legacy-stale", oldTime);
    await runSql(db.client, sql`UPDATE workflow_runs SET enqueued_at = NULL WHERE id = 'legacy-stale'`);

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.sweep();

    const run = (await db.runs.getRun("legacy-stale"))!;
    expect(run.status).toBe("cancelled");
    expect(run.context?.error).toMatch(/waiting too long/);
  });

  it("sweep: expires a github-triggered run WITHOUT posting a PR comment", async () => {
    // The "dropped from queue" comment used to flood dependency PRs on every
    // TTL expiry. Expiry must still transition the row (visible in the
    // dashboard + retryable) but post nothing to GitHub.
    const oldTime = new Date(Date.now() - 3_600_000).toISOString();
    await makeQueuedRun(db, "gh-stale", oldTime); // triggerId acme/widgets#le
    const postComment = vi.fn(async () => {});

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps({ postComment }),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.sweep();

    expect((await db.runs.getRun("gh-stale"))!.status).toBe("cancelled");
    expect(postComment).not.toHaveBeenCalled();
  });

  // ── enqueue-ack lifecycle (issue #244) ──────────────────────────────────
  //
  // The ack promises "it'll start automatically when a slot frees", so it must
  // not survive the run leaving the queue — otherwise a run that starts and
  // then legitimately no-ops leaves that comment as its only visible trace.

  it("admitNext: deletes the enqueue ack once the run is admitted", async () => {
    await makeQueuedRunWithAck(db, "run-ack", "2024-01-01T00:00:00.000Z", 5060108290);
    const github = makeGithubStub();

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(github),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.admitNext();
    await settle();

    expect((await db.runs.getRun("run-ack"))!.status).toBe("running");
    expect(github.deleteComment).toHaveBeenCalledWith("acme", "widgets", 5060108290);
    // Retracted, not rewritten — the run's own output is the real answer now.
    expect(github.updateComment).not.toHaveBeenCalled();
  });

  it("admitNext: passes Octokit the BARE repo even for a legacy qualified row", async () => {
    // The sharp edge of #279. This code path hands `(run.owner, run.repo)`
    // straight to Octokit with no split of its own — correct only because the
    // store normalizes on read-back. Without that shim this would call
    // `deleteComment("", "acme/widgets", …)`.
    await makeLegacyQueuedRunWithAck(db, "run-legacy", "2024-01-01T00:00:00.000Z", 5060108290);
    const github = makeGithubStub();

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(github),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.admitNext();
    await settle();

    expect(github.deleteComment).toHaveBeenCalledWith("acme", "widgets", 5060108290);
  });

  it("sweep: rewrites a legacy qualified row's ack against the BARE repo", async () => {
    // The updateComment twin of the above — the other Octokit call reachable
    // from a stored repo identifier.
    const oldTime = new Date(Date.now() - 3_600_000).toISOString();
    await makeLegacyQueuedRunWithAck(db, "gh-legacy-stale", oldTime, 777);
    const github = makeGithubStub();

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(github),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.sweep();
    await settle();

    const [owner, repo] = github.updateComment.mock.calls[0] as unknown as [string, string];
    expect([owner, repo]).toEqual(["acme", "widgets"]);
  });

  it("admitNext: admits normally when no ack was recorded (Slack / failed post)", async () => {
    await makeQueuedRun(db, "run-noack", "2024-01-01T00:00:00.000Z");
    const github = makeGithubStub();

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(github),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.admitNext();
    await settle();

    expect((await db.runs.getRun("run-noack"))!.status).toBe("running");
    expect(github.deleteComment).not.toHaveBeenCalled();
  });

  it("admitNext: a failing retract does not block the run from dispatching", async () => {
    await makeQueuedRunWithAck(db, "run-boom", "2024-01-01T00:00:00.000Z", 42);
    const github = makeGithubStub();
    github.deleteComment.mockRejectedValue(new Error("404 comment gone"));

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(github),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.admitNext();
    await settle();

    expect((await db.runs.getRun("run-boom"))!.status).toBe("running");
    expect(mockDispatch).toHaveBeenCalledOnce();
  });

  it("sweep: rewrites the stale ack IN PLACE on TTL expiry rather than posting anew", async () => {
    const oldTime = new Date(Date.now() - 3_600_000).toISOString();
    await makeQueuedRunWithAck(db, "gh-ack-stale", oldTime, 777);
    const github = makeGithubStub();

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(github),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
    });
    await ctrl.sweep();
    await settle();

    expect((await db.runs.getRun("gh-ack-stale"))!.status).toBe("cancelled");
    expect(github.updateComment).toHaveBeenCalledOnce();
    const [owner, repo, commentId, body] = github.updateComment.mock.calls[0] as unknown as [
      string,
      string,
      number,
      string,
    ];
    expect([owner, repo, commentId]).toEqual(["acme", "widgets", 777]);
    expect(body).toMatch(/waiting too long/);
    // Editing an existing comment, never adding one — that was the noise source.
    expect(github.postComment).not.toHaveBeenCalled();
  });

  it("start/stop: can start the interval and stop it without throwing", () => {
    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 4,
      maxQueueWaitMs: 1_800_000,
      sweepIntervalMs: 60_000,
    });
    ctrl.start();
    ctrl.stop(); // should not throw
  });

  it("backpressure mode promotes at most one queued run per admitNext", async () => {
    await makeQueuedRun(db, "run-01", "2024-01-01T00:00:00.000Z");
    await makeQueuedRun(db, "run-02", "2024-01-01T00:01:00.000Z");
    await makeQueuedRun(db, "run-03", "2024-01-01T00:02:00.000Z");

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 1,
      maxQueueWaitMs: 60_000,
      backpressureMode: true,
    });
    await ctrl.admitNext();

    expect(await db.runs.countRunning()).toBe(1); // only ONE promoted despite 3 queued
  });

  it("default mode still fills up to maxWorkflows", async () => {
    await makeQueuedRun(db, "run-01", "2024-01-01T00:00:00.000Z");
    await makeQueuedRun(db, "run-02", "2024-01-01T00:01:00.000Z");
    await makeQueuedRun(db, "run-03", "2024-01-01T00:02:00.000Z");

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 2,
      maxQueueWaitMs: 60_000,
      // backpressureMode omitted
    });
    await ctrl.admitNext();

    expect(await db.runs.countRunning()).toBe(2);
  });

  it("backpressure mode gates on the sanity fuse, not maxWorkflows", async () => {
    // maxWorkflows=1 with one already running would block default mode;
    // backpressure mode admits because countRunning (1) < K8S_SANITY_FUSE.
    await makeRunningRun(db, "running-1");
    await makeQueuedRun(db, "run-01", "2024-01-01T00:00:00.000Z");

    const ctrl = createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows: 1,
      maxQueueWaitMs: 60_000,
      backpressureMode: true,
    });
    await ctrl.admitNext();

    expect(await db.runs.countRunning()).toBe(2);
    expect(K8S_SANITY_FUSE).toBeGreaterThan(100);
  });

  // ── #497 `notBefore` + #435 `admitPriority` ─────────────────────────────
  /** A run parked via `requeueForAdmit`, its enqueue clock backdated by `ageMs`. */
  async function makeParkedRun(
    id: string,
    opts: { notBefore?: string; priority?: number; ageMs?: number } = {},
  ): Promise<void> {
    await makeRunningRun(db, id);
    await db.runs.requeueForAdmit(id, { notBefore: opts.notBefore, priority: opts.priority });
    if (opts.ageMs) {
      const at = new Date(Date.now() - opts.ageMs).toISOString();
      await runSql(db.client, sql`UPDATE workflow_runs SET enqueued_at = ${at} WHERE id = ${id}`);
    }
  }

  function controller(maxWorkflows = 1) {
    return createAdmissionController({
      db,
      ...admissionDeps(),
      maxWorkflows,
      maxQueueWaitMs: 1_800_000,
    });
  }

  it("admitNext: skips a run whose notBefore is in the future, without blocking the runs behind it", async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await makeParkedRun("run-waiting", { notBefore: future });
    await makeQueuedRun(db, "run-ready", new Date().toISOString());

    await controller().admitNext();
    await settle();

    expect((await db.runs.getRun("run-waiting"))!.status).toBe("queued");
    expect((await db.runs.getRun("run-ready"))!.status).toBe("running");
  });

  it("admitNext: admits a run once its notBefore has passed", async () => {
    await makeParkedRun("run-due", { notBefore: new Date(Date.now() - 1_000).toISOString() });
    await controller().admitNext();
    expect((await db.runs.getRun("run-due"))!.status).toBe("running");
  });

  it("admitNext: a prioritised run goes ahead of older ordinary work", async () => {
    await makeQueuedRun(db, "run-old", "2024-01-01T00:00:00.000Z");
    await makeParkedRun("run-resume");

    await controller().admitNext();
    await settle();

    expect((await db.runs.getRun("run-resume"))!.status).toBe("running");
    expect((await db.runs.getRun("run-old"))!.status).toBe("queued");
  });

  it("sweep: never expires a prioritised run, however long it has waited", async () => {
    await makeParkedRun("run-resume", { ageMs: 3_600_000 });
    // At cap, so the sweep's admit cannot promote it either.
    await makeRunningRun(db, "run-busy");

    await controller().sweep();

    expect((await db.runs.getRun("run-resume"))!.status).toBe("queued");
  });

  it("sweep: counts the wait from notBefore when that is later than the enqueue clock", async () => {
    // Enqueued an hour ago, but not admissible until 10 minutes ago: it has
    // waited 10 minutes, under the 30-minute TTL.
    await makeParkedRun("run-limited", {
      priority: 0,
      ageMs: 3_600_000,
      notBefore: new Date(Date.now() - 600_000).toISOString(),
    });
    await makeRunningRun(db, "run-busy");

    await controller().sweep();

    expect((await db.runs.getRun("run-limited"))!.status).toBe("queued");
  });
});

describe("createAdmissionController — a stale PR waiter (#435 Phase 6 review fixes)", () => {
  let db: StateDb;
  const PR = "acme/widgets#7";

  beforeEach(async () => {
    db = await makeDb();
    mockDispatch.mockClear();
    installCatalog([
      fixtureWorkflow({ name: "pr-review", policy: { prScoped: true } }),
      fixtureWorkflow({ name: "pr-fix", policy: { prScoped: true, prFixShaped: true } }),
      fixtureWorkflow({ name: "license-audit", policy: { prScoped: true } }),
    ]);
  });

  afterEach(() => {
    resetWorkflowCatalogForTest();
    vi.clearAllMocks();
  });

  /** A GitHub stub answering the PR read, recording comments. */
  function github(pr: { state: "open" | "closed"; merged?: boolean; head: string }) {
    return {
      getPullRequest: vi.fn(async () => ({ state: pr.state, merged: pr.merged ?? false, head: { sha: pr.head } })),
      postComment: vi.fn(async () => 1),
    };
  }

  /** A run queued behind pr-review at head `sha`, its holder already finished. */
  async function waiter(id: string, workflowName: string, sha: string, extra: Record<string, unknown> = {}) {
    await db.runs.createRun({
      id,
      workflowName,
      triggerId: PR,
      owner: "acme",
      repo: "widgets",
      issueNumber: 7,
      currentPhase: "queued",
      status: "queued",
      startedAt: new Date().toISOString(),
      engine: "durable",
      context: { headSha: sha, prScoped: true, queuedBehind: { workflow: "pr-review", runId: "run-holder" }, ...extra },
    });
  }

  const controller = (gh: unknown) =>
    createAdmissionController({ db, ...admissionDeps(gh), maxWorkflows: 4, maxQueueWaitMs: 1_800_000 });

  it("admits a waiter whose PR is open at the head it was queued for", async () => {
    await waiter("run-w", "pr-fix", "abc1234");
    await controller(github({ state: "open", head: "abc1234" })).admitNext();
    expect((await db.runs.getRun("run-w"))!.status).toBe("running");
  });

  it("skips a waiter whose PR was merged while it waited, and tells the human who asked", async () => {
    await waiter("run-w", "license-audit", "abc1234", { explicitRequest: true });
    const gh = github({ state: "closed", merged: true, head: "abc1234" });
    await controller(gh).admitNext();
    await settle();

    const run = (await db.runs.getRun("run-w"))!;
    expect(run.status).toBe("cancelled");
    expect(run.context?.error).toMatch(/PR was merged/);
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(gh.postComment).toHaveBeenCalledWith("acme", "widgets", 7, expect.stringMatching(/`license-audit`.*did not run/s));
  });

  it("skips a fix waiter once the PR's head moved past what it was queued for, silently when nobody asked", async () => {
    await waiter("run-w", "pr-fix", "abc1234");
    const gh = github({ state: "open", head: "def5678" });
    await controller(gh).admitNext();
    await settle();

    const run = (await db.runs.getRun("run-w"))!;
    expect(run.status).toBe("cancelled");
    expect(run.context?.error).toMatch(/head moved from abc1234 to def5678/);
    expect(gh.postComment).not.toHaveBeenCalled();
  });

  it("still admits a waiter that is not head-sensitive after a push", async () => {
    await waiter("run-w", "license-audit", "abc1234");
    await controller(github({ state: "open", head: "def5678" })).admitNext();
    expect((await db.runs.getRun("run-w"))!.status).toBe("running");
  });

  it("admits the waiter when the PR read fails (fails open)", async () => {
    await waiter("run-w", "pr-fix", "abc1234");
    const gh = { getPullRequest: vi.fn(async () => { throw new Error("502"); }), postComment: vi.fn() };
    await controller(gh).admitNext();
    expect((await db.runs.getRun("run-w"))!.status).toBe("running");
  });
});

describe("createAdmissionController — a run that predates the durable engine", () => {
  it("fails an admitted engine-less row with a clear error instead of dispatching it", async () => {
    const db = await makeDb();
    mockDispatch.mockClear();
    await db.runs.createRun({
      id: "yaml-01",
      workflowName: "explore",
      triggerId: "acme/widgets#5",
      currentPhase: "socratic",
      status: "queued",
      startedAt: "2024-01-01T00:00:00.000Z",
    });

    await createAdmissionController({ db, ...admissionDeps(), maxWorkflows: 4, maxQueueWaitMs: 1_800_000 }).admitNext();
    await settle();

    const run = (await db.runs.getRun("yaml-01"))!;
    expect(run.status).toBe("failed");
    expect(run.context?.error).toBe(PREDATES_DURABLE_ERROR);
    expect(mockDispatch).not.toHaveBeenCalled();
  });
});

describe("createAdmissionController — the PR run lock (#435 Phase 6, slice 2f)", () => {
  let db: StateDb;
  const PR = "acme/widgets#7";

  beforeEach(async () => {
    db = await makeDb();
    mockDispatch.mockClear();
    installCatalog([
      fixtureWorkflow({ name: "pr-alpha", policy: { prScoped: true } }),
      fixtureWorkflow({ name: "pr-beta", policy: { prScoped: true } }),
      fixtureWorkflow({ name: "plain" }),
    ]);
  });

  afterEach(() => {
    resetWorkflowCatalogForTest();
    vi.clearAllMocks();
  });

  const controller = () =>
    createAdmissionController({ db, ...admissionDeps(), maxWorkflows: 4, maxQueueWaitMs: 1_800_000 });

  async function row(id: string, workflowName: string, status: "queued" | "running" | "paused", triggerId = PR, ageMs = 0) {
    await db.runs.createRun({
      id,
      workflowName,
      triggerId,
      currentPhase: status === "queued" ? "queued" : "work",
      status,
      startedAt: new Date(Date.now() - ageMs).toISOString(),
      engine: "durable",
    });
  }

  it("admits only the first of two PR-scoped runs queued on one PR", async () => {
    await row("run-a", "pr-alpha", "queued", PR, 2_000);
    await row("run-b", "pr-beta", "queued", PR, 1_000);

    await controller().admitNext();

    expect((await db.runs.getRun("run-a"))!.status).toBe("running");
    expect((await db.runs.getRun("run-b"))!.status).toBe("queued");
  });

  it("holds a PR-scoped run while another is PAUSED on its PR, and admits other work past it", async () => {
    await row("run-a", "pr-alpha", "paused");
    await row("run-b", "pr-beta", "queued", PR, 2_000);
    await row("run-other-pr", "pr-beta", "queued", "acme/widgets#8", 1_000);
    await row("run-plain", "plain", "queued", PR);

    await controller().admitNext();

    expect((await db.runs.getRun("run-b"))!.status).toBe("queued");
    expect((await db.runs.getRun("run-other-pr"))!.status).toBe("running");
    // Not PR-scoped: outside the lock.
    expect((await db.runs.getRun("run-plain"))!.status).toBe("running");
  });

  it("admits the waiter once the PR's run has finished", async () => {
    await row("run-a", "pr-alpha", "running");
    await row("run-b", "pr-beta", "queued");
    await controller().admitNext();
    expect((await db.runs.getRun("run-b"))!.status).toBe("queued");

    await db.runs.finishRun("run-a", "succeeded");
    await controller().admitNext();
    expect((await db.runs.getRun("run-b"))!.status).toBe("running");
  });

  it("a foreign engine's running row on the PR does not hold the lock (rollback)", async () => {
    await db.runs.createRun({
      id: "run-foreign",
      workflowName: "pr-alpha",
      triggerId: PR,
      currentPhase: "work",
      status: "running",
      startedAt: new Date(Date.now() - 5_000).toISOString(),
      engine: "some-future-engine",
    });
    await row("run-b", "pr-beta", "queued");

    await controller().admitNext();

    expect((await db.runs.getRun("run-b"))!.status).toBe("running");
  });

  it("a run in flight whose workflow is no longer in the catalog still holds the PR", async () => {
    await row("run-gone", "removed-workflow", "running");
    await row("run-b", "pr-beta", "queued");

    await controller().admitNext();

    expect((await db.runs.getRun("run-b"))!.status).toBe("queued");
  });

  it("a run dispatched PR-scoped holds the PR even if its workflow is no longer PR-scoped", async () => {
    await db.runs.createRun({
      id: "run-was-scoped",
      workflowName: "plain",
      triggerId: PR,
      currentPhase: "work",
      status: "paused",
      startedAt: new Date(Date.now() - 5_000).toISOString(),
      engine: "durable",
      context: { prScoped: true },
    });
    await row("run-b", "pr-beta", "queued");

    await controller().admitNext();

    expect((await db.runs.getRun("run-b"))!.status).toBe("queued");
  });

  it("sweep: never expires a run waiting for its PR, however long it has waited", async () => {
    await row("run-a", "pr-alpha", "paused");
    await row("run-b", "pr-beta", "queued", PR, 3_600_000);

    await controller().sweep();

    expect((await db.runs.getRun("run-b"))!.status).toBe("queued");
  });
});
