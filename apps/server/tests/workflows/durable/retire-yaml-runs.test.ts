/**
 * The cut-over's boot-time stop for YAML runs (#435 Phase 3): every
 * non-terminal row with no engine is failed, its pending gates rejected, and
 * its surface told to start it again. Durable rows and finished rows are left
 * alone, and a second boot finds nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StateDb } from "#src/state/db.js";
import { makeTestDb } from "../../helpers/state-db.js";
import { retireYamlRuns, YAML_RETIRED_ERROR, yamlRetiredNotice } from "#src/workflows/durable/retire-yaml-runs.js";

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

describe("retireYamlRuns", () => {
  it("fails every in-flight YAML run, rejects its gates, tells its surface, and leaves the rest alone", async () => {
    await row("y-queued", "queued");
    await row("y-running", "running");
    await row("y-paused", "paused");
    await row("y-done", "succeeded");
    await row("d-running", "running", "durable");
    await db.approvals.create({ id: "a1", workflowRunId: "y-paused", gate: "post_architect", summary: "plan?", createdAt: now() } as never);
    const posts: Array<[string, string]> = [];

    const retired = await retireYamlRuns(db, { post: async (run, msg) => void posts.push([run.id, msg]), publicUrl: "https://ll.example" });

    expect(retired.map((r) => r.runId).sort()).toEqual(["y-paused", "y-queued", "y-running"]);
    for (const id of ["y-queued", "y-running", "y-paused"]) {
      const r = (await db.runs.getRun(id))!;
      expect(r.status).toBe("failed");
      expect(r.context).toMatchObject({ error: YAML_RETIRED_ERROR });
    }
    expect((await db.runs.getRun("y-done"))?.status).toBe("succeeded");
    expect((await db.runs.getRun("d-running"))?.status).toBe("running");
    expect((await db.approvals.listForWorkflow("y-paused"))[0]).toMatchObject({ status: "rejected", respondedBy: "lastlight" });
    expect(posts.map(([id]) => id).sort()).toEqual(["y-paused", "y-queued", "y-running"]);
    expect(posts[0]![1]).toContain("Start it again");
    expect(posts[0]![1]).toContain("https://ll.example/admin/");

    // A second boot has nothing left to do.
    expect(await retireYamlRuns(db, { post: async () => void posts.push(["again", ""]) })).toEqual([]);
    expect(posts).toHaveLength(3);
  });

  it("a failed post does not undo the stop", async () => {
    await row("y-1", "running");
    const retired = await retireYamlRuns(db, { post: async () => { throw new Error("github down"); } });
    expect(retired).toHaveLength(1);
    expect((await db.runs.getRun("y-1"))?.status).toBe("failed");
  });

  it("the notice names the workflow and links the run when there is a public URL", () => {
    expect(yamlRetiredNotice("build", "https://x/admin/?run=1")).toMatch(/^This `build` run was stopped: .*\[Run details\]\(https:\/\/x\/admin\/\?run=1\)/);
    expect(yamlRetiredNotice("build")).not.toContain("Run details");
  });
});
