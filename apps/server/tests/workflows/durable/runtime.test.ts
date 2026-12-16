/**
 * `DurableRuntime` (#435 Phase 1 PR 3, slice 2b): definitions registered on
 * the real OpenWorkflow adapter, run through `createWorkflowContext` with
 * core's services. The runtime layer is engine-agnostic, so this runs on the
 * SQLite leg; the adapter's three-leg proof is `engine.conformance.test.ts`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentPort, AgentRunOpts } from "lastlight-workflow-engine";
import { WorkflowOptionsError, defineWorkflow, type Json } from "lastlight-workflow-engine/durable";
import { OpenWorkflowEngine } from "#src/workflows/durable/engine/index.js";
import { DurableRuntime } from "#src/workflows/durable/runtime.js";
import { createWorkflowServices } from "#src/workflows/durable/services.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { promptSnapshotKey } from "#src/workflows/durable/prompts.js";
import { makeTestDb } from "../../helpers/state-db.js";
import { __resetLiveRunsForTest, isRunLive, waitForRunToStop } from "#src/workflows/live-runs.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fake executor: every turn answers `ok:<step name>` and is recorded. */
function recordingAgent() {
  const calls: Array<{ prompt: string; step?: string; opts: AgentRunOpts }> = [];
  const agent: AgentPort = {
    async runAgent(prompt, config, opts) {
      calls.push({ prompt, step: config.telemetry?.phaseName, opts });
      return { success: true, output: `ok:${config.telemetry?.phaseName}`, turns: 1, durationMs: 1 };
    },
    async runCommand(_spec, config, opts) {
      calls.push({ prompt: "", step: config.telemetry?.phaseName, opts });
      return { success: true, output: "", turns: 0, durationMs: 1 };
    },
  };
  return { agent, calls };
}

const triage = defineWorkflow({
  name: "triage-test",
  version: "1",
  options: z.object({ model: z.string().default("anthropic/default"), maxLabels: z.number().default(3) }),
  policy: { gitAccess: "issues-write", workspace: "per-run" },
  async run(ctx) {
    const r = await ctx.agent("triage", { prompt: "prompts/triage.md", model: ctx.options.model, access: "issues-write" });
    return { success: r.success, summary: `${ctx.runId}|${r.output}|${ctx.options.maxLabels}` };
  },
});

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
  __resetLiveRunsForTest();
});

async function harness(
  opts: {
    blobs?: MemoryBlobStore;
    prompt?: () => string;
    agent?: AgentPort;
    onExecutionEnd?: (e: { runId: string; engineRunId: string }) => void;
  } = {},
) {
  const db = await makeTestDb();
  const engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
  const recording = recordingAgent();
  const calls = recording.calls;
  const agent = opts.agent ?? recording.agent;
  const runtime = new DurableRuntime(engine, (def, run) =>
    createWorkflowServices(
      {
        def,
        config: { sandbox: "none" },
        assets: {
          loadPromptTemplate: opts.prompt ?? (() => "Triage {{owner}}/{{repo}}#{{issueNumber}}"),
          resolveSkillPaths: () => [],
        },
        blobs: opts.blobs,
        agent,
      },
      run,
    ),
    { ...(opts.onExecutionEnd ? { onExecutionEnd: opts.onExecutionEnd } : {}) },
  );
  runtime.register(triage);
  stop = async () => {
    await engine.stop();
    await db.close();
  };
  const settle = async (engineRunId: string) => {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
      const snap = await engine.snapshot(engineRunId);
      if (snap && snap.status !== "running" && snap.status !== "pending") return snap;
      await engine.tick();
      await sleep(10);
    }
    throw new Error("run did not settle");
  };
  return { runtime, engine, calls, settle };
}

const vars = { owner: "acme", repo: "widgets", issueNumber: 7, taskId: "widgets-7-triage" } satisfies Record<string, Json>;

describe("DurableRuntime", () => {
  it("runs a definition with ctx.runId = the workflow_runs id and options frozen at start", async () => {
    const { runtime, calls, settle } = await harness();
    const { engineRunId, input } = await runtime.start("triage-test", {
      runId: "wr-1",
      vars,
      optionLayers: [{ model: "openai/operator" }, { maxLabels: 5 }],
    });
    expect(engineRunId).not.toBe("wr-1");
    expect(input.options).toEqual({ model: "openai/operator", maxLabels: 5 });
    const snap = await settle(engineRunId);
    expect(snap.status).toBe("completed");
    expect(snap.output).toMatchObject({ success: true, summary: "wr-1|ok:triage|5" });
    expect(calls).toHaveLength(1);
    expect(calls[0].prompt).toBe("Triage acme/widgets#7");
  });

  it("gives an agent turn the policy's full git access, owned by the run", async () => {
    const { runtime, calls, settle } = await harness();
    const { engineRunId } = await runtime.start("triage-test", { runId: "wr-2", vars: { ...vars, baseBranch: "main" } });
    await settle(engineRunId);
    expect(calls[0].opts.githubAccess).toMatchObject({
      owner: "acme",
      repo: "widgets",
      profile: "issues-write",
      runId: "wr-2",
      baseBranch: "main",
      shallow: true,
      allowMcpAppAuth: false,
    });
    expect(calls[0].opts.signal).toBeInstanceOf(AbortSignal);
  });

  it("starting the same workflow_runs id twice is one engine run", async () => {
    const { runtime } = await harness();
    const a = await runtime.start("triage-test", { runId: "wr-3", vars });
    const b = await runtime.start("triage-test", { runId: "wr-3", vars });
    expect(b.engineRunId).toBe(a.engineRunId);
  });

  it("refuses options the schema rejects, before anything starts", async () => {
    const { runtime } = await harness();
    await expect(
      runtime.start("triage-test", { runId: "wr-4", vars, optionLayers: [{ maxLabels: "lots" }] }),
    ).rejects.toBeInstanceOf(WorkflowOptionsError);
  });

  it("refuses an unknown workflow and a duplicate registration", async () => {
    const { runtime } = await harness();
    await expect(runtime.start("nope", { runId: "wr-5", vars })).rejects.toThrow(/not registered/);
    expect(() => runtime.register(triage)).toThrow(/already registered/);
  });

  it("renders an agent step's prompt from the run's snapshot when a BlobStore is wired", async () => {
    const blobs = new MemoryBlobStore();
    const { runtime, calls, settle } = await harness({ blobs, prompt: () => "Snapshotted {{repo}}" });
    const { engineRunId } = await runtime.start("triage-test", { runId: "wr-6", vars });
    await settle(engineRunId);
    expect(calls[0].prompt).toBe("Snapshotted widgets");
    expect(await blobs.list("runs/wr-6/prompts/")).toEqual([`runs/wr-6/${promptSnapshotKey("prompts/triage.md")}`]);
    // The step output went to the store too; the engine memoized only a ref (decision 18).
    expect((await blobs.list("runs/wr-6/steps/")).length).toBeGreaterThan(0);
  });

  it("works out the subject vars on every execution, for a run whose stored vars predate them (#501)", async () => {
    // A build parked across a deploy, or retried from its old input, has no
    // `subjectLink` stored, but its first use of a prompt loads today's.
    const { runtime, calls, settle } = await harness({ prompt: () => "{{subjectLink}}|{{subjectRef}}|plan{{forSubject}}" });
    const { engineRunId } = await runtime.start("triage-test", { runId: "wr-7", vars });
    await settle(engineRunId);
    expect(calls[0].prompt).toBe("Closes #7|#7|plan for #7");
  });
});

/** A promise and the function that settles it. */
function latch(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

describe("a durable run is live in this process while it executes (live-runs.ts)", () => {
  it("is live while a step runs, and not once the run has finished", async () => {
    let liveDuringTurn: boolean | undefined;
    const agent: AgentPort = {
      async runAgent() {
        liveDuringTurn = isRunLive("wr-live-1");
        return { success: true, output: "ok", turns: 1, durationMs: 1 };
      },
      async runCommand() {
        return { success: true, output: "", turns: 0, durationMs: 1 };
      },
    };
    const { runtime, settle } = await harness({ agent });
    const { engineRunId } = await runtime.start("triage-test", { runId: "wr-live-1", vars });
    expect(isRunLive("wr-live-1")).toBe(false);
    expect((await settle(engineRunId)).status).toBe("completed");
    expect(liveDuringTurn).toBe(true);
    expect(isRunLive("wr-live-1")).toBe(false);
  });

  it("a cancelled run stays live until its step's body has actually stopped, not when the engine gives up on it", async () => {
    const entered = latch();
    const sandboxGone = latch();
    const executionEnded = latch();
    const agent: AgentPort = {
      async runAgent(_prompt, _config, opts) {
        entered.open();
        await new Promise<void>((r) => opts.signal?.addEventListener("abort", () => r(), { once: true }));
        // The abort reached the sandbox; killing the turn and disposing it is still going on.
        await sandboxGone.promise;
        return { success: false, output: "", turns: 0, durationMs: 1, stopReason: "aborted" };
      },
      async runCommand() {
        return { success: true, output: "", turns: 0, durationMs: 1 };
      },
    };
    const { runtime, engine } = await harness({ agent, onExecutionEnd: () => executionEnded.open() });
    const { engineRunId } = await runtime.start("triage-test", { runId: "wr-live-2", vars });
    try {
      await engine.tick();
      await entered.promise;
      expect(isRunLive("wr-live-2")).toBe(true);

      await engine.cancel(engineRunId);
      // The engine raced the step against the abort: the execution is over...
      await executionEnded.promise;
      // ...but the turn it abandoned is still tearing its sandbox down, so a
      // superseding run must not have the workspace yet.
      expect(isRunLive("wr-live-2")).toBe(true);

      sandboxGone.open();
      await expect(waitForRunToStop("wr-live-2")).resolves.toBe(true);
      expect(isRunLive("wr-live-2")).toBe(false);
    } finally {
      // Never leave the fake turn hanging past a failed assertion.
      sandboxGone.open();
    }
  });
});
