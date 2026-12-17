/**
 * The boot sweep for rows no engine owns: every non-terminal row with no
 * engine is failed and its pending gates rejected. Durable rows and finished
 * rows are left alone, and a second boot finds nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StateDb } from "#src/state/db.js";
import { makeTestDb } from "../../helpers/state-db.js";
import { closeEngineLessRuns, UNFINISHED_RECORD_ERROR } from "#src/workflows/durable/engine-less-runs.js";

let db: StateDb;
const now = () => new Date().toISOString();

async function row(id: string, status: "queued" | "running" | "paused" | "succeeded" | "failed", engine?: string) {
  await db.runs.createRun({
    id,
    workflowName: "build",
    triggerId: "o/r#7",
    owner: "o",
    repo: "r",
    issueNumber: 7,
    currentPhase: "architect",
    status,
    startedAt: now(),
    ...(engine ? { engine } : {}),
  } as Parameters<StateDb["runs"]["createRun"]>[0]);
}

beforeEach(async () => {
  db = await makeTestDb();
});
afterEach(async () => {
  await db.close();
});

describe("closeEngineLessRuns", () => {
  it("fails every in-flight engine-less row, rejects its gates, and leaves the rest alone", async () => {
    await row("n-queued", "queued");
    await row("n-running", "running");
    await row("n-paused", "paused");
    await row("n-done", "succeeded");
    await row("d-running", "running", "durable");
    await db.approvals.create({ id: "a1", workflowRunId: "n-paused", gate: "post_architect", summary: "plan?", createdAt: now() } as never);

    const closed = await closeEngineLessRuns(db);

    expect(closed.sort()).toEqual(["n-paused", "n-queued", "n-running"]);
    for (const id of closed) {
      const r = (await db.runs.getRun(id))!;
      expect(r.status).toBe("failed");
      expect(r.context).toMatchObject({ error: UNFINISHED_RECORD_ERROR });
    }
    expect((await db.runs.getRun("n-done"))?.status).toBe("succeeded");
    expect((await db.runs.getRun("d-running"))?.status).toBe("running");
    expect((await db.approvals.listForWorkflow("n-paused"))[0]).toMatchObject({ status: "rejected", respondedBy: "lastlight" });

    // A second boot has nothing left to do.
    expect(await closeEngineLessRuns(db)).toEqual([]);
  });
});
