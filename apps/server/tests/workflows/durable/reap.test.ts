/**
 * Reap-on-completion on the durable runtime (`cleanup.sandbox.reapOnCompletion`,
 * issue #106): a succeeded run's per-run workspace is removed when its row
 * finishes; a failed run's, and every per-target workspace, are left for the
 * sweep.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AgentPort } from "lastlight-workflow-engine";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { noopLogger } from "lastlight-workflow-engine";
import { registerRunEngine, resetRunEnginesForTest, type StateDb } from "#src/state/db.js";
import type { WorkflowRun } from "#src/state/workflow-run-store.js";
import { createAdmissionController } from "#src/workflows/admission.js";
import { DURABLE_ENGINE } from "#src/workflows/durable/bridge.js";
import { bootDurable } from "#src/workflows/durable/boot.js";
import { reapSucceededRunWorkspace } from "#src/workflows/durable/reap.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { makeTestDb } from "../../helpers/state-db.js";

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "ll-reap-"));
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

/** A workspace with a file in it, as a run's pre-clone leaves one. */
function workspace(taskId: string): string {
  const dir = join(stateDir, "sandboxes", taskId);
  mkdirSync(join(dir, "repo"), { recursive: true });
  writeFileSync(join(dir, "repo", "README.md"), "x");
  return dir;
}

const run = (over: Partial<WorkflowRun> = {}): WorkflowRun =>
  ({ id: "wr-1", workflowName: "triage", status: "succeeded", context: { taskId: "r-1-triage-abc" }, ...over }) as WorkflowRun;
const perRun = { policy: { gitAccess: "read", workspace: "per-run" } } as const;
const opts = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  stateDir,
  isLive: () => false,
  log: noopLogger,
  ...over,
});

describe("reapSucceededRunWorkspace", () => {
  it("removes a succeeded per-run workspace and collects its artifact namespace", async () => {
    const dir = workspace("r-1-triage-abc");
    const gced: string[] = [];
    expect(await reapSucceededRunWorkspace(run(), perRun, opts({ gc: async (t: string) => void gced.push(t) }))).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(gced).toEqual(["r-1-triage-abc"]);
  });

  it.each([
    ["a failed run", run({ status: "failed" }), perRun, {}],
    ["a per-target-reuse workspace (the warm cache)", run(), { policy: { gitAccess: "read", workspace: "per-target-reuse" } }, {}],
    ["a per-target-recreate workspace", run(), { policy: { gitAccess: "repo-write", workspace: "per-target-recreate" } }, {}],
    ["reapOnCompletion: false", run(), perRun, { enabled: false }],
    ["a workspace a container still holds", run(), perRun, { isLive: () => true }],
  ] as const)("keeps %s", async (_what, r, def, over) => {
    const dir = workspace("r-1-triage-abc");
    expect(await reapSucceededRunWorkspace(r, def as never, opts(over))).toBe(false);
    expect(existsSync(dir)).toBe(true);
  });

  it("does nothing for a run with no taskId, or one that escapes the sandboxes root", async () => {
    const outside = join(stateDir, "precious");
    mkdirSync(outside);
    expect(await reapSucceededRunWorkspace(run({ context: {} }), perRun, opts())).toBe(false);
    expect(await reapSucceededRunWorkspace(run({ context: { taskId: "../precious" } }), perRun, opts())).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });
});

describe("bootDurable reaps a succeeded run's workspace when its row finishes", () => {
  const triage = defineWorkflow({
    name: "reap-triage",
    version: "1",
    options: z.object({}),
    policy: { gitAccess: "read", workspace: "per-run" },
    async run(ctx) {
      const r = await ctx.bash("triage", "make check");
      return { success: r.success, summary: r.output };
    },
  });

  let db: StateDb;
  afterEach(async () => {
    await db.close();
    resetRunEnginesForTest();
  });

  it("removes the succeeded run's workspace and keeps the failed run's", async () => {
    db = await makeTestDb();
    let outcome = "ok";
    const boot = bootDurable({
      db,
      config: { blobStore: { adapter: "local", root: null }, retentionDays: 30, gateTimeoutHours: null },
      executorConfig: { sandbox: "none", stateDir },
      blobs: new MemoryBlobStore(),
      definitions: [triage],
      transport: { github: null as never, slackConnector: null, db, feedbackEnabled: false },
      // The run's one command passes or fails as the test says.
      agent: {
        runAgent: async () => ({ success: true, output: "", turns: 1, durationMs: 1 }),
        runCommand: async () => ({ success: outcome === "ok", output: outcome, turns: 0, durationMs: 1 }),
      } satisfies AgentPort,
      isWorkspaceLive: () => false,
      engine: { leaseDurationMs: 2_000, cancelPollMs: 50 },
    });
    const admission = createAdmissionController({ db, transports: {} as never, maxWorkflows: 1, maxQueueWaitMs: 3_600_000, durable: boot.admission });
    boot.setAdmitNext(() => admission.admitNext());
    const finished = async (id: string) => {
      for (;;) {
        await boot.bridge.settled();
        const status = (await db.runs.getRun(id))?.status;
        if (status === "succeeded" || status === "failed") return status;
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    try {
      await boot.start();
      const enqueue = (id: string, taskId: string) =>
        boot.enqueue({ id, workflow: "reap-triage", triggerId: "o/r#1", owner: "o", repo: "r", issueNumber: 1, vars: { owner: "o", repo: "r", taskId }, context: { taskId } });

      const ok = workspace("r-1-reap-triage-ok");
      await enqueue("wr-ok", "r-1-reap-triage-ok");
      expect(await finished("wr-ok")).toBe("succeeded");
      expect(existsSync(ok)).toBe(false);

      outcome = "fail";
      const bad = workspace("r-1-reap-triage-bad");
      await enqueue("wr-bad", "r-1-reap-triage-bad");
      expect(await finished("wr-bad")).toBe("failed");
      expect(existsSync(bad)).toBe(true);
    } finally {
      await boot.stop();
      registerRunEngine(DURABLE_ENGINE);
    }
  });
});
