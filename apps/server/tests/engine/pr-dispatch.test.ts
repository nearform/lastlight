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
import { preparePrDispatch, type PrDispatchRequest } from "#src/engine/pr-dispatch.js";
import type { GitHubClient } from "#src/engine/github/github.js";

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
