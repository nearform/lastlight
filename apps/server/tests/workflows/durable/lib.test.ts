/**
 * The library functions over the kernel (`reviewLoop`, `iterate`) and the
 * unit-test harness itself (#435, decisions 22 and 23).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow, iterate, reviewLoop, type WorkflowContext } from "lastlight-workflow-engine/durable";
import { ReplayDivergenceError, workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";

const options = z.object({ gate: z.boolean().default(false), maxCycles: z.number().default(2) });
type Ctx = WorkflowContext<z.output<typeof options>>;
const harness = (body: (ctx: Ctx) => Promise<string>, opts: WorkflowTestOptions = {}) =>
  workflowTest(
    defineWorkflow({
      name: "lib-test",
      version: "1",
      options,
      policy: { gitAccess: "repo-write", workspace: "per-run" },
      run: async (ctx) => ({ success: true, summary: await body(ctx) }),
    }),
    opts,
  );

const loop = (ctx: Ctx) =>
  reviewLoop(ctx, {
    name: "reviewer",
    review: { prompt: "review" },
    reReview: { prompt: "recheck" },
    fix: { prompt: "fix" },
    maxCycles: ctx.options.maxCycles,
    approvalGate: ctx.options.gate ? { gate: "fix_cycle" } : undefined,
  }).then((r) => `${r.verdict}:${r.cycles}:${r.rejected}:${r.fixFailed}`);

describe("reviewLoop", () => {
  it("stops at the first APPROVED review", async () => {
    const t = harness(loop, { agents: { reviewer: "VERDICT: APPROVED" } });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:0:false:false");
    expect(t.executed()).toEqual(["reviewer", "notify:reviewer:approved:1"]);
  });

  it("fixes and re-reviews until approved, naming each cycle's steps", async () => {
    const t = harness(loop, {
      agents: {
        reviewer: "VERDICT: REQUEST_CHANGES",
        "reviewer:fix:*": "fixed",
        "reviewer:recheck:1": "VERDICT: REQUEST_CHANGES",
        "reviewer:recheck:2": "VERDICT: APPROVED",
      },
    });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:2:false:false");
    expect(t.calls.map((c) => c.step)).toEqual([
      "reviewer",
      "reviewer:fix:1",
      "reviewer:recheck:1",
      "reviewer:fix:2",
      "reviewer:recheck:2",
    ]);
  });

  it("stops at maxCycles with the last verdict", async () => {
    const t = harness(loop, {
      options: { maxCycles: 1 },
      agents: { "reviewer*": "VERDICT: REQUEST_CHANGES", "reviewer:fix:*": "fixed" },
    });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:1:false:false");
  });

  it("parks at the fix-cycle gate when enabled, and resumes into the fix after approval", async () => {
    const t = harness(loop, {
      options: { gate: true },
      agents: {
        reviewer: "VERDICT: REQUEST_CHANGES",
        "reviewer:fix:1": "fixed",
        "reviewer:recheck:1": "VERDICT: APPROVED",
      },
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.calls).toHaveLength(1);
    expect((await t.approve("fix_cycle:1")).outcome?.summary).toBe("APPROVED:1:false:false");
    // The review before the park ran once, not again on resume.
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer:fix:1", "reviewer:recheck:1"]);
  });

  it("a rejected gate ends the loop as rejected", async () => {
    const t = harness(loop, { options: { gate: true }, agents: { reviewer: "VERDICT: REQUEST_CHANGES" } });
    await t.run();
    expect((await t.reject("fix_cycle:1")).outcome?.summary).toBe("REQUEST_CHANGES:0:true:false");
  });

  it("a failed fix turn stops the loop", async () => {
    const t = harness(loop, {
      agents: { reviewer: "VERDICT: REQUEST_CHANGES", "reviewer:fix:1": { success: false, error: "gave up" } },
    });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:1:false:true");
  });
});

describe("iterate", () => {
  const body = (ctx: Ctx) =>
    iterate(ctx, {
      name: "qa",
      maxIterations: 3,
      agent: ({ iteration, previousOutput }) => ({ prompt: "qa", vars: { iteration, previousOutput } }),
      until: (out) => out.includes("DONE"),
      untilBash: { command: "test -f ok" },
      onSoftFailure: { retries: 1, then: "fail" },
    }).then((r) => `${r.completed}:${r.iterations}:${r.failed}:${r.output}`);

  it("stops when `until` holds", async () => {
    const t = harness(body, { agents: { "qa:iter:1": "working", "qa:iter:2": "DONE" }, bash: { "qa:check:1": { success: false } } });
    expect((await t.run()).outcome?.summary).toBe("true:2:false:DONE");
  });

  it("stops when the untilBash check exits 0", async () => {
    const t = harness(body, { agents: { "qa:iter:*": "working" }, bash: { "qa:check:1": { success: true } } });
    expect((await t.run()).outcome?.summary).toBe("true:1:false:working");
  });

  it("feeds the previous rounds' output into the next round", async () => {
    const t = harness(body, {
      prompts: { qa: "round {{iteration}} after [{{previousOutput}}]" },
      agents: { "qa:iter:1": "one", "qa:iter:2": "two", "qa:iter:3": "DONE" },
      bash: { "qa:check:*": { success: false } },
    });
    await t.run();
    expect(t.calls.filter((c) => c.kind === "agent").map((c) => c.text)).toEqual([
      "round 1 after []",
      "round 2 after [one]",
      "round 3 after [one\ntwo]",
    ]);
  });

  it("retries a soft failure under its own step name", async () => {
    const t = harness(body, {
      agents: { "qa:iter:1": { success: false, stopReason: "unknown" }, "qa:iter:1:retry:1": "DONE" },
    });
    expect((await t.run()).outcome?.summary).toBe("true:1:false:DONE");
  });

  it("gives up after maxIterations without completing", async () => {
    const t = harness(body, { agents: { "qa:iter:*": "nope" }, bash: { "qa:check:*": { success: false } } });
    expect((await t.run()).outcome?.summary).toBe("false:3:false:nope");
  });
});

describe("the harness", () => {
  it("a crash after a step resumes on restart without re-running it", async () => {
    const t = harness(
      async (ctx) => {
        const a = await ctx.agent("a", { prompt: "p" });
        const b = await ctx.agent("b", { prompt: "p" });
        return `${a.output}${b.output}`;
      },
      { agents: { a: "A", b: "B" }, crashAfter: "a" },
    );
    expect((await t.run()).status).toBe("crashed");
    expect((await t.restart()).outcome?.summary).toBe("AB");
    expect(t.calls.map((c) => c.step)).toEqual(["a", "b"]);
  });

  it("restart on a completed run is a determinism check: it re-executes nothing", async () => {
    const t = harness(async (ctx) => (await ctx.agent("a", { prompt: "p" })).output, { agents: { a: "A" } });
    await t.run();
    expect((await t.restart()).outcome?.summary).toBe("A");
    expect(t.calls).toHaveLength(1);
  });

  it("restart throws when a replay would execute a step the history lacks", async () => {
    let flip = false;
    const t = harness(async (ctx) => (await ctx.step(flip ? "renamed" : "original", async () => "x")) as string);
    await t.run();
    flip = true;
    await expect(t.restart()).rejects.toBeInstanceOf(ReplayDivergenceError);
  });

  it("an agent step with no stub fails the run and names the missing stub", async () => {
    const t = harness(async (ctx) => (await ctx.agent("unstubbed", { prompt: "p" })).output);
    expect((await t.run()).error).toMatch(/no agent stub for step "unstubbed"/);
  });

  it("an array stub answers successive calls, its last entry repeating", async () => {
    const t = harness(
      async (ctx) => {
        const out: string[] = [];
        for (const i of [1, 2, 3]) out.push((await ctx.agent(`turn:${i}`, { prompt: "p" })).output);
        return out.join(",");
      },
      { agents: { "turn:*": ["first", "second"] } },
    );
    expect((await t.run()).outcome?.summary).toBe("first,second,second");
  });
});
