/**
 * A duplicate trigger on a run whose scheduler is still executing in this
 * process must not start a second scheduler on the same run id (issue #488).
 *
 * Two `pr.checks_settled` events for one head both passed the PR run lock
 * (each read `runInFlight` before the other's row existed). The second found
 * the first's fresh `running` row via `getByTrigger`, and `handleExistingRun`
 * treated it as a resume — so `runWorkflow` ran twice concurrently on one run.
 * The first scheduler then marked the row `succeeded` while the second kept
 * the run live in memory, and the next review failed with WorkspaceBusyError.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// PARTIAL — `simple.ts` derives the run's workspace/pre-populate policy off the
// real loaded definitions (issue #368), so `listAgentWorkflows` /
// `getAssetVersion` must stay real.
vi.mock("#src/workflows/loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#src/workflows/loader.js")>()),
  getWorkflow: vi.fn(() => ({
    name: "explore",
    kind: "agent",
    status_checklist: false,
    phases: [{ name: "socratic", type: "agent", prompt: "prompt.md" }],
  })),
  loadPromptTemplate: vi.fn(() => "TEMPLATE"),
}));

vi.mock("#src/workflows/runner.js", () => ({
  runWorkflow: vi.fn(async () => ({
    success: true,
    phases: [{ phase: "socratic", success: true, output: "done" }],
  })),
}));

vi.mock("#src/engine/agent-executor.js", () => ({
  executeAgent: vi.fn(),
  executeCommand: vi.fn(),
}));

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

import { runSimpleWorkflow } from "#src/workflows/simple.js";
import type { StateDb } from "#src/state/db.js";
import { makeTestDb } from "../helpers/state-db.js";
import { runWorkflow } from "#src/workflows/runner.js";
import { markRunLive, __resetLiveRunsForTest } from "#src/workflows/live-runs.js";

const mockRunWorkflow = vi.mocked(runWorkflow);

const RUN_ID = "live-run-id";
const TRIGGER = "acme/widgets#227";

function dispatch(db: StateDb, onRunStart: (runId: string) => Promise<void> = async () => {}) {
  return runSimpleWorkflow(
    "explore",
    { owner: "acme", repo: "widgets", issueNumber: 227, issueTitle: "Test", sender: "alice" },
    {
      model: "test-model",
      maxTurns: 3,
      stateDir: "/tmp",
      sandboxDir: "/tmp/sandboxes",
      sessionsDir: "/tmp/sessions",
      sandbox: "none" as const,
      buildAssets: "repo" as const,
      buildAssetsDir: "/tmp/build-assets",
    },
    { postComment: vi.fn(async () => {}), onRunStart: vi.fn(onRunStart) },
    db,
    undefined,
    undefined,
    "lastlight:bootstrap",
    undefined,
    { maxWorkflows: 4, maxQueueWaitMs: 1_800_000 },
  );
}

describe("runSimpleWorkflow — duplicate trigger on a live run (issue #488)", () => {
  let db: StateDb;

  async function seedRunningRow(currentPhase: string) {
    await db.runs.createRun({
      id: RUN_ID,
      workflowName: "explore",
      triggerId: TRIGGER,
      currentPhase,
      status: "running",
      startedAt: new Date().toISOString(),
    });
  }

  beforeEach(async () => {
    db = await makeTestDb();
  });

  afterEach(() => {
    __resetLiveRunsForTest();
    vi.clearAllMocks();
  });

  it("does not start a second scheduler when the run is still executing in this process", async () => {
    await seedRunningRow("socratic");
    const release = markRunLive(RUN_ID);
    try {
      const result = await dispatch(db);

      expect(mockRunWorkflow).not.toHaveBeenCalled();
      // Parked, not failed — the same shape the other-engine guard returns.
      expect(result).toEqual({ success: true, paused: true, phases: [] });
      expect((await db.runs.getRun(RUN_ID))!.status).toBe("running");
    } finally {
      release();
    }
  });

  it("still resumes a running row whose scheduler is not live here (orphan after a restart)", async () => {
    await seedRunningRow("socratic");
    await dispatch(db);

    expect(mockRunWorkflow).toHaveBeenCalledOnce();
  });

  it("an approved gate waits for the paused scheduler to stop, then resumes", async () => {
    // The gate committed the pause (row shows `waiting_approval`) and an
    // approval already flipped it back to `running`, but the old scheduler is
    // still posting the gate message, so it is live.
    await seedRunningRow("waiting_approval");
    const releaseOld = markRunLive(RUN_ID);
    setTimeout(releaseOld, 20);

    await dispatch(db);

    expect(mockRunWorkflow).toHaveBeenCalledOnce();
  });

  it("an approved gate still resumes when the paused scheduler takes longer than five minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await seedRunningRow("waiting_approval");
      const releaseOld = markRunLive(RUN_ID);

      const pending = dispatch(db);
      // The old scheduler is stuck on a slow gate-message post well past any
      // fixed handoff deadline. The approval must not be dropped meanwhile.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      releaseOld();
      await pending;

      expect(mockRunWorkflow).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("parks a gate resume when the run finished while it waited", async () => {
    // Another dispatch already resumed this run and its scheduler is now
    // finishing it. Once that scheduler returns, the run is done — the waiter
    // must not start the run again.
    await seedRunningRow("waiting_approval");
    const releaseOther = markRunLive(RUN_ID);

    const pending = dispatch(db);
    await new Promise((r) => setTimeout(r, 10));
    await db.runs.finishRun(RUN_ID, "succeeded");
    releaseOther();
    const result = await pending;

    expect(mockRunWorkflow).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, paused: true, phases: [] });
  });
});

describe("runSimpleWorkflow — duplicate trigger before the new run's scheduler starts (issue #488)", () => {
  afterEach(() => {
    __resetLiveRunsForTest();
    vi.clearAllMocks();
  });

  it("is a no-op while the first dispatch is still awaiting its start hooks", async () => {
    const db = await makeTestDb();
    let duplicate: Awaited<ReturnType<typeof dispatch>> | undefined;

    // The first dispatch has created its `running` row and is awaiting
    // `onRunStart` (real GitHub I/O in production) — runWorkflow has not run
    // yet. A second trigger for the same PR arrives in exactly that window.
    await dispatch(db, async () => {
      duplicate = await dispatch(db);
    });

    expect(duplicate).toEqual({ success: true, paused: true, phases: [] });
    expect(mockRunWorkflow).toHaveBeenCalledOnce();
  });
});

/**
 * End-to-end guard for the no-issue branch collision (#524). The unit tests on
 * `resolveRunBranch` prove the FUNCTION, but the bug lived in the CALL SITES:
 * resume.ts derived the branch inline and never called the function at all, and
 * a call site that forgets to thread the run id silently falls back to a shared
 * `lastlight/<workflow>`. Only driving `runSimpleWorkflow` itself and reading
 * the branch it actually hands the scheduler catches that class — a unit test
 * can't. This asserts the real dispatch entry point threads the run id through,
 * and reproduces the collision: two sequential no-issue builds on one repo.
 */
describe("runSimpleWorkflow — no-issue branch is run-id-suffixed end-to-end (#524)", () => {
  let db: StateDb;

  beforeEach(async () => {
    db = await makeTestDb();
  });

  afterEach(() => {
    __resetLiveRunsForTest();
    vi.clearAllMocks();
  });

  // No issueNumber: a Slack-thread / forthcoming Jira build. triggerId falls to
  // `acme/widgets::explore` (repo-wide) — the precondition for the collision.
  function dispatchNoIssue() {
    return runSimpleWorkflow(
      "explore",
      { owner: "acme", repo: "widgets", sender: "alice" },
      {
        model: "test-model",
        maxTurns: 3,
        stateDir: "/tmp",
        sandboxDir: "/tmp/sandboxes",
        sessionsDir: "/tmp/sessions",
        sandbox: "none" as const,
        buildAssets: "repo" as const,
        buildAssetsDir: "/tmp/build-assets",
      },
      { postComment: vi.fn(async () => {}), onRunStart: vi.fn(async () => {}) },
      db,
      undefined,
      undefined,
      "lastlight:bootstrap",
      undefined,
      { maxWorkflows: 4, maxQueueWaitMs: 1_800_000 },
    );
  }

  // runWorkflow(definition, ctx, config, callbacks, db, models, approval, workflowId, …)
  function branchAndIdFromLastCall(): { branch: unknown; workflowId: string } {
    const call = mockRunWorkflow.mock.calls.at(-1)!;
    return { branch: (call[1] as { branch?: unknown }).branch, workflowId: call[7] as string };
  }

  it("a fresh no-issue dispatch hands the scheduler lastlight/<workflow>-<runId8>", async () => {
    await dispatchNoIssue();

    expect(mockRunWorkflow).toHaveBeenCalledOnce();
    const { branch, workflowId } = branchAndIdFromLastCall();
    // The branch is the ACTUAL minted run id's suffix — proving the call site
    // threaded the id through, not a bare `lastlight/explore`.
    expect(branch).toBe(`lastlight/explore-${workflowId.slice(0, 8)}`);
  });

  it("two sequential no-issue builds on ONE repo get DISTINCT branches (the collision)", async () => {
    await dispatchNoIssue();
    const first = branchAndIdFromLastCall();

    // The first run goes terminal, so the repo-wide triggerId no longer dedups
    // the second (getByTrigger sees active runs only) — a fresh dispatch.
    await db.runs.finishRun(first.workflowId, "succeeded");
    mockRunWorkflow.mockClear();

    await dispatchNoIssue();
    const second = branchAndIdFromLastCall();

    expect(second.workflowId).not.toBe(first.workflowId);
    // Pre-fix both were `lastlight/explore`, so the second build cloned, pushed
    // and opened its PR on the FIRST build's branch. Distinct suffixes fix it.
    expect(first.branch).toBe(`lastlight/explore-${first.workflowId.slice(0, 8)}`);
    expect(second.branch).toBe(`lastlight/explore-${second.workflowId.slice(0, 8)}`);
    expect(second.branch).not.toBe(first.branch);
  });
});
