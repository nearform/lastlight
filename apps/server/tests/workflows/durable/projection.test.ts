/**
 * The `executions` projection (#435 Phase 1 PR 3, slice 3b): one row per turn
 * or command a durable step really ran, on a real state DB, driven through
 * the runtime on the OpenWorkflow adapter (SQLite leg).
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentPort, ExecutionResult } from "lastlight-workflow-engine";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { StateDb } from "#src/state/db.js";
import { OpenWorkflowEngine } from "#src/workflows/durable/engine/index.js";
import { executionsProjection } from "#src/workflows/durable/projection.js";
import { DurableRuntime } from "#src/workflows/durable/runtime.js";
import { createWorkflowServices } from "#src/workflows/durable/services.js";
import { createAdminRoutes } from "#src/admin/routes.js";
import type { SessionSource } from "#src/admin/sessions.js";
import { LEGS } from "./support/legs.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const noopLog = { debug() {}, info() {}, warn() {}, error() {} } as never;

const twoSteps = defineWorkflow({
  name: "proj-test",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run(ctx) {
    const a = await ctx.agent("plan", { prompt: "prompts/plan.md", model: "openai/test-model" });
    const b = await ctx.bash("gate", "true");
    return { success: a.success && b.success, summary: "done" };
  },
});

/** An executor that reports a session id mid-turn and a priced result. */
const fakeAgent: AgentPort = {
  async runAgent(_prompt, _config, opts) {
    opts.onSessionId?.("sess-plan", "projects/-x/sess-plan.jsonl");
    return { success: true, output: "planned", turns: 3, durationMs: 40, costUsd: 0.25, inputTokens: 100, outputTokens: 20, stopReason: "completed" };
  },
  async runCommand() {
    return { success: false, output: "", error: "exit 1", turns: 0, durationMs: 5, stopReason: "error_exit_1" };
  },
};

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function runOnce(db: StateDb, runId: string, closeDb: boolean): Promise<void> {
  const engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
  const runtime = new DurableRuntime(engine, (def, run) =>
    createWorkflowServices(
      {
        def,
        config: { sandbox: "none" },
        assets: { loadPromptTemplate: () => "Plan it", resolveSkillPaths: () => [] },
        agent: fakeAgent,
        store: db,
      },
      run,
    ),
  );
  runtime.register(twoSteps);
  cleanup = async () => {
    await engine.stop();
    if (closeDb) await db.close();
  };
  const { engineRunId } = await runtime.start("proj-test", { runId, vars: { owner: "acme", repo: "widgets" } });
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
    const snap = await engine.snapshot(engineRunId);
    if (snap && snap.status !== "running" && snap.status !== "pending") return;
    await engine.tick();
    await sleep(10);
  }
  throw new Error("run did not settle");
}

const noSessions = {
  listSessionIds: async () => [],
  exists: async () => false,
  getSessionMeta: async () => null,
  read: async () => [],
  getFilePath: async () => null,
  normalizeRawLine: () => [],
} as unknown as SessionSource;

for (const leg of LEGS) describe(`executions projection on ${leg.name}`, () => {
  // PGlite's instance is shared by the file and reset per test: never close it.
  const closeDb = leg.name === "sqlite";
  it("writes one row per step that ran (none on replay), linked to the run, with session, cost and outcome", async () => {
    const db = await leg.open();
    await db.runs.createRun({
      id: "wr-p1",
      workflowName: "proj-test",
      triggerId: "acme/widgets#4",
      owner: "acme",
      repo: "widgets",
      issueNumber: 4,
      currentPhase: "start",
      status: "running",
      startedAt: new Date().toISOString(),
    } as never);
    await runOnce(db, "wr-p1", closeDb);

    const rows = await db.executions.getExecutionsForWorkflowRun("wr-p1", "acme/widgets#4", "proj-test");
    // The workflow function re-executes after each step; only real executions project.
    expect(rows.map((r) => r.skill).sort()).toEqual(["proj-test:gate", "proj-test:plan"]);
    const plan = rows.find((r) => r.skill === "proj-test:plan")!;
    expect(plan).toMatchObject({
      success: true,
      sessionId: "sess-plan",
      costUsd: 0.25,
      model: "openai/test-model",
      triggerId: "acme/widgets#4",
      workflowRunId: "wr-p1",
    });
    expect(plan.finishedAt).toBeTruthy();
    const gate = rows.find((r) => r.skill === "proj-test:gate")!;
    expect(gate).toMatchObject({ success: false, error: "exit 1", stopReason: "error_exit_1" });

    const run = await db.runs.getRun("wr-p1");
    expect(run?.phaseHistory.map((p) => [p.phase, p.success])).toEqual([
      ["plan", true],
      ["gate", false],
    ]);

    // The dashboard's run panel reads the same rows through the admin route.
    const app = createAdminRoutes(db, noSessions, noSessions, {
      stateDir: "/tmp",
      sessionsDir: "/tmp/sessions",
      adminPassword: "",
      adminSecret: "test-secret",
      authDisabled: true,
    });
    const res = await app.fetch(new Request("http://localhost/workflow-runs/wr-p1/executions"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { executions: Array<{ phase: string; sessionId?: string; costUsd?: number; success?: boolean }> };
    expect(body.executions.map((e) => [e.phase, e.success]).sort()).toEqual([
      ["gate", false],
      ["plan", true],
    ]);
    expect(body.executions.find((e) => e.phase === "plan")).toMatchObject({ sessionId: "sess-plan", costUsd: 0.25 });
  });

  it("projects nothing for a run with no workflow_runs row, and never fails the step", async () => {
    const db = await leg.open();
    await runOnce(db, "wr-missing", closeDb);
    expect(await db.executions.getExecutionsForWorkflowRun("wr-missing", "", "proj-test")).toEqual([]);
  });
});

describe("executionsProjection", () => {
  const result: ExecutionResult = { success: true, output: "", turns: 1, durationMs: 1 };

  /** A store that records calls; `getRun` resolves a binding. */
  function recordingStore(opts: { failStart?: boolean; verbose?: boolean } = {}) {
    const calls: string[] = [];
    const store = {
      runs: {
        getRun: async () => ({ triggerId: "t#1", owner: "o", repo: "r" }),
        appendPhase: async (_id: string, phase: string) => void calls.push(`phase:${phase}`),
      },
      executions: {
        markStaleAsFailed: async () => 0,
        recordStart: async (row: { skill: string }) => {
          if (opts.failStart) throw new Error("db down");
          calls.push(`start:${row.skill}`);
        },
        recordSessionId: async (_id: string, sid: string) => void calls.push(`session:${sid}`),
        recordFinish: async (_id: string, f: { success: boolean; stopReason?: string }) =>
          void calls.push(opts.verbose ? `finish:${f.success}:${f.stopReason}` : "finish"),
        recordOutputText: async (_id: string, text: string) => void calls.push(`output:${text}`),
      },
    };
    return { store: store as never, calls };
  }

  it("projects a session handle's turns, and passes the caller's onSessionId through", async () => {
    const { store, calls } = recordingStore();
    const p = executionsProjection({ store, runId: "wr-1", workflowName: "w", log: noopLog });
    const seen: string[] = [];
    const handle = p.session({
      runAgent: async (_prompt, _config, turn) => {
        turn.onSessionId?.("s-1");
        return result;
      },
      runCommand: async () => result,
      close: async () => {},
    });
    await handle.runAgent("x", { telemetry: { phaseName: "sites:api" } }, { onSessionId: (id) => seen.push(id) });
    expect(seen).toEqual(["s-1"]);
    expect(calls).toEqual(["start:w:sites:api", "session:s-1", "finish", "phase:sites:api"]);
  });

  it("a failing store write is logged, never thrown, and the turn's result is returned", async () => {
    const { store, calls } = recordingStore({ failStart: true });
    const p = executionsProjection({ store, runId: "wr-1", workflowName: "w", log: noopLog });
    const port = p.port({ runAgent: async () => result, runCommand: async () => result });
    await expect(port.runAgent("x", { telemetry: { phaseName: "a" } }, {})).resolves.toBe(result);
    expect(calls).toEqual([]);
  });

  it("closes the row when the executor throws, then rethrows", async () => {
    const { store, calls } = recordingStore();
    const p = executionsProjection({ store, runId: "wr-1", workflowName: "w", log: noopLog });
    const port = p.port({
      runAgent: async () => Promise.reject(new Error("boom")),
      runCommand: async () => result,
    });
    await expect(port.runAgent("x", { telemetry: { phaseName: "a" } }, {})).rejects.toThrow("boom");
    expect(calls).toEqual(["start:w:a", "finish", "phase:a"]);
  });

  it("a condition check (`conditionCheck`) is the YAML `_check` row: it RAN, the verdict as stop reason, the command and output recorded, no phase entry", async () => {
    const { store, calls } = recordingStore({ verbose: true });
    const p = executionsProjection({ store, runId: "wr-1", workflowName: "pr-fix", log: noopLog });
    const red = { success: false, output: "1 failing", turns: 0, durationMs: 3, stopReason: "error_exit_1" };
    const port = p.port({ runAgent: async () => result, runCommand: async () => red });
    const config = { telemetry: { phaseName: "fix_iter_1_check", conditionCheck: true } };
    await expect(port.runCommand({ kind: "bash", command: "bash gate.sh" }, config, {})).resolves.toBe(red);
    const green = executionsProjection({ store, runId: "wr-1", workflowName: "pr-fix", log: noopLog }).port({
      runAgent: async () => result,
      runCommand: async () => ({ ...red, success: true, output: "ok" }),
    });
    await green.runCommand({ kind: "bash", command: "bash gate.sh" }, { telemetry: { phaseName: "fix_iter_2_check", conditionCheck: true } }, {});
    expect(calls).toEqual([
      "start:pr-fix:fix_iter_1_check",
      "finish:true:condition_not_met",
      "output:$ bash gate.sh\n\n1 failing",
      "start:pr-fix:fix_iter_2_check",
      "finish:true:condition_met",
      "output:$ bash gate.sh\n\nok",
    ]);
  });
});
