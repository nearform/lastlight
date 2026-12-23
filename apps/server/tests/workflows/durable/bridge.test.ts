/**
 * The run lifecycle bridge (#435 Phase 1 PR 3, slice 4a): the real admission
 * controller, the real state store and the OpenWorkflow adapter,
 * driven through a queue, an approval gate, a capacity park, completion, a
 * rejection and a cancel, on every database leg (SQLite, PGlite, and real
 * Postgres with PG_INTEGRATION=1). The engine is driven by `tick()`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentPort } from "lastlight-workflow-engine";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { registerRunEngine, resetRunEnginesForTest, type StateDb } from "#src/state/db.js";
import { createAdmissionController } from "#src/workflows/admission.js";
import { DURABLE_ENGINE, DurableBridge, gateFallbackNote } from "#src/workflows/durable/bridge.js";
import { OpenWorkflowEngine } from "#src/workflows/durable/engine/index.js";
import { DurableRuntime } from "#src/workflows/durable/runtime.js";
import { createWorkflowServices } from "#src/workflows/durable/services.js";
import { sweepRetiredVersions } from "#src/workflows/durable/retired-versions.js";
import { durableRunPoster } from "#src/workflows/durable/notify.js";
import { bootDurable } from "#src/workflows/durable/boot.js";
import { closedTargetGuard, guardTarget } from "#src/workflows/durable/target-guard.js";
import { ApprovalNotPendingError } from "#src/state/db.js";
import { installWebhookObservers } from "#src/notify/webhook/emitter.js";
import { installReviewCheckObserver, openAndBindReviewCheck, readReviewCheck } from "#src/engine/review-check.js";
import { LEGS } from "./support/legs.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { sql } from "drizzle-orm";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdminRoutes } from "#src/admin/routes.js";
import type { SessionSource } from "#src/admin/sessions.js";
import { clearGraphCacheForTest } from "#src/workflows/durable/graph-catalog.js";
import { run as runSql } from "#src/state/dialect.js";

const noSessions = {
  listSessionIds: async () => [],
  exists: async () => false,
  getSessionMeta: async () => null,
  read: async () => [],
  getFilePath: async () => null,
  normalizeRawLine: () => [],
} as unknown as SessionSource;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What a `lanes` step's first attempt hits (a resume always succeeds). */
let laneStop: "usage_limit" | "error_quota" = "usage_limit";

const agent: AgentPort = {
  async runAgent(_prompt, config) {
    const step = config.telemetry?.phaseName ?? "";
    if (step.startsWith("lane_") && !step.includes(":resume:")) {
      return { success: false, output: "", turns: 0, durationMs: 1, stopReason: laneStop };
    }
    return { success: true, output: step.startsWith("lane_") ? step : "built", turns: 1, durationMs: 1 };
  },
  async runCommand() {
    return { success: true, output: "", turns: 0, durationMs: 1 };
  },
};

const gated = defineWorkflow({
  name: "gated",
  version: "1",
  options: z.object({ label: z.string().default("x") }),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run(ctx) {
    await ctx.step("prepare", async () => "ready");
    const d = await ctx.approval("plan", { summary: "approve the plan?", message: "review {{approvalId}}" });
    if (!d.approved) return { success: false, summary: `rejected: ${d.reason ?? "no reason"}` };
    await ctx.admit("capacity");
    const r = await ctx.agent("build", { prompt: "p.md" });
    return { success: r.success, summary: `${ctx.options.label}:${r.output}` };
  },
});

/** Two parallel lanes whose turns both hit backpressure at once, so both park in one execution. */
const lanes = defineWorkflow({
  name: "lanes",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run(ctx) {
    const out = await ctx.parallel(["a", "b"], { max: 2 }, async (id) => (await ctx.agent(`lane_${id}`, { prompt: "p.md" })).output);
    return { success: true, summary: out.join(",") };
  },
});

/** Explore's shape: a Socratic loop of reply gates, each answer feeding the next question. */
const socratic = defineWorkflow({
  name: "socratic",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run(ctx) {
    const answers: string[] = [];
    for (const q of ["q1", "q2"]) {
      const d = await ctx.approval(q, { kind: "reply", summary: `question ${q}`, message: `${q}? {{approvalId}}` });
      answers.push(d.reply ?? "");
    }
    return { success: true, summary: answers.join(" | ") };
  },
});

/** A PR-scoped `gated`: its agent turn acts on PR `prNumber`. */
const prGated = defineWorkflow({
  name: "pr-gated",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run", prScoped: true },
  async run(ctx) {
    const d = await ctx.approval("plan", { summary: "approve the fix?", message: "review {{approvalId}}" });
    if (!d.approved) return { success: false, summary: "rejected" };
    const r = await ctx.agent("fix", { prompt: "p.md" });
    return { success: r.success, summary: r.output };
  },
});
/** What GitHub says about the PR (`target-guard.ts`), and the agent turns that started. */
let prState: { state: string; merged: boolean };
let agentTurns = 0;

let db: StateDb;
let engine: OpenWorkflowEngine;
let bridge: DurableBridge;
let admission: ReturnType<typeof createAdmissionController>;
let blobs: MemoryBlobStore;
const posted: string[] = [];
/** Drop the runtime's end-of-execution callbacks, as a crash would. */
let dropSettle = false;



/** Tick the engine and let the bridge settle until `done` holds. */
async function drive(done: () => Promise<boolean>, what: string): Promise<void> {
  for (const deadline = Date.now() + 15_000; ; ) {
    await bridge.settled();
    if (await done()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await engine.tick();
    await sleep(15);
  }
}
const status = async (id: string) => (await db.runs.getRun(id))?.status;
const pendingApproval = async (id: string) => (await db.approvals.listForWorkflow(id)).find((a) => a.status === "pending");

async function enqueue(id: string, label?: string) {
  await bridge.enqueue({
    id,
    workflow: "gated",
    triggerId: "o/r#1",
    owner: "o",
    repo: "r",
    issueNumber: 1,
    vars: { owner: "o", repo: "r" },
    optionLayers: label ? [{ label }] : [],
  });
}

for (const leg of LEGS) describe(`DurableBridge on ${leg.name}`, () => {
  beforeEach(async () => {
    registerRunEngine(DURABLE_ENGINE);
    db = await leg.open();
    engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
    const runtime: DurableRuntime = new DurableRuntime(
      engine,
      (def, run) => ({
        ...guardTarget(
          createWorkflowServices(
            {
              def,
              config: { sandbox: "none" },
              assets: { loadPromptTemplate: () => "go", resolveSkillPaths: () => [] },
              agent: { ...agent, runAgent: (...a) => (agentTurns++, agent.runAgent(...a)) },
              store: db,
            },
            run,
          ),
          closedTargetGuard(
            {
              db,
              github: { getPullRequest: async () => prState as never },
              post: (r, m) => bridge.post(r, m),
              log: { info() {}, warn() {}, error() {}, debug() {} } as never,
            },
            def.policy.prScoped === true,
          ),
          run,
        ),
        ...bridge.services(),
      }),
      { store: db, onExecutionEnd: (e) => (dropSettle ? undefined : bridge.onExecutionEnd(e)) },
    );
    runtime.register(gated);
    runtime.register(socratic);
    runtime.register(prGated);
    runtime.register(lanes);
    blobs = new MemoryBlobStore();
    bridge = new DurableBridge(db, runtime, { blobs });
    admission = createAdmissionController({
      db,
      transports: {} as never,
      maxWorkflows: 2,
      maxQueueWaitMs: 3_600_000,
      durable: { engine: DURABLE_ENGINE, dispatch: (run) => bridge.dispatch(run) },
    });
    bridge.kick = () => admission.admitNext();
    bridge.post = async (_run, message) => void posted.push(message);
    posted.length = 0;
    dropSettle = false;
    prState = { state: "open", merged: false };
    agentTurns = 0;
    laneStop = "usage_limit";
  });

  afterEach(async () => {
    await bridge.settled();
    await engine.stop();
    if (leg.name === "sqlite") await db.close();
    resetRunEnginesForTest();
  });

  describe("a gate's message must reach someone (#635)", () => {
    const parked = async (id: string) => {
      await enqueue(id, "L");
      await drive(async () => (await status(id)) === "paused" && !!(await pendingApproval(id)), "the gate to park the run");
      return (await pendingApproval(id))!;
    };

    it("retries a failed post, and records nothing once it lands", async () => {
      bridge.gateRetryDelaysMs = [0, 0];
      let calls = 0;
      bridge.post = async (_run, message) => {
        calls += 1;
        if (calls < 3) throw new Error("502 Bad Gateway");
        posted.push(message);
      };
      const approval = await parked("wr-g1");
      // The run is paused before its message goes out: wait for the post.
      await drive(async () => posted.length === 1, "the retried post to land");
      expect(calls).toBe(3);
      expect(posted).toEqual([`review ${approval.id}`]);
      expect(approval.messageError).toBeUndefined();
    });

    it("out of retries: a short plain note pointing at the run, the failure on the gate, the run still waiting", async () => {
      bridge.gateRetryDelaysMs = [0, 0];
      let attempts = 0;
      bridge.post = async (_run, message) => {
        if (message.startsWith("review ")) {
          attempts += 1;
          throw new Error("400 INVALID_INPUT");
        }
        posted.push(message);
      };
      const gate = await parked("wr-g2");
      await drive(async () => !!(await db.approvals.getById(gate.id))?.messageError, "the failure to be recorded");
      const approval = (await db.approvals.getById(gate.id))!;
      expect(attempts).toBe(3);
      expect(posted).toEqual([gateFallbackNote({ id: "wr-g2", workflowName: "gated" }, "approve")]);
      expect(posted[0]).toContain("the Last Light dashboard");
      expect(approval.messageError).toBe("The message couldn't be posted: 400 INVALID_INPUT (a short note pointing here was posted instead)");
      expect(await status("wr-g2")).toBe("paused");
    });

    it("stops once the gate is answered: no more attempts, no fallback, nothing recorded", async () => {
      bridge.gateRetryDelaysMs = [0, 0];
      let attempts = 0;
      bridge.post = async (_run, message) => {
        if (message.startsWith("review ")) {
          attempts += 1;
          // Answered from the dashboard while the message was failing.
          await bridge.decide(message.slice("review ".length), true, "bob");
          throw new Error("504 Gateway Timeout");
        }
        posted.push(message);
      };
      await enqueue("wr-g4", "L");
      await drive(async () => attempts > 0, "the first attempt");
      await bridge.settled();
      const [gate] = await db.approvals.listForWorkflow("wr-g4");
      expect(attempts).toBe(1);
      expect(posted).toEqual([]);
      expect(gate).toMatchObject({ status: "approved" });
      expect(gate!.messageError).toBeUndefined();
    });

    it("retries in the background: the gate's step finishes after the first attempt, and an answer stops the retry", async () => {
      bridge.gateRetryDelaysMs = [5_000];
      let attempts = 0;
      bridge.post = async (_run, message) => {
        if (message.startsWith("review ")) attempts += 1;
        throw new Error("502 Bad Gateway");
      };
      await enqueue("wr-g5", "L");
      // Polled without waiting on the bridge's background work (`drive` does),
      // which is the point: the run parks while the retry is still waiting.
      let approval: Awaited<ReturnType<typeof pendingApproval>>;
      for (const deadline = Date.now() + 4_000; !(approval = (await status("wr-g5")) === "paused" ? await pendingApproval("wr-g5") : undefined); ) {
        if (Date.now() > deadline) throw new Error("the run didn't park before the retry");
        await engine.tick();
        await sleep(15);
      }
      // The first attempt ran inside the step; the retry waits in the background.
      expect(attempts).toBe(1);
      await bridge.decide(approval!.id, false, "bob", "not now");
      await bridge.settled();
      // Answered meanwhile: no retry, no fallback, nothing recorded.
      expect(attempts).toBe(1);
      expect((await db.approvals.getById(approval!.id))!.messageError).toBeUndefined();
    }, 30_000);

    it("a retried request step (a timeout, a crash) finds its gate and posts nothing again", async () => {
      const approval = await parked("wr-g6");
      expect(posted).toEqual([`review ${approval.id}`]);
      // What the engine's retry of `approval:plan:request` calls.
      const again = await bridge.services().approvals!.request({
        runId: "wr-g6",
        gate: "plan",
        kind: "approve",
        summary: "approve the plan?",
        message: (id) => `review ${id}`,
      });
      await bridge.settled();
      expect(again).toEqual({ approvalId: approval.id });
      expect(posted).toEqual([`review ${approval.id}`]);
      expect(await db.approvals.listForWorkflow("wr-g6")).toHaveLength(1);
    });

    it("a message that reached one of the run's surfaces is delivered: no retry (no duplicate where it landed), nothing recorded", async () => {
      bridge.gateRetryDelaysMs = [0, 0];
      const sent: string[] = [];
      // Two surfaces (an issue and a Slack thread, say): one took it, one refused.
      bridge.postNote = async (_run, message) => {
        sent.push(message);
        return { attempted: 2, delivered: 1, errors: [new Error("403 Forbidden")] };
      };
      const approval = await parked("wr-g7");
      await bridge.settled();
      expect(sent).toEqual([`review ${approval.id}`]);
      expect((await db.approvals.getById(approval.id))!.messageError).toBeUndefined();
    });

    it("says so when the fallback fails too", async () => {
      bridge.gateRetryDelaysMs = [];
      bridge.post = async () => {
        throw new Error("401 Unauthorized");
      };
      const gate = await parked("wr-g3");
      await drive(async () => !!(await db.approvals.getById(gate.id))?.messageError, "the failure to be recorded");
      const approval = (await db.approvals.getById(gate.id))!;
      expect(approval.messageError).toBe("The message couldn't be posted: 401 Unauthorized (a short fallback note failed too)");
      // Still answerable from the dashboard.
      expect(await bridge.decide(approval.id, true, "bob")).toMatchObject({ requeued: true });
    });
  });

  it("the fallback note names the run's page when the dashboard has a public URL, and asks a reply gate's person to reply", () => {
    const run = { id: "wr-9", workflowName: "explore" };
    expect(gateFallbackNote(run, "reply", "https://ll.example.com/")).toBe(
      "I need your answer to carry on with explore, but couldn't post my question here. You can read it in the run's transcript on the run's page: https://ll.example.com/admin/?run=wr-9&tab=runs&wf=explore. Then reply here.",
    );
    expect(gateFallbackNote(run, "approve", "https://ll.example.com")).toBe(
      "explore is waiting for approval, but I couldn't post the request here. You can approve or reject it on the run's page: https://ll.example.com/admin/?run=wr-9&tab=runs&wf=explore.",
    );
  });

  it("queues, admits, parks at a gate, resumes on approval, parks for capacity, and succeeds", async () => {
    await enqueue("wr-1", "L");
    await drive(async () => !!(await db.runs.getRun("wr-1"))?.durableRunId, "admission to start the engine run");
    const row = await db.runs.getRun("wr-1");
    expect(row).toMatchObject({ engine: DURABLE_ENGINE });
    expect(row?.engineVersion).toMatch(/^openworkflow@\d/);

    await drive(async () => (await status("wr-1")) === "paused" && !!(await pendingApproval("wr-1")), "the gate to park the run");
    const approval = (await pendingApproval("wr-1"))!;
    expect(approval.gate).toBe("plan");
    expect(posted).toEqual([`review ${approval.id}`]);
    // A parked durable run still holds its trigger's run lock, as a paused YAML run does.
    expect((await db.runs.activeForTrigger(["gated"], "o/r#1"))?.id).toBe("wr-1");

    // Offered to admission before `decide` returns: a free slot, so admitted at once.
    expect(await bridge.decide(approval.id, true, "bob")).toEqual({ requeued: true, resumed: true });
    // Admission re-admits it and delivers the decision; it then parks for capacity and is re-admitted again.
    await drive(async () => (await status("wr-1")) === "succeeded", "the run to finish");
    const done = await db.runs.getRun("wr-1");
    expect(done?.wakeSignal).toBeFalsy();
    expect(await db.runs.activeForTrigger(["gated"], "o/r#1")).toBeNull();
    const rows = await db.executions.getExecutionsForWorkflowRun("wr-1", "o/r#1", "gated");
    expect(rows.map((r) => r.skill)).toEqual(["gated:build"]);
    const snap = await engine.snapshot(done!.durableRunId!);
    expect(snap?.output).toMatchObject({ success: true, summary: "L:built" });
  });

  for (const stop of ["usage_limit", "error_quota"] as const) {
    it(`two parallel lanes that both park for ${stop} in one execution both resume, and the run completes`, async () => {
      laneStop = stop;
      const id = `wr-lanes-${stop}`;
      await bridge.enqueue({ id, workflow: "lanes", triggerId: "o/r#9", owner: "o", repo: "r", issueNumber: 9, vars: { owner: "o", repo: "r" }, optionLayers: [] });
      // Both lanes parked: the run gave its slot back and both waits exist.
      await drive(async () => {
        const row = await db.runs.getRun(id);
        if (row?.status !== "queued" || !row.durableRunId) return false;
        const waits = (await engine.listSteps(row.durableRunId)).filter((a) => a.kind === "signal-wait" && a.status === "running");
        return waits.length === 2;
      }, "both lanes to park");
      // The wait is over (the reset / the backoff elapsed): admission may take it.
      await runSql(db.client, sql`UPDATE workflow_runs SET not_before = NULL WHERE id = ${id}`);
      await admission.admitNext();
      await drive(async () => (await status(id)) === "succeeded", "both lanes to resume and the run to finish");
      const snap = await engine.snapshot((await db.runs.getRun(id))!.durableRunId!);
      expect(snap?.output).toMatchObject({ success: true, summary: "lane_a:resume:1,lane_b:resume:1" });
      // The second lane's joined wake was delivered and taken: nothing is still owed.
      expect(((await db.runs.getRun(id))?.scratch as { owedWakes?: string[] } | undefined)?.owedWakes ?? []).toEqual([]);
    });
  }

  it("the admin run-graph route draws a parked run: its version, its steps named as graph nodes, parked", async () => {
    const graphsDir = mkdtempSync(join(tmpdir(), "ll-graphs-"));
    const node = (id: string, kind: string, label: string) => ({
      id,
      type: "step",
      kind,
      label,
      name: { type: "literal", text: label, patterns: [label] },
      span: { file: "gated.ts", line: 1, column: 1, endLine: 1, endColumn: 1 },
    });
    writeFileSync(
      join(graphsDir, "gated@1.json"),
      JSON.stringify({
        schemaVersion: 1,
        diagnostics: [],
        workflows: [
          {
            name: "gated",
            version: "1",
            file: "gated.ts",
            graph: {
              nodes: [node("n1", "step", "prepare"), node("n2", "approval", "approval:plan"), node("n3", "admit", "admit:capacity"), node("n4", "agent", "build")],
              edges: [],
              subgraphs: [],
            },
            stats: { steps: 4 },
          },
        ],
      }),
    );
    clearGraphCacheForTest();
    await enqueue("wr-g1");
    await drive(async () => (await status("wr-g1")) === "paused" && !!(await pendingApproval("wr-g1")), "the gate");
    const app = createAdminRoutes(db, noSessions, noSessions, {
      stateDir: "/tmp",
      sessionsDir: "/tmp/sessions",
      adminPassword: "",
      adminSecret: "s",
      authDisabled: true,
      durableGraphs: {
        engine: DURABLE_ENGINE,
        definitions: () => [gated, socratic],
        graphsDir,
        run: async (id) => {
          const snap = await engine.snapshot(id);
          return snap ? { status: snap.status, version: snap.version, attempts: await engine.listSteps(id) } : undefined;
        },
      },
    });
    const res = await app.fetch(new Request("http://localhost/workflow-runs/wr-g1/graph"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      engine: string;
      version: string;
      graph: { workflows: { name: string }[] } | null;
      attempts: { stepName: string; recordedName: string }[];
      run: { status: string };
    };
    expect(body.engine).toBe(DURABLE_ENGINE);
    expect(body.version).toBe("1");
    expect(body.graph?.workflows[0]?.name).toBe("gated");
    expect(body.run.status).toBe("sleeping");
    const names = body.attempts.map((a) => a.stepName);
    expect(names[0]).toBe("prepare");
    // Every recorded approval step folds onto the one graph node.
    expect(new Set(names.slice(1))).toEqual(new Set(["approval:plan"]));
    expect(body.attempts.map((a) => a.recordedName)).toContain("approval:plan:request");

    // The definition route serves the registered version's document; an unknown name 404s.
    const graphRes = await app.fetch(new Request("http://localhost/workflows/gated/graph"));
    expect(graphRes.status).toBe(200);
    expect(((await graphRes.json()) as { workflows: { version: string }[] }).workflows[0]?.version).toBe("1");
    expect((await app.fetch(new Request("http://localhost/workflows/socratic/graph"))).status).toBe(404);
    expect((await app.fetch(new Request("http://localhost/workflows/nope/graph"))).status).toBe(404);
    rmSync(graphsDir, { recursive: true, force: true });
  });

  it("a rejection reaches the workflow, which decides the run failed", async () => {
    await enqueue("wr-2");
    await drive(async () => !!(await pendingApproval("wr-2")) && (await status("wr-2")) === "paused", "the gate");
    await bridge.decide((await pendingApproval("wr-2"))!.id, false, "bob", "wrong approach");
    await drive(async () => (await status("wr-2")) === "failed", "the run to fail");
    expect((await db.runs.getRun("wr-2"))?.context).toMatchObject({ error: "rejected: wrong approach" });
  });

  it("Retry: a failed run is re-run as a new run from its frozen input, linked both ways, once", async () => {
    await enqueue("wr-r1", "L");
    await drive(async () => !!(await pendingApproval("wr-r1")) && (await status("wr-r1")) === "paused", "the gate");
    await bridge.decide((await pendingApproval("wr-r1"))!.id, false, "bob", "not yet");
    await drive(async () => (await status("wr-r1")) === "failed", "the run to fail");
    const failed = (await db.runs.getRun("wr-r1"))!;

    const retryId = await bridge.retry(failed, "carol");
    expect(retryId).toBeTruthy();
    expect(retryId).not.toBe("wr-r1");
    const retried = (await db.runs.getRun(retryId!))!;
    expect(retried).toMatchObject({
      workflowName: "gated",
      triggerId: "o/r#1",
      engine: DURABLE_ENGINE,
      triggeredBy: "carol",
      triggerActorType: "admin",
    });
    // The same frozen input (the `label` option resolved at the first enqueue);
    // none of the old run's lifecycle (its error).
    expect((retried.context as { durable: unknown }).durable).toEqual((failed.context as { durable: unknown }).durable);
    expect(retried.context).toMatchObject({ retryOf: "wr-r1" });
    expect(retried.context).not.toHaveProperty("error");
    expect((await db.runs.getRun("wr-r1"))?.scratch).toMatchObject({ retriedAs: retryId });

    // A second click on the old run gets the same new run back.
    expect(await bridge.retry((await db.runs.getRun("wr-r1"))!, "carol")).toBe(retryId);

    // The new run starts from the top and runs through on approval.
    await drive(async () => !!(await pendingApproval(retryId!)) && (await status(retryId!)) === "paused", "the retry's gate");
    await bridge.decide((await pendingApproval(retryId!))!.id, true, "bob");
    await drive(async () => (await status(retryId!)) === "succeeded", "the retry to succeed");
    expect((await db.executions.getExecutionsForWorkflowRun(retryId!, "o/r#1", "gated")).map((r) => r.skill)).toEqual(["gated:build"]);
  });

  it("Retry: a row with no stored durable input is not retried", async () => {
    await db.runs.createRun({ id: "wr-yaml", workflowName: "gated", triggerId: "o/r#1", currentPhase: "x", status: "failed", startedAt: new Date().toISOString() });
    expect(await bridge.retry((await db.runs.getRun("wr-yaml"))!, "carol")).toBeNull();
  });

  it("refuses invalid options before the run takes a slot", async () => {
    await expect(
      bridge.enqueue({ id: "wr-3", workflow: "gated", triggerId: "t", vars: {}, optionLayers: [{ label: 7 }] }),
    ).rejects.toThrow();
    expect(await db.runs.getRun("wr-3")).toBeNull();
  });

  it("records who started the run on its row, as a YAML row does (#205)", async () => {
    await bridge.enqueue({
      id: "wr-21",
      workflow: "gated",
      triggerId: "jira:acme.atlassian.net:KAN-1",
      owner: "o",
      repo: "r",
      triggeredBy: "Alice Example",
      triggerActorType: "jira",
      vars: { owner: "o", repo: "r" },
      optionLayers: [],
    });
    const row = (await db.runs.getRun("wr-21"))!;
    expect(row.triggeredBy).toBe("Alice Example");
    expect(row.triggerActorType).toBe("jira");
    await db.runs.cancelRun("wr-21");
  });

  it("cancelling the row cancels the engine run", async () => {
    await enqueue("wr-4");
    await drive(async () => !!(await pendingApproval("wr-4")), "the gate");
    const engineRunId = (await db.runs.getRun("wr-4"))!.durableRunId!;
    expect(await db.runs.cancelRun("wr-4")).toBe(true);
    await drive(async () => (await engine.snapshot(engineRunId))?.status === "cancelled", "the engine run to cancel");
  });

  it("a reply gate loop: each reply reaches the workflow through the gate the dispatcher looks up", async () => {
    await bridge.enqueue({ id: "wr-20", workflow: "socratic", triggerId: "o/r#2", owner: "o", repo: "r", issueNumber: 2, vars: { owner: "o", repo: "r" }, optionLayers: [] });
    for (const [gate, answer] of [["q1", "use postgres"], ["q2", "ship it"]] as const) {
      // The dispatcher's explore-reply lookup.
      let pending: Awaited<ReturnType<typeof db.approvals.getPendingForWorkflow>> = null;
      await drive(async () => {
        pending = await db.approvals.getPendingForWorkflow("wr-20");
        return pending?.gate === gate && (await status("wr-20")) === "paused";
      }, `reply gate ${gate}`);
      expect(pending).toMatchObject({ kind: "reply", gate });
      expect(await bridge.reply(pending!.id, answer, "alice")).toEqual({ requeued: true });
      await expect(bridge.reply(pending!.id, "again", "alice")).rejects.toBeInstanceOf(ApprovalNotPendingError);
    }
    await drive(async () => (await status("wr-20")) === "succeeded", "the loop to finish");
    const snap = await engine.snapshot((await db.runs.getRun("wr-20"))!.durableRunId!);
    expect(snap?.output).toMatchObject({ success: true, summary: "use postgres | ship it" });
    expect((await db.approvals.listForWorkflow("wr-20")).map((a) => [a.gate, a.status, a.response])).toEqual([
      ["q1", "approved", "use postgres"],
      ["q2", "approved", "ship it"],
    ]);
  });

  it("a PR-scoped run whose PR merged while it waited is cancelled before its next turn, with a note", async () => {
    await bridge.enqueue({
      id: "wr-30",
      workflow: "pr-gated",
      triggerId: "o/r#9",
      owner: "o",
      repo: "r",
      issueNumber: 9,
      vars: { owner: "o", repo: "r", prNumber: 9 },
      optionLayers: [],
    });
    await drive(async () => (await status("wr-30")) === "paused" && !!(await pendingApproval("wr-30")), "the gate");
    prState = { state: "closed", merged: true };
    expect(await bridge.decide((await pendingApproval("wr-30"))!.id, true, "alice")).toMatchObject({ requeued: true });
    const engineRunId = (await db.runs.getRun("wr-30"))!.durableRunId!;
    await drive(async () => (await engine.snapshot(engineRunId))?.status === "cancelled", "the engine run to cancel");
    expect(await db.runs.getRun("wr-30")).toMatchObject({ status: "cancelled", context: expect.objectContaining({ error: "PR #9 was merged before the run's next step" }) });
    expect(agentTurns).toBe(0);
    expect(posted).toContain("Stopped: PR #9 was merged, so this pr-gated run did not continue.");
  });

  it("a PR-scoped run whose PR is still open runs its turn", async () => {
    await bridge.enqueue({
      id: "wr-31",
      workflow: "pr-gated",
      triggerId: "o/r#10",
      owner: "o",
      repo: "r",
      issueNumber: 10,
      vars: { owner: "o", repo: "r", prNumber: 10 },
      optionLayers: [],
    });
    await drive(async () => !!(await pendingApproval("wr-31")), "the gate");
    await bridge.decide((await pendingApproval("wr-31"))!.id, true, "alice");
    await drive(async () => (await status("wr-31")) === "succeeded", "the run to finish");
    expect(agentTurns).toBe(1);
  });

  it("cancelling a parked run makes a late approve fail, and nothing resumes", async () => {
    await enqueue("wr-18");
    await drive(async () => !!(await pendingApproval("wr-18")) && (await status("wr-18")) === "paused", "the gate");
    const approval = (await pendingApproval("wr-18"))!;
    const engineRunId = (await db.runs.getRun("wr-18"))!.durableRunId!;
    expect(await db.runs.cancelRun("wr-18")).toBe(true);
    await drive(async () => (await engine.snapshot(engineRunId))?.status === "cancelled", "the engine run to cancel");
    await bridge.settled();
    // The cancel closed the gate.
    expect((await db.approvals.listForWorkflow("wr-18"))[0]).toMatchObject({ status: "rejected", respondedBy: "lastlight", response: "run cancelled" });
    await expect(bridge.decide(approval.id, true, "bob")).rejects.toBeInstanceOf(ApprovalNotPendingError);
    await bridge.settled();
    expect(await status("wr-18")).toBe("cancelled");
    expect((await db.executions.getExecutionsForWorkflowRun("wr-18", "o/r#1", "gated")).map((r) => r.skill)).toEqual([]);
  });

  for (const slot of ["a free slot", "no free slot"] as const) {
    it(`a decision that lands before the run parks is honoured, with ${slot}`, async () => {
      // The approver answers while the gate message is being posted: the gate
      // exists and the row is paused, but the run has not reached its park yet.
      const decided: string[] = [];
      const fillers = ["wr-fill-1", "wr-fill-2"];
      bridge.post = async (_run, message) => {
        // At the cap: the slot the pausing run frees is taken before the decision lands.
        if (slot === "no free slot") {
          for (const id of fillers) {
            await db.runs.createRun({ id, workflowName: "other", triggerId: `t-${id}`, currentPhase: "x", status: "running", startedAt: new Date().toISOString() });
          }
        }
        const id = message.replace(/^review /, "");
        await bridge.decide(id, true, "fast-bob");
        decided.push(id);
      };
      await enqueue("wr-19");
      await drive(async () => decided.length === 1, "the early decision");
      if (slot === "no free slot") {
        // At the cap the decision waits on the queue, never lost.
        await drive(async () => (await status("wr-19")) === "queued", "the row to wait for a slot");
        for (const id of fillers) await db.runs.finishRun(id, "succeeded");
        await admission.admitNext();
      }
      await drive(async () => (await status("wr-19")) === "succeeded", "the run to finish");
      expect((await db.approvals.listForWorkflow("wr-19"))[0]).toMatchObject({ status: "approved", respondedBy: "fast-bob" });
      expect((await db.executions.getExecutionsForWorkflowRun("wr-19", "o/r#1", "gated")).map((r) => r.skill)).toEqual(["gated:build"]);
    });
  }

  it("a decision on a queued run is withheld until admission gives it a slot", async () => {
    await enqueue("wr-5");
    await drive(async () => !!(await pendingApproval("wr-5")) && (await status("wr-5")) === "paused", "the gate");
    const approval = (await pendingApproval("wr-5"))!;
    // No slot: admission cannot re-admit it.
    bridge.kick = async () => {};
    await bridge.decide(approval.id, true, "bob");
    expect(await status("wr-5")).toBe("queued");
    const check = bridge.services().approvals!.decision!;
    expect(await check("wr-5", "plan")).toBeNull();
    expect((await db.runs.getRun("wr-5"))?.wakeSignal).toBeTruthy();
    // Admitted: now the decision is visible (and its wake cleared).
    await db.runs.admitRun("wr-5");
    expect(await check("wr-5", "plan")).toMatchObject({ approved: true, by: "bob" });
    expect((await db.runs.getRun("wr-5"))?.wakeSignal).toBeFalsy();
  });

  describe("sweep", () => {
    it("starts the engine run of a running row that has none (a crash between the admission CAS and the start)", async () => {
      bridge.kick = async () => {};
      await enqueue("wr-6");
      await db.runs.admitRun("wr-6"); // admitted, but nothing dispatched
      expect((await db.runs.getRun("wr-6"))?.durableRunId).toBeFalsy();
      await bridge.sweep();
      expect((await db.runs.getRun("wr-6"))?.durableRunId).toBeTruthy();
      await drive(async () => !!(await pendingApproval("wr-6")), "the run to reach its gate");
    });

    it("re-sends a wake that was owed but never delivered", async () => {
      await enqueue("wr-7");
      await drive(async () => {
        const run = await db.runs.getRun("wr-7");
        return run?.status === "paused" && (await engine.snapshot(run.durableRunId!))?.status === "parked";
      }, "the run to park at its gate");
      bridge.kick = async () => {};
      await bridge.decide((await pendingApproval("wr-7"))!.id, true, "bob");
      await db.runs.admitRun("wr-7"); // re-admitted, wake never delivered
      expect((await db.runs.getRun("wr-7"))?.wakeSignal).toBeTruthy();
      await bridge.sweep();
      bridge.kick = () => admission.admitNext();
      await drive(async () => (await status("wr-7")) === "succeeded", "the run to finish");
    });

    it("finishes a row whose engine run ended while nobody was listening", async () => {
      await enqueue("wr-8");
      await drive(async () => !!(await pendingApproval("wr-8")) && (await status("wr-8")) === "paused", "the gate");
      dropSettle = true;
      await bridge.decide((await pendingApproval("wr-8"))!.id, true, "bob");
      const engineRunId = (await db.runs.getRun("wr-8"))!.durableRunId!;
      await drive(async () => (await engine.snapshot(engineRunId))?.status === "completed", "the engine run to complete");
      expect(await status("wr-8")).toBe("running");
      await bridge.sweep();
      expect(await status("wr-8")).toBe("succeeded");
    });

    it("finishes a run once when the reconciler and the execution's settle both see its engine run end", async () => {
      // The settle after an execution re-reads the engine snapshot for up to
      // ~2 s; the reconciler sweep reads it too. Whichever finishes the row
      // second must not finish it again: once meant a second terminal
      // marker, a second completion ping and a second chat closing line.
      const finishes: string[] = [];
      const terminal: string[] = [];
      bridge.onFinish = async (run, s) => void finishes.push(`${run.id}:${s}`);
      db.runs.addTerminalObserver((run, s) => void (run.id === "wr-21" && terminal.push(s)));
      await enqueue("wr-21");
      await drive(async () => !!(await pendingApproval("wr-21")) && (await status("wr-21")) === "paused", "the gate");
      dropSettle = true;
      await bridge.decide((await pendingApproval("wr-21"))!.id, true, "bob");
      const engineRunId = (await db.runs.getRun("wr-21"))!.durableRunId!;
      await drive(async () => (await engine.snapshot(engineRunId))?.status === "completed", "the engine run to complete");
      await bridge.sweep();
      bridge.onExecutionEnd({ runId: "wr-21", engineRunId });
      await bridge.settled();
      expect(await status("wr-21")).toBe("succeeded");
      expect(finishes).toEqual(["wr-21:succeeded"]);
      expect(terminal).toEqual(["succeeded"]);
    });

    it("settled() waits for a run's finish work, even when asked the instant its row turns terminal", async () => {
      // The row flips terminal before the finish hook (the checklist's final
      // edit, the completion ping) runs, with awaits in between. A caller that
      // sees the terminal row and asks settled() must still get the hook's
      // work: ask from inside finishRun, right after the flip lands.
      let finished = false;
      bridge.onFinish = async () => {
        await sleep(20);
        finished = true;
      };
      const realFinish = db.runs.finishRun.bind(db.runs);
      let settledAtFlip: Promise<boolean> | undefined;
      db.runs.finishRun = async (...args: Parameters<typeof realFinish>) => {
        const flipped = await realFinish(...args);
        if (flipped && args[0] === "wr-22") settledAtFlip = bridge.settled().then(() => finished);
        return flipped;
      };
      try {
        await enqueue("wr-22");
        await drive(async () => !!(await pendingApproval("wr-22")) && (await status("wr-22")) === "paused", "the gate");
        // Finished by the reconciler sweep — a path no tracked promise wraps,
        // so only the bridge's own marker keeps settled() waiting.
        dropSettle = true;
        await bridge.decide((await pendingApproval("wr-22"))!.id, true, "bob");
        const engineRunId = (await db.runs.getRun("wr-22"))!.durableRunId!;
        await drive(async () => (await engine.snapshot(engineRunId))?.status === "completed", "the engine run to complete");
        await bridge.sweep();
        expect(settledAtFlip).toBeDefined();
        expect(await settledAtFlip).toBe(true);
      } finally {
        db.runs.finishRun = realFinish;
      }
    });

    it("rejects a gate left pending past gateTimeoutHours, through the decision path", async () => {
      await enqueue("wr-9");
      await drive(async () => !!(await pendingApproval("wr-9")) && (await status("wr-9")) === "paused", "the gate");
      await sleep(5);
      await bridge.sweep({ gateTimeoutHours: 1e-6 }); // ~3.6 ms
      await drive(async () => (await status("wr-9")) === "failed", "the run to fail");
      expect((await db.runs.getRun("wr-9"))?.context).toMatchObject({ error: expect.stringMatching(/^rejected: approval timed out after/) });
      const [a] = await db.approvals.listForWorkflow("wr-9");
      expect(a).toMatchObject({ status: "rejected", respondedBy: "lastlight" });
    });
  });

  it("retention purges an old finished run's engine history and blobs, and keeps its row", async () => {
    await enqueue("wr-10");
    await drive(async () => !!(await pendingApproval("wr-10")) && (await status("wr-10")) === "paused", "the gate");
    await bridge.decide((await pendingApproval("wr-10"))!.id, false, "bob");
    await drive(async () => (await status("wr-10")) === "failed", "the run to fail");
    const engineRunId = (await db.runs.getRun("wr-10"))!.durableRunId!;
    await blobs.put("runs/wr-10/steps/x/abc", "payload");
    await blobs.put("runs/other/steps/x/abc", "keep");

    // Too recent: nothing.
    expect(await bridge.retention(90)).toBe(0);
    await runSql(db.client, sql`UPDATE workflow_runs SET finished_at = ${"2020-01-01T00:00:00.000Z"} WHERE id = ${"wr-10"}`);
    expect(await bridge.retention(90)).toBe(1);

    expect(await engine.snapshot(engineRunId)).toBeUndefined();
    expect(await engine.listSteps(engineRunId)).toEqual([]);
    expect(await blobs.list("runs/wr-10/")).toEqual([]);
    expect(await blobs.list("runs/other/")).toHaveLength(1);
    const row = await db.runs.getRun("wr-10");
    expect(row).toMatchObject({ status: "failed" });
    expect(row?.durableRunId).toBeUndefined();
    expect(await db.approvals.listForWorkflow("wr-10")).toHaveLength(1);
    // Once.
    expect(await bridge.retention(90)).toBe(0);
  });

  it("the engine refuses to purge a live run", async () => {
    await enqueue("wr-11");
    await drive(async () => !!(await pendingApproval("wr-11")), "the gate");
    const engineRunId = (await db.runs.getRun("wr-11"))!.durableRunId!;
    await expect(engine.purge(engineRunId)).rejects.toThrow(/not terminal/);
  });

  it("a deploy that retires a parked run's workflow version fails its row, rejects its gate, cancels the engine run", async () => {
    await enqueue("wr-12");
    await drive(async () => !!(await pendingApproval("wr-12")) && (await status("wr-12")) === "paused", "the gate");
    const engineRunId = (await db.runs.getRun("wr-12"))!.durableRunId!;
    await engine.stop();

    // The next deploy registers version 2 only.
    engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
    const v2 = new DurableRuntime(engine, () => ({}) as never, { store: db });
    v2.register({ ...gated, version: "2" });
    const notices: Array<[string, string]> = [];
    const retired = await sweepRetiredVersions(db, v2, {
      post: async (run, msg) => void notices.push([run.id, msg]),
      publicUrl: "https://ll.example",
    });

    expect(retired).toEqual([{ engineRunId, runId: "wr-12", workflow: "gated", version: "1" }]);
    expect(await db.runs.getRun("wr-12")).toMatchObject({ status: "failed", context: expect.objectContaining({ error: "workflow version retired: gated@1" }) });
    expect((await db.approvals.listForWorkflow("wr-12"))[0]).toMatchObject({ status: "rejected", respondedBy: "lastlight" });
    expect((await engine.snapshot(engineRunId))?.status).toBe("cancelled");
    expect(notices).toEqual([["wr-12", expect.stringContaining("version 1) was stopped")]]);
    expect(notices[0][1]).toContain("https://ll.example/admin/?run=wr-12");
    // Idempotent.
    expect(await sweepRetiredVersions(db, v2)).toEqual([]);
  });

  it("an overlay fork replacing a workflow under its own version retires the replaced version's parked runs (#435 Phase 6, decision 3)", async () => {
    await enqueue("wr-30");
    await drive(async () => !!(await pendingApproval("wr-30")) && (await status("wr-30")) === "paused", "the gate");
    const engineRunId = (await db.runs.getRun("wr-30"))!.durableRunId!;
    await engine.stop();

    // The next boot registers the overlay's fork in the built-in's place: same
    // name, the version `lastlight fork` writes. No draining: the parked run
    // of version 1 gets the standard retired-version treatment.
    engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
    const forked = new DurableRuntime(engine, () => ({}) as never, { store: db });
    forked.register(defineWorkflow({ ...gated, version: "1-fork.1", forkedFrom: { workflow: "gated", version: "1" } }));
    const notices: string[] = [];
    const retired = await sweepRetiredVersions(db, forked, { post: async (_run, msg) => void notices.push(msg) });

    expect(retired).toEqual([{ engineRunId, runId: "wr-30", workflow: "gated", version: "1" }]);
    expect(await db.runs.getRun("wr-30")).toMatchObject({ status: "failed" });
    expect((await engine.snapshot(engineRunId))?.status).toBe("cancelled");
    expect(notices).toEqual([expect.stringContaining("`gated` run (version 1) was stopped")]);
  });

  it("bootDurable: a deploy retiring a parked run's version fails it before the worker starts, refuses a late approve, and runs a new one on v2", async () => {
    await enqueue("wr-16");
    await drive(async () => !!(await pendingApproval("wr-16")) && (await status("wr-16")) === "paused", "the gate");
    const approval = (await pendingApproval("wr-16"))!;
    await engine.stop();

    // The next deploy ships version 2 only.
    const gatedV2 = defineWorkflow({
      name: "gated",
      version: "2",
      options: z.object({}),
      policy: { gitAccess: "read", workspace: "per-run" },
      async run(ctx) {
        await ctx.step("prepare", async () => "ready");
        return { success: true, summary: "v2" };
      },
    });
    const comments: string[] = [];
    const github = { postComment: async (_o: string, _r: string, _n: number, body: string) => (comments.push(body), 1) };
    const boot = bootDurable({
      db,
      config: { blobStore: { adapter: "local", root: null }, retentionDays: 30, gateTimeoutHours: null },
      executorConfig: { sandbox: "none" },
      blobs,
      definitions: [gatedV2],
      transport: { github: github as never, slackConnector: null, db, feedbackEnabled: false },
      agent,
      engine: { leaseDurationMs: 2_000, cancelPollMs: 50 },
    });
    const bootAdmission = createAdmissionController({
      db,
      transports: {} as never,
      maxWorkflows: 2,
      maxQueueWaitMs: 3_600_000,
      durable: boot.admission,
    });
    boot.setAdmitNext(() => bootAdmission.admitNext());
    let statusWhenWorkerStarted: string | undefined;
    const startWorker = boot.engine.startWorker.bind(boot.engine);
    boot.engine.startWorker = async () => {
      statusWhenWorkerStarted = (await db.runs.getRun("wr-16"))?.status;
      return startWorker();
    };
    try {
      await boot.start();
      // The sweep ran first: no worker ever saw the retired run as claimable.
      expect(statusWhenWorkerStarted).toBe("failed");
      expect(comments).toEqual([expect.stringContaining("version 1) was stopped")]);
      await expect(boot.responder.decide(approval.id, true, "bob")).rejects.toBeInstanceOf(ApprovalNotPendingError);

      expect(boot.handles("gated")).toBe(true);
      await boot.enqueue({ id: "wr-17", workflow: "gated", triggerId: "o/r#1", owner: "o", repo: "r", issueNumber: 1, vars: { owner: "o", repo: "r" }, optionLayers: [] });
      await bootAdmission.admitNext();
      for (const deadline = Date.now() + 15_000; (await status("wr-17")) !== "succeeded"; ) {
        if (Date.now() > deadline) throw new Error(`wr-17 did not finish (${await status("wr-17")})`);
        await boot.bridge.settled();
        await sleep(25);
      }
      const snap = await boot.engine.snapshot((await db.runs.getRun("wr-17"))!.durableRunId!);
      expect(snap?.output).toMatchObject({ success: true, summary: "v2" });
    } finally {
      await boot.stop();
      registerRunEngine(DURABLE_ENGINE);
    }
  }, 30_000);

  it("emits #502's run events for a durable run: started once, approval requested, finished", async () => {
    const events: string[] = [];
    installWebhookObservers(db, { emit: (p) => void events.push(p.type) }, { botName: "ll" });
    await enqueue("wr-13");
    await drive(async () => !!(await pendingApproval("wr-13")) && (await status("wr-13")) === "paused", "the gate");
    await bridge.decide((await pendingApproval("wr-13"))!.id, true, "bob");
    await drive(async () => (await status("wr-13")) === "succeeded", "the run to finish");
    // Re-admitted twice (after the gate, after the capacity park): still one run.started.
    expect(events).toEqual(["run.started", "run.approval_requested", "run.finished"]);
  });

  it("durableRunPoster posts to the run's issue from its row, on the resume rules", async () => {
    const comments: Array<[string, string, number, string]> = [];
    const github = { postComment: async (o: string, r: string, n: number, body: string) => (comments.push([o, r, n, body]), 1) };
    const post = durableRunPoster({ github: github as never, slackConnector: null, db, feedbackEnabled: true });
    await enqueue("wr-14");
    await post((await db.runs.getRun("wr-14"))!, "hello");
    expect(comments).toEqual([["o", "r", 1, "hello"]]);
    // No surface: dropped, not thrown.
    await db.runs.createRun({ id: "wr-15", workflowName: "gated", triggerId: "cron:x", currentPhase: "q", status: "queued", startedAt: new Date().toISOString(), engine: DURABLE_ENGINE });
    await post((await db.runs.getRun("wr-15"))!, "nowhere");
    expect(comments).toHaveLength(1);
  });

  it("durableRunPoster replies on a Jira-started run's ticket, in the thread it came from (#501)", async () => {
    const posted: Array<[string, unknown, unknown]> = [];
    const jiraClient = { addComment: async (key: string, body: unknown, opts: unknown) => (posted.push([key, body, opts]), "10010") };
    const github = { postComment: async () => 1 };
    const post = durableRunPoster({ github: github as never, slackConnector: null, db, jiraClient: jiraClient as never, feedbackEnabled: true });
    // As the durable branch of `dispatchWorkflow` writes it: the `jira:` trigger
    // id, and the run context's `jira` handle carrying the thread's root comment.
    await db.runs.createRun({
      id: "wr-j1",
      workflowName: "gated",
      triggerId: "jira:acme.atlassian.net:KAN-7",
      owner: "o",
      repo: "r",
      currentPhase: "q",
      status: "queued",
      context: { jira: { key: "KAN-7", threadRootId: "10001" } },
      startedAt: new Date().toISOString(),
      engine: DURABLE_ENGINE,
    } as never);
    await post((await db.runs.getRun("wr-j1"))!, "hello");
    expect(posted).toHaveLength(1);
    expect(posted[0]![0]).toBe("KAN-7");
    expect(posted[0]![2]).toEqual({ parentId: "10001" });
  });

  // pr-review's `last-light/review` check on a durable run (#435 slice 13a):
  // `dispatchWorkflow` binds it in `afterCreate`, while the row is queued and
  // before admission can run it, and the store's terminal observer concludes
  // it on whatever ends the row: success, failure, cancel.
  describe("the review check on a durable row", () => {
    const checks = () => {
      const updates: Array<Record<string, unknown>> = [];
      const github = {
        createCheckRun: async () => 4242,
        updateCheckRun: async (_o: string, _r: string, _id: number, u: Record<string, unknown>) => void updates.push(u),
        getLatestBotReview: async () => null,
      } as never;
      installReviewCheckObserver(db, { github });
      return { github, updates };
    };
    const enqueueWithCheck = async (id: string, github: never, seen: Array<string | undefined>) =>
      bridge.enqueue({
        id,
        workflow: "gated",
        triggerId: `o/r#${id}`,
        owner: "o",
        repo: "r",
        vars: { owner: "o", repo: "r" },
        afterCreate: async (runId) => {
          seen.push((await db.runs.getRun(runId))?.status);
          await openAndBindReviewCheck(db, runId, { owner: "o", repo: "r", headSha: "sha-1" }, { github });
        },
      });
    const concluded = (updates: Array<Record<string, unknown>>) => async () =>
      updates.some((u) => u.status === "completed");

    it("binds while the row is queued, and concludes on success", async () => {
      const { github, updates } = checks();
      const seen: Array<string | undefined> = [];
      await enqueueWithCheck("wr-c1", github, seen);
      expect(seen).toEqual(["queued"]);
      expect(readReviewCheck((await db.runs.getRun("wr-c1"))!)).toMatchObject({ checkRunId: 4242, headSha: "sha-1" });
      await drive(async () => !!(await pendingApproval("wr-c1")), "the gate");
      await bridge.decide((await pendingApproval("wr-c1"))!.id, true, "bob");
      await drive(concluded(updates), "the check to conclude");
      expect(await status("wr-c1")).toBe("succeeded");
      expect(updates.find((u) => u.status === "completed")).toMatchObject({ conclusion: "neutral" });
    });

    it("concludes on failure", async () => {
      const { github, updates } = checks();
      await enqueueWithCheck("wr-c2", github, []);
      await drive(async () => !!(await pendingApproval("wr-c2")), "the gate");
      await bridge.decide((await pendingApproval("wr-c2"))!.id, false, "bob", "no");
      await drive(concluded(updates), "the check to conclude");
      expect(await status("wr-c2")).toBe("failed");
      expect((updates.find((u) => u.status === "completed")?.output as { title?: string })?.title).toMatch(/didn't complete/);
    });

    it("concludes on cancel, queued or parked", async () => {
      const { github, updates } = checks();
      await enqueueWithCheck("wr-c3", github, []);
      await drive(async () => !!(await pendingApproval("wr-c3")), "the gate");
      expect(await db.runs.cancelRun("wr-c3")).toBe(true);
      await drive(concluded(updates), "the check to conclude");
      expect(updates.find((u) => u.status === "completed")).toMatchObject({ conclusion: "cancelled" });
    });

    it("a failing afterCreate is logged and the run still queues", async () => {
      await bridge.enqueue({
        id: "wr-c4",
        workflow: "gated",
        triggerId: "o/r#c4",
        vars: {},
        afterCreate: async () => {
          throw new Error("github down");
        },
      });
      await drive(async () => !!(await pendingApproval("wr-c4")), "the gate");
    });
  });
});
