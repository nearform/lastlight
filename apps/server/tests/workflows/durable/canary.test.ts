/**
 * The credential canary (#435 Phase 1 PR 3, slice 5).
 *
 * Two durable agent steps run through the REAL executor (docker backend, a
 * FakeSandbox under it): one on an ungated provider, one on a `sandboxGateway`
 * provider. Each fake model replies with the credential it was handed — a
 * model echoing `$ACME_API_KEY` (the gated one can only echo the placeholder,
 * which is the point of the gateway). Then neither key's value may appear anywhere a
 * durable run persists or exports: the BlobStore, the `ow_*` rows, the run's
 * engine input and output, the `workflow_runs` and `executions` rows, or a span.
 *
 * And the gated turn is handed only the gateway placeholder; the ungated turn
 * legitimately receives its key, per turn, off the argv.
 *
 * Not covered here: the process log stream, which the same redaction registry
 * masks (`tests/security/*`).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("#src/telemetry/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#src/telemetry/index.js")>()),
  isTelemetryEnabled: () => true,
}));

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { installProviderOverrides, resetProviderRegistry } from "#src/config/provider-registry.js";
import { FakeSandbox, type RunAgentOpts, type SandboxEvent } from "#src/sandbox/sandbox.js";
import { resetSecretsForTest } from "#src/security/secret-redaction.js";
import { rows as sqlRows } from "#src/state/dialect.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { OpenWorkflowEngine } from "#src/workflows/durable/engine/index.js";
import { DurableRuntime } from "#src/workflows/durable/runtime.js";
import { createWorkflowServices } from "#src/workflows/durable/services.js";
import { makeTestDb } from "../../helpers/state-db.js";

const UNGATED_KEY = "sk-canary-ungated-7f3a9c1e5b";
const GATED_KEY = "sk-canary-gated-2d8e4f6a0c";
const PLACEHOLDER = "lastlight-model-gateway";
/** What a gated turn holds instead of the key: its phase's gateway token. */
const GATEWAY_TOKEN = expect.stringMatching(/^llgw_[0-9a-f]{64}$/);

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

const savedEnv = { ...process.env };
let stateDir: string;
afterEach(() => {
  process.env = { ...savedEnv };
  resetProviderRegistry();
  resetSecretsForTest();
  exporter.reset();
  rmSync(stateDir, { recursive: true, force: true });
});

/** A model turn whose reply quotes `key`, as a model echoing its env would. */
const echoing = (sessionId: string, key: string): SandboxEvent[] => [
  { type: "session", id: sessionId },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: `my key is ${key}` }],
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
    },
  },
  { type: "agent_end", messages: [] },
];

const wf = defineWorkflow({
  name: "canary",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run(ctx) {
    const a = await ctx.agent("ungated", { prompt: "p.md", model: "acme/m" });
    const b = await ctx.agent("gated", { prompt: "p.md", model: "gated/m" });
    // The workflow's own output is built from the step outputs.
    return { success: a.success && b.success, summary: `${a.output} | ${b.output}` };
  },
});

describe("durable credential canary", () => {
  it("no provider key reaches a blob, an ow_* row, the run, an executions row or a span; the gated turn gets the placeholder", async () => {
    process.env.ACME_API_KEY = UNGATED_KEY;
    process.env.GATED_API_KEY = GATED_KEY;
    installProviderOverrides({
      acme: { baseUrl: "https://acme.example/v1" },
      gated: { baseUrl: "https://gated.example/v1", sandboxGateway: true },
    });

    stateDir = mkdtempSync(join(tmpdir(), "ll-durable-canary-"));
    const sessionsDir = join(stateDir, "agent-sessions");
    mkdirSync(join(sessionsDir, "projects"), { recursive: true });
    const db = await makeTestDb();
    await db.runs.createRun({
      id: "wr-canary",
      workflowName: "canary",
      triggerId: "o/r#1",
      owner: "o",
      repo: "r",
      issueNumber: 1,
      currentPhase: "running",
      status: "running",
      startedAt: new Date().toISOString(),
    });

    // One fake sandbox per turn, so each turn's received opts can be checked.
    const fakes: Array<{ model: string; fake: FakeSandbox }> = [];
    const sandboxFactory = ((backend, opts) => {
      // Each model echoes the credential it can see: the gated turn only ever
      // holds the placeholder, so that is all it can echo.
      const turn = fakes.length === 0 ? { model: "acme", key: UNGATED_KEY } : { model: "gated", key: PLACEHOLDER };
      const fake = new FakeSandbox({ events: echoing(`sess-${turn.model}`, turn.key) });
      fake.backend = "docker";
      fakes.push({ model: turn.model, fake });
      return fake.asFactory()(backend, opts);
    }) as Parameters<typeof createWorkflowServices>[0]["sandboxFactory"];

    const blobs = new MemoryBlobStore();
    const engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
    const runtime = new DurableRuntime(
      engine,
      (def, run) =>
        createWorkflowServices(
          {
            def,
            config: { sandbox: "docker", stateDir, sessionsDir, model: "acme/m" },
            assets: { loadPromptTemplate: () => "do it", resolveSkillPaths: () => [] },
            blobs,
            store: db,
            sandboxFactory,
          },
          run,
        ),
      { store: db },
    );
    runtime.register(wf);
    try {
      const { engineRunId } = await runtime.start("canary", { runId: "wr-canary", vars: { owner: "o", repo: "r" } });
      let snap = await engine.snapshot(engineRunId);
      for (let i = 0; i < 500 && snap && snap.status !== "completed" && snap.status !== "failed"; i++) {
        await engine.tick();
        await new Promise((r) => setTimeout(r, 10));
        snap = await engine.snapshot(engineRunId);
      }
      expect(snap?.status, snap?.error).toBe("completed");

      // ── What each turn was handed ──────────────────────────────────────────
      expect(fakes.map((f) => f.model)).toEqual(["acme", "gated"]);
      const [ungated, gated] = fakes.map((f) => f.fake);
      expect(ungated!.receivedAgentOpts?.credentialEnv).toEqual({ ACME_API_KEY: UNGATED_KEY });
      expect(gated!.receivedAgentOpts?.credentialEnv).toEqual({ GATED_API_KEY: GATEWAY_TOKEN });
      // The phase's gateway token is a credential too: masked wherever the run persists.
      const gatewayToken = gated!.receivedAgentOpts!.credentialEnv!.GATED_API_KEY!;
      for (const f of [ungated!, gated!]) {
        expect(JSON.stringify(f.env ?? {})).not.toContain(UNGATED_KEY);
        expect(JSON.stringify(f.env ?? {})).not.toContain(GATED_KEY);
      }
      expect(JSON.stringify(gated!.receivedAgentOpts ?? {})).not.toContain(GATED_KEY);

      // ── Everywhere the run persists or exports ─────────────────────────────
      const surfaces: Record<string, string> = {};
      for (const key of await blobs.list("")) {
        const chunks: Buffer[] = [];
        for await (const c of await blobs.get(key)) chunks.push(Buffer.from(c));
        surfaces[`blob ${key}`] = Buffer.concat(chunks).toString("utf8");
      }
      for (const table of ["ow_workflow_runs", "ow_step_attempts", "ow_workflow_signals"]) {
        surfaces[table] = JSON.stringify(await sqlRows(db.client, sql.raw(`SELECT * FROM ${table}`)));
      }
      surfaces.snapshot = JSON.stringify(snap);
      surfaces.workflow_runs = JSON.stringify(await db.runs.getRun("wr-canary"));
      surfaces.executions = JSON.stringify(await db.executions.getExecutionsForWorkflowRun("wr-canary", "o/r#1", "canary"));
      surfaces.spans = JSON.stringify(
        exporter.getFinishedSpans().map((s) => ({ name: s.name, attributes: s.attributes, events: s.events })),
      );

      // The canary must actually have flowed: the run saw the (redacted) replies.
      expect(surfaces.snapshot).toContain("my key is [REDACTED]");
      expect(surfaces.snapshot).toContain(`my key is ${PLACEHOLDER}`);
      expect(Object.keys(surfaces).some((k) => k.startsWith("blob runs/wr-canary/steps/"))).toBe(true);
      for (const [where, text] of Object.entries(surfaces)) {
        expect(text, where).not.toContain(UNGATED_KEY);
        expect(text, where).not.toContain(GATED_KEY);
        expect(text, where).not.toContain(gatewayToken);
      }
    } finally {
      await engine.stop();
      await db.close();
    }
  }, 60_000);

  /**
   * The `site-review` fan-out's shape (pr-review, slice 13b): ONE session
   * opened on the phase model, two `ctx.parallel` lanes in it, each on its
   * own model. Each lane's turn resolves its OWN credential (#540): the
   * ungated lane gets its key, the gated lane only the placeholder, though
   * both share one sandbox. And neither key's value lands anywhere a run
   * persists or exports.
   */
  it("per-lane credentials in one shared session; no key leaks", async () => {
    process.env.ACME_API_KEY = UNGATED_KEY;
    process.env.GATED_API_KEY = GATED_KEY;
    installProviderOverrides({
      acme: { baseUrl: "https://acme.example/v1" },
      gated: { baseUrl: "https://gated.example/v1", sandboxGateway: true },
    });
    stateDir = mkdtempSync(join(tmpdir(), "ll-durable-canary-lanes-"));
    const sessionsDir = join(stateDir, "agent-sessions");
    mkdirSync(join(sessionsDir, "projects"), { recursive: true });
    const db = await makeTestDb();
    await db.runs.createRun({
      id: "wr-lanes", workflowName: "canary-lanes", triggerId: "o/r#2", owner: "o", repo: "r", issueNumber: 2,
      currentPhase: "running", status: "running", startedAt: new Date().toISOString(),
    });

    /** One sandbox for the whole session: every turn's opts recorded, each echoing the credential it was handed. */
    class EchoSandbox extends FakeSandbox {
      readonly turns: RunAgentOpts[] = [];
      override async runAgent(taskId: string, prompt: string, opts: RunAgentOpts, onEvent: (r: SandboxEvent) => void) {
        this.turns.push(opts);
        const key = Object.values(opts.credentialEnv ?? {})[0] ?? "none";
        for (const e of echoing(`sess-${this.turns.length}`, key)) onEvent(e);
        return super.runAgent(taskId, prompt, { ...opts }, () => {});
      }
    }
    const sandbox = new EchoSandbox();
    sandbox.backend = "docker";
    let provisioned = 0;
    const sandboxFactory = ((backend, opts) => {
      provisioned++;
      return sandbox.asFactory()(backend, opts);
    }) as Parameters<typeof createWorkflowServices>[0]["sandboxFactory"];

    const lanes = defineWorkflow({
      name: "canary-lanes",
      version: "1",
      options: z.object({}),
      policy: { gitAccess: "read", workspace: "per-run" },
      async run(ctx) {
        const out = await ctx.sandboxSession("site-review", { model: "acme/m" }, (s) =>
          ctx.parallel(["acme/m", "gated/m"], { max: 2 }, (model, i) => s.agent(`site-review_branch_site-00${i + 1}`, { prompt: "p.md", model })),
        );
        return { success: out.every((r) => r.success), summary: out.map((r) => r.output).join(" | ") };
      },
    });

    const blobs = new MemoryBlobStore();
    const engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
    const runtime = new DurableRuntime(
      engine,
      (def, run) =>
        createWorkflowServices(
          {
            def,
            config: { sandbox: "docker", stateDir, sessionsDir, model: "acme/m" },
            assets: { loadPromptTemplate: () => "do it", resolveSkillPaths: () => [] },
            blobs,
            store: db,
            sandboxFactory,
          },
          run,
        ),
      { store: db },
    );
    runtime.register(lanes);
    try {
      const { engineRunId } = await runtime.start("canary-lanes", { runId: "wr-lanes", vars: { owner: "o", repo: "r" } });
      let snap = await engine.snapshot(engineRunId);
      for (let i = 0; i < 500 && snap && snap.status !== "completed" && snap.status !== "failed"; i++) {
        await engine.tick();
        await new Promise((r) => setTimeout(r, 10));
        snap = await engine.snapshot(engineRunId);
      }
      expect(snap?.status, snap?.error).toBe("completed");

      // One sandbox, two turns, each with its own lane's credential.
      expect(provisioned).toBe(1);
      const byKey = sandbox.turns.map((t) => t.credentialEnv);
      expect(byKey).toHaveLength(2);
      expect(byKey).toEqual(expect.arrayContaining([{ ACME_API_KEY: UNGATED_KEY }, { GATED_API_KEY: GATEWAY_TOKEN }]));
      expect(JSON.stringify(sandbox.env ?? {})).not.toContain(UNGATED_KEY);
      expect(JSON.stringify(sandbox.env ?? {})).not.toContain(GATED_KEY);

      const surfaces: Record<string, string> = {};
      for (const key of await blobs.list("")) {
        const chunks: Buffer[] = [];
        for await (const c of await blobs.get(key)) chunks.push(Buffer.from(c));
        surfaces[`blob ${key}`] = Buffer.concat(chunks).toString("utf8");
      }
      for (const table of ["ow_workflow_runs", "ow_step_attempts", "ow_workflow_signals"]) {
        surfaces[table] = JSON.stringify(await sqlRows(db.client, sql.raw(`SELECT * FROM ${table}`)));
      }
      surfaces.snapshot = JSON.stringify(snap);
      surfaces.workflow_runs = JSON.stringify(await db.runs.getRun("wr-lanes"));
      surfaces.executions = JSON.stringify(await db.executions.getExecutionsForWorkflowRun("wr-lanes", "o/r#2", "canary-lanes"));
      surfaces.spans = JSON.stringify(exporter.getFinishedSpans().map((s) => ({ name: s.name, attributes: s.attributes, events: s.events })));
      // Both lanes echoed a credential, and both were masked: the gated lane's
      // is its phase's gateway token, registered for redaction like a key.
      expect(surfaces.snapshot).toContain("my key is [REDACTED]");
      const gatewayToken = byKey.map((e) => e?.GATED_API_KEY).find(Boolean)!;
      expect(surfaces.snapshot).not.toContain(gatewayToken);
      // Each lane its own executions row.
      expect(surfaces.executions).toContain("canary-lanes:site-review_branch_site-001");
      expect(surfaces.executions).toContain("canary-lanes:site-review_branch_site-002");
      for (const [where, text] of Object.entries(surfaces)) {
        expect(text, where).not.toContain(UNGATED_KEY);
        expect(text, where).not.toContain(GATED_KEY);
      }
    } finally {
      await engine.stop();
      await db.close();
    }
  }, 60_000);
});
