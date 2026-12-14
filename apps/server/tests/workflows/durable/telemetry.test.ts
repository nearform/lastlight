/**
 * OTel for durable runs (#435 Phase 1 PR 3, slice 3e), with a real in-memory
 * exporter: one run span recorded on the row at start, one step span per
 * executed step parented on it, and the executor's spans nested under the
 * step. Driven through the runtime on the OpenWorkflow adapter (SQLite leg).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("#src/telemetry/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#src/telemetry/index.js")>()),
  isTelemetryEnabled: () => true,
}));

import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { z } from "zod";
import type { AgentPort } from "lastlight-workflow-engine";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { OpenWorkflowEngine } from "#src/workflows/durable/engine/index.js";
import { DurableRuntime } from "#src/workflows/durable/runtime.js";
import { createWorkflowServices } from "#src/workflows/durable/services.js";
import { RUN_SPAN, STEP_SPAN } from "#src/workflows/durable/telemetry.js";
import { makeTestDb } from "../../helpers/state-db.js";

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();
beforeAll(() => {
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(contextManager.enable());
});
afterAll(async () => {
  await provider.shutdown();
  contextManager.disable();
  trace.disable();
  context.disable();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const wf = defineWorkflow({
  name: "otel-test",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run(ctx) {
    await ctx.agent("plan", { prompt: "p.md" });
    await ctx.step("tally", async () => 2);
    return { success: true, summary: "ok" };
  },
});

/** Stands in for the executor, which opens its own span in the active context. */
const agent: AgentPort = {
  async runAgent() {
    trace.getTracer("t").startSpan("lastlight.agent.execute").end();
    return { success: true, output: "x", turns: 1, durationMs: 1 };
  },
  async runCommand() {
    return { success: true, output: "", turns: 0, durationMs: 1 };
  },
};

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  exporter.reset();
});

describe("durable run telemetry", () => {
  it("parents every executed step on the run span recorded at start, and nests the executor's spans under the step", async () => {
    const db = await makeTestDb();
    await db.runs.createRun({
      id: "wr-t1",
      workflowName: "otel-test",
      triggerId: "o/r#1",
      owner: "o",
      repo: "r",
      currentPhase: "start",
      status: "running",
      startedAt: new Date().toISOString(),
    } as never);
    const engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
    const runtime = new DurableRuntime(
      engine,
      (def, run) =>
        createWorkflowServices(
          { def, config: { sandbox: "none" }, assets: { loadPromptTemplate: () => "go", resolveSkillPaths: () => [] }, agent, store: db },
          run,
        ),
      { store: db },
    );
    runtime.register(wf);
    cleanup = async () => {
      await engine.stop();
      await db.close();
    };

    const { engineRunId } = await runtime.start("otel-test", { runId: "wr-t1", vars: { owner: "o", repo: "r" } });
    // A retried dispatch keeps the trace it has.
    await runtime.start("otel-test", { runId: "wr-t1", vars: { owner: "o", repo: "r" } });
    for (const deadline = Date.now() + 15_000; ; ) {
      const snap = await engine.snapshot(engineRunId);
      if (snap && snap.status !== "running" && snap.status !== "pending") break;
      if (Date.now() > deadline) throw new Error("run did not settle");
      await engine.tick();
      await sleep(10);
    }

    const spans = exporter.getFinishedSpans();
    const row = await db.runs.getRun("wr-t1");
    const runSpans = spans.filter((s) => s.name === RUN_SPAN);
    expect(runSpans).toHaveLength(1);
    expect(runSpans[0].spanContext().spanId).toBe(row?.spanId);
    expect(runSpans[0].spanContext().traceId).toBe(row?.traceId);

    // One span per step that ran: the function re-executes, replays add none.
    const steps = spans.filter((s) => s.name === STEP_SPAN);
    expect(steps.map((s) => s.attributes["phase.name"]).sort()).toEqual(["plan", "tally"]);
    for (const s of steps) {
      expect(s.spanContext().traceId).toBe(row?.traceId);
      expect(s.parentSpanContext?.spanId).toBe(row?.spanId);
    }
    const exec = spans.find((s) => s.name === "lastlight.agent.execute")!;
    const plan = steps.find((s) => s.attributes["phase.name"] === "plan")!;
    expect(exec.parentSpanContext?.spanId).toBe(plan.spanContext().spanId);
  });
});
