/**
 * `preparePrDispatch` (`src/engine/pr-dispatch.ts`): what `dispatchWorkflow`
 * does before it creates a run against a PR, for both engines. The gate's own
 * branches are table-tested in `dispatcher.test.ts` (`applyPrDispatchGate`);
 * these pin the composition: when a snapshot is resolved and gated, what the
 * projection carries, where the sandbox pre-clones, and that a row carrying
 * the projection is what the next dispatch's run lock and dedup read back.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTestDb } from "../helpers/state-db.js";
import type { StateDb } from "#src/state/db.js";
import { applyDerivedState, prTriggerId, type PrState } from "#src/engine/pr-state.js";
import { enqueueQueuedWaiter, pendingOnPr, preparePrDispatch, type PrDispatchRequest } from "#src/engine/pr-dispatch.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import { resetRunRateLimiterForTests } from "#src/workflows/triggers/run-limits.js";

const WORKFLOW = "dependabot-pr-merge";

function liveState(over: Partial<PrState> = {}): PrState {
  return {
    repo: "acme/widget",
    prNumber: 7,
    headSha: "aaaa111",
    headAuthor: "dependabot[bot]",
    headIsOurs: false,
    authorIsOurs: false,
    authorLogin: "dependabot[bot]",
    headRef: "dependabot/npm/lodash-4.17.21",
    baseRef: "main",
    isDraft: false,
    isFork: false,
    headRepoFullName: "acme/widget",
    labels: ["dependencies"],
    title: "Bump lodash",
    body: "",
    checksState: "passing",
    settledCheckCount: 3,
    checksPendingSince: null,
    baseChecksState: "passing",
    botReviewAtHead: null,
    lastBotReview: null,
    pathsSinceLastBotReview: null,
    lockfileDeltaCheck: null,
    prDiffUnchangedSinceLastReview: null,
    ciReport: null,
    closes: [],
    discussion: null,
    changedFiles: null,
    attempt: 1,
    flakyDeferrals: 0,
    escalatedAtSha: null,
    intervention: null,
    forkNoticedAtSha: null,
    priorAttempts: [],
    notes: [],
    reviewLedger: null,
    priorDiagnosisClass: null,
    cumulativeCostUsd: 0,
    costBaselineUsd: 0,
    assessedHeadShaByWorkflow: {},
    runInFlight: null,
    readErrors: [],
    ...over,
  };
}

const request = (over: Partial<PrDispatchRequest> = {}): PrDispatchRequest => ({
  workflowName: WORKFLOW,
  context: { repo: "acme/widget", prNumber: 7, _triggerType: "api" },
  owner: "acme",
  repo: "widget",
  policy: { prScoped: true, prFixShaped: false, prepopulatePrHeadRef: false },
  ...over,
});

let db: StateDb | undefined;
afterEach(async () => {
  await db?.close();
  db = undefined;
});

async function deps(state: PrState | null, github: Partial<GitHubClient> | null = null) {
  db = await makeTestDb();
  const resolve = vi.fn(async () => state!);
  return { db, github: github as GitHubClient | null, botLogin: "last-light[bot]", botName: "last-light", resolve };
}

describe("preparePrDispatch: the gate", () => {
  it("resolves a cold PR-scoped dispatch and runs it, with the projection the prompt renders", async () => {
    const d = await deps(liveState());
    const r = await preparePrDispatch(request(), d);
    expect(d.resolve).toHaveBeenCalledOnce();
    expect(r.decision).toBe("run");
    if (r.decision !== "run") return;
    expect(r.prState?.headSha).toBe("aaaa111");
    expect(r.explicitRequest).toBe(false);
    expect(r.projection).toMatchObject({
      headSha: "aaaa111",
      prLabels: ["dependencies"],
      checksState: "passing",
      settledCheckCount: 3,
      mayMerge: true,
      explicitRequest: false,
      prState: expect.objectContaining({ headSha: "aaaa111", prNumber: 7 }),
    });
  });

  it("drops a cold dispatch the gate refuses: here, another run holds the PR's lock", async () => {
    const d = await deps(liveState({ runInFlight: { workflow: "pr-fix", runId: "r-1", headSha: null } }));
    const r = await preparePrDispatch(request(), d);
    expect(r.decision).toBe("skip");
    if (r.decision === "skip") expect(r.disposition.runInFlight?.workflow).toBe("pr-fix");
  });

  it("takes an inherited snapshot as already gated: no resolve, no second gate", async () => {
    const d = await deps(null);
    const inherited = liveState({ runInFlight: { workflow: "pr-fix", runId: "r-1", headSha: null } });
    const r = await preparePrDispatch(request({ context: { repo: "acme/widget", prNumber: 7, _prState: inherited, _explicitRequest: true } }), d);
    expect(d.resolve).not.toHaveBeenCalled();
    expect(r.decision).toBe("run");
    if (r.decision === "run") expect(r.projection).toMatchObject({ headSha: "aaaa111", explicitRequest: true });
  });

  it("resolves nothing for a workflow no PR policy governs, or a context with no PR", async () => {
    for (const req of [request({ policy: { prScoped: false, prFixShaped: false, prepopulatePrHeadRef: false } }), request({ context: { repo: "acme/widget" } })]) {
      const d = await deps(liveState());
      const r = await preparePrDispatch(req, d);
      expect(d.resolve).not.toHaveBeenCalled();
      expect(r).toEqual({ decision: "run", prState: null, explicitRequest: false, projection: {}, checkout: {} });
      await db!.close();
      db = undefined;
    }
  });
});

describe("preparePrDispatch: the checkout", () => {
  const fixShaped = { prScoped: true, prFixShaped: true, prepopulatePrHeadRef: false };

  it("pre-clones the snapshot's head ref for a fix-shaped workflow, by pull ref for a fork", async () => {
    let r = await preparePrDispatch(request({ workflowName: "pr-fix", policy: fixShaped }), await deps(liveState()));
    expect(r.decision === "run" && r.checkout).toEqual({ prePopulateBranch: "dependabot/npm/lodash-4.17.21" });
    await db!.close();
    // Inherited (already gated by its route): a cold `pr-fix` on a fork is refused by the gate's fork guard.
    r = await preparePrDispatch(
      request({ workflowName: "pr-fix", policy: fixShaped, context: { repo: "acme/widget", prNumber: 7, _prState: liveState({ isFork: true }) } }),
      await deps(null),
    );
    expect(r.decision === "run" && r.checkout).toEqual({
      prePopulateBranch: "dependabot/npm/lodash-4.17.21",
      headFetchRef: "refs/pull/7/head",
    });
  });

  it("a context's own prePopulateBranch wins; a fix with no snapshot head falls back to the context branch", async () => {
    let r = await preparePrDispatch(
      request({ workflowName: "pr-fix", policy: fixShaped, context: { repo: "acme/widget", prNumber: 7, prePopulateBranch: "given" } }),
      await deps(liveState()),
    );
    expect(r.decision === "run" && r.checkout).toEqual({ prePopulateBranch: "given" });
    await db!.close();
    r = await preparePrDispatch(
      request({ workflowName: "pr-fix", policy: fixShaped, context: { repo: "acme/widget", prNumber: 7, branch: "from-discovery" } }),
      await deps(liveState({ headRef: "" })),
    );
    expect(r.decision === "run" && r.checkout).toEqual({ prePopulateBranch: "from-discovery" });
  });

  // A fork's `headFetchRef` is also the signal everything fork-sensitive keys
  // on (no per-repo cache volume, never `pi.trustProject`), so a re-dispatch
  // — a retry spreads the stored context, `prePopulateBranch` included — must
  // not lose it on the early return.
  // (A fix-shaped run on a fork is refused by the gate before this, so the
  // case that reaches here is a review — an explicit one, as a retry is.)
  it("a fork keeps its headFetchRef when the context names the branch", async () => {
    const review = { prScoped: true, prFixShaped: false, prepopulatePrHeadRef: true };
    const r = await preparePrDispatch(
      request({
        workflowName: "pr-review",
        policy: review,
        context: { repo: "acme/widget", prNumber: 7, prePopulateBranch: "given", _explicitRequest: true },
      }),
      await deps(liveState({ isFork: true })),
    );
    expect(r.decision === "run" && r.checkout).toEqual({ prePopulateBranch: "given", headFetchRef: "refs/pull/7/head" });
  });

  it("a re-dispatch with no snapshot keeps the stored headFetchRef — this PR's own ref only", async () => {
    let r = await preparePrDispatch(
      request({
        workflowName: "pr-fix",
        policy: fixShaped,
        context: { repo: "acme/widget", prNumber: 7, prePopulateBranch: "given", headFetchRef: "refs/pull/7/head" },
      }),
      await deps(null),
    );
    expect(r.decision === "run" && r.checkout).toEqual({ prePopulateBranch: "given", headFetchRef: "refs/pull/7/head" });
    await db!.close();
    r = await preparePrDispatch(
      request({
        workflowName: "pr-fix",
        policy: fixShaped,
        context: { repo: "acme/widget", prNumber: 7, prePopulateBranch: "given", headFetchRef: "refs/heads/other" },
      }),
      await deps(null),
    );
    expect(r.decision === "run" && r.checkout).toEqual({ prePopulateBranch: "given" });
  });

  it("a head-ref-pinned workflow with no snapshot reads the PR: head, fork ref, base", async () => {
    const getPullRequest = vi.fn(async () => ({ head: { ref: "feature/x", repo: { full_name: "someone/widget" } }, base: { ref: "release" } }));
    const r = await preparePrDispatch(
      request({ workflowName: "verify", policy: { prScoped: false, prFixShaped: false, prepopulatePrHeadRef: true } }),
      await deps(null, { getPullRequest } as never),
    );
    expect(getPullRequest).toHaveBeenCalledWith("acme", "widget", 7);
    expect(r.decision === "run" && r.checkout).toEqual({
      prePopulateBranch: "feature/x",
      headFetchRef: "refs/pull/7/head",
      baseBranch: "release",
    });
  });
});

describe("preparePrDispatch: the projection is what the next dispatch reads back", () => {
  it("a row keyed prTriggerId carrying it holds the run lock while live, and dedups its head once succeeded", async () => {
    const d = await deps(liveState());
    const r = await preparePrDispatch(request(), d);
    if (r.decision !== "run") throw new Error("expected a run");
    await d.db.runs.createRun({
      id: "run-1",
      workflowName: WORKFLOW,
      triggerId: prTriggerId("acme/widget", 7),
      owner: "acme",
      repo: "widget",
      issueNumber: 7,
      currentPhase: "queued",
      status: "running",
      context: { ...r.projection },
      startedAt: new Date().toISOString(),
    });

    const next = liveState();
    await applyDerivedState(next, { db: d.db, github: null, botLogin: "last-light[bot]" });
    expect(next.runInFlight).toEqual({ workflow: WORKFLOW, runId: "run-1", headSha: "aaaa111" });

    await d.db.runs.finishRun("run-1", "succeeded");
    const after = liveState();
    await applyDerivedState(after, { db: d.db, github: null, botLogin: "last-light[bot]" });
    expect(after.runInFlight).toBeNull();
    expect(after.assessedHeadShaByWorkflow[WORKFLOW]).toBe("aaaa111");
  });
});

describe("enqueueQueuedWaiter: the same-kind dedupe is atomic per PR (#435 Phase 6 review fixes)", () => {
  const PR = "acme/widget#7";

  async function enqueueRow(d: StateDb, id: string, workflowName: string, headSha: string) {
    await d.runs.createRun({
      id,
      workflowName,
      triggerId: PR,
      currentPhase: "queued",
      status: "queued",
      startedAt: new Date().toISOString(),
      engine: "durable",
      context: { headSha, queuedBehind: { workflow: "pr-review", runId: "run-holder" } },
    });
  }

  it("two concurrent same-kind waiters at one head: the second is a duplicate, never a second row", async () => {
    db = await makeTestDb();
    const d = db;
    // A's enqueue is held open until B has either reached its own lookup (no
    // serializer) or is waiting behind A on the PR (serializer).
    let releaseA!: () => void;
    const aHeld = new Promise<void>((r) => (releaseA = r));
    let aEntered!: () => void;
    const aIn = new Promise<void>((r) => (aEntered = r));
    let bLookedUp!: () => void;
    const bLookup = new Promise<void>((r) => (bLookedUp = r));
    const listQueued = d.runs.listQueued.bind(d.runs);
    let lookups = 0;
    d.runs.listQueued = (async () => {
      if (++lookups === 2) bLookedUp();
      return listQueued();
    }) as typeof d.runs.listQueued;

    const a = enqueueQueuedWaiter({ db: d, workflowName: "pr-fix", triggerId: PR, headSha: "aaaa111" }, async () => {
      aEntered();
      await aHeld;
      await enqueueRow(d, "run-a", "pr-fix", "aaaa111");
    });
    await aIn;
    const b = enqueueQueuedWaiter({ db: d, workflowName: "dependabot-ci-fix", triggerId: PR, headSha: "aaaa111" }, async () => {
      await enqueueRow(d, "run-b", "dependabot-ci-fix", "aaaa111");
    });
    if (pendingOnPr(PR) < 2) await bLookup;
    releaseA();

    expect(await a).toEqual({ enqueued: true });
    expect(await b).toMatchObject({ enqueued: false, duplicateOf: { id: "run-a" } });
    expect((await d.runs.listQueued()).map((r) => r.id)).toEqual(["run-a"]);
    expect(pendingOnPr(PR)).toBe(0);
  });

  it("a waiter at a newer head replaces the stale one", async () => {
    db = await makeTestDb();
    await enqueueRow(db, "run-old", "pr-fix", "aaaa111");
    const r = await enqueueQueuedWaiter({ db, workflowName: "pr-fix", triggerId: PR, headSha: "bbbb222" }, async () => {
      await enqueueRow(db!, "run-new", "pr-fix", "bbbb222");
    });
    expect(r).toEqual({ enqueued: true });
    expect((await db.runs.getRun("run-old"))!.status).toBe("cancelled");
    expect((await db.runs.listQueued()).map((x) => x.id)).toEqual(["run-new"]);
  });
});

describe("preparePrDispatch: review runs on fork PRs are rate-limited per author and per repo", () => {
  afterEach(() => resetRunRateLimiterForTests());

  const reviewRequest = (prNumber: number, state: PrState, over: Record<string, unknown> = {}) =>
    request({
      workflowName: "pr-review",
      context: { repo: "acme/widget", prNumber, _prState: state, ...over },
      policy: { prScoped: true, prFixShaped: false, prepopulatePrHeadRef: true },
    });
  const forkPr = (prNumber: number, author: string) =>
    liveState({ prNumber, isFork: true, authorLogin: author, headAuthor: author, headRepoFullName: `${author}/widget`, labels: [] });

  it("stops one fork author's reviews at perAuthorPerHour, across that author's PRs", async () => {
    resetRunRateLimiterForTests();
    const d = { ...(await deps(null)), reviewLimits: { perAuthorPerHour: 2, perRepoPerHour: 0 } };
    const decisions = [];
    for (const n of [11, 12, 13, 14]) decisions.push((await preparePrDispatch(reviewRequest(n, forkPr(n, "outsider")), d)).decision);
    expect(decisions).toEqual(["run", "run", "skip", "skip"]);
    // Another author on the same repo is not held by the first one's limit.
    expect((await preparePrDispatch(reviewRequest(15, forkPr(15, "someone-else")), d)).decision).toBe("run");
  });

  it("stops fork reviews on one repo at perRepoPerHour, whoever opens them", async () => {
    resetRunRateLimiterForTests();
    const d = { ...(await deps(null)), reviewLimits: { perAuthorPerHour: 0, perRepoPerHour: 3 } };
    const decisions = [];
    for (const n of [21, 22, 23, 24]) decisions.push((await preparePrDispatch(reviewRequest(n, forkPr(n, `author-${n}`)), d)).decision);
    expect(decisions).toEqual(["run", "run", "run", "skip"]);
  });

  it("leaves same-repo PRs and explicit requests unlimited", async () => {
    resetRunRateLimiterForTests();
    const d = { ...(await deps(null)), reviewLimits: { perAuthorPerHour: 1, perRepoPerHour: 1 } };
    const own = (n: number) => liveState({ prNumber: n, isFork: false, authorLogin: "member", labels: [] });
    for (const n of [31, 32, 33]) expect((await preparePrDispatch(reviewRequest(n, own(n)), d)).decision).toBe("run");
    for (const n of [41, 42, 43]) {
      expect((await preparePrDispatch(reviewRequest(n, forkPr(n, "outsider"), { _explicitRequest: true }), d)).decision).toBe("run");
    }
  });

  it("does not apply to other PR-scoped workflows", async () => {
    resetRunRateLimiterForTests();
    const d = { ...(await deps(null)), reviewLimits: { perAuthorPerHour: 1, perRepoPerHour: 1 } };
    for (const n of [51, 52]) {
      const r = await preparePrDispatch(request({ context: { repo: "acme/widget", prNumber: n, _prState: forkPr(n, "outsider") } }), d);
      expect(r.decision).toBe("run");
    }
  });
});
