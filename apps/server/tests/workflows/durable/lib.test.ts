/**
 * The library functions over the kernel (`reviewLoop`, `iterate`) and the
 * unit-test harness itself (#435, decisions 22 and 23).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow, iterate, retryNote, reviewLoop, type IterateGate, type WorkflowContext } from "lastlight-workflow-engine/durable";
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
  }).then((r) => `${r.verdict}:${r.cycles}:${r.rejected}:${r.fixFailed}${r.reviewIncomplete ? ":review-incomplete" : ""}`);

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
        "reviewer_fix_*": "fixed",
        "reviewer_recheck_1": "VERDICT: REQUEST_CHANGES",
        "reviewer_recheck_2": "VERDICT: APPROVED",
      },
    });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:2:false:false");
    expect(t.calls.map((c) => c.step)).toEqual([
      "reviewer",
      "reviewer_fix_1",
      "reviewer_recheck_1",
      "reviewer_fix_2",
      "reviewer_recheck_2",
    ]);
  });

  it("stops at maxCycles with the last verdict", async () => {
    const t = harness(loop, {
      options: { maxCycles: 1 },
      agents: { "reviewer*": "VERDICT: REQUEST_CHANGES", "reviewer_fix_*": "fixed" },
    });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:1:false:false");
  });

  it("parks at the fix-cycle gate when enabled, and resumes into the fix after approval", async () => {
    const t = harness(loop, {
      options: { gate: true },
      agents: {
        reviewer: "VERDICT: REQUEST_CHANGES",
        "reviewer_fix_1": "fixed",
        "reviewer_recheck_1": "VERDICT: APPROVED",
      },
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.calls).toHaveLength(1);
    expect((await t.approve("fix_cycle:1")).outcome?.summary).toBe("APPROVED:1:false:false");
    // The review before the park ran once, not again on resume.
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_fix_1", "reviewer_recheck_1"]);
  });

  it("a rejected gate ends the loop as rejected", async () => {
    const t = harness(loop, { options: { gate: true }, agents: { reviewer: "VERDICT: REQUEST_CHANGES" } });
    await t.run();
    expect((await t.reject("fix_cycle:1")).outcome?.summary).toBe("REQUEST_CHANGES:0:true:false");
  });

  it("a failed fix turn stops the loop", async () => {
    const t = harness(loop, {
      agents: { reviewer: "VERDICT: REQUEST_CHANGES", "reviewer_fix_1": { success: false, error: "gave up" } },
    });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:1:false:true");
  });

  const crashed = { success: false, output: "", error: "provider 529 overloaded", stopReason: "error_fatal" } as const;

  it("a failed review is retried once; a retry that completes is the review (#655)", async () => {
    const t = harness(loop, { agents: { reviewer: crashed, reviewer_retry: "VERDICT: APPROVED" } });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:0:false:false");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_retry"]);
  });

  it("a review that ends cleanly but gives no verdict didn't complete: it's retried, not read as REQUEST_CHANGES (#655)", async () => {
    const vague = "I couldn't find the architect plan, so I've stopped here.";
    const t = harness(loop, { agents: { reviewer: vague, reviewer_retry: "VERDICT: APPROVED" } });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:0:false:false");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_retry"]);
    const s = harness(loop, { agents: { reviewer: vague, reviewer_retry: vague } });
    expect((await s.run()).outcome?.summary).toBe("REQUEST_CHANGES:0:false:false:review-incomplete");
    expect(s.calls.map((c) => c.step)).not.toContain("reviewer_fix_1");
  });

  it("a REQUEST_CHANGES only mentioned in prose, quoted or fenced is no verdict: the turn is retried (#655)", async () => {
    for (const vague of ["I considered REQUEST_CHANGES but didn't finish.", "> VERDICT: REQUEST_CHANGES", "```\nVERDICT: REQUEST_CHANGES\n```"]) {
      const t = harness(loop, { agents: { reviewer: vague, reviewer_retry: "VERDICT: APPROVED" } });
      expect((await t.run()).outcome?.summary, vague).toBe("APPROVED:0:false:false");
      expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_retry"]);
    }
  });

  it("the retry learns why the attempt failed, not what it said", async () => {
    const t = harness(loop, {
      agents: {
        reviewer: { success: false, output: "half a review: VERDICT: APPROVED maybe", error: "provider 529 overloaded", stopReason: "error_fatal" },
        reviewer_retry: "VERDICT: APPROVED",
      },
    });
    await t.run();
    const retried = t.calls.find((c) => c.step === "reviewer_retry")!.text;
    expect(retried).toContain("a previous attempt at this review didn't complete — it failed: provider 529 overloaded.");
    expect(retried).toContain("Review from scratch");
    expect(retried).not.toContain("half a review");
    expect(t.calls.find((c) => c.step === "reviewer")!.text).not.toContain("previous attempt");
  });

  it("a review that fails twice stops the loop before any fix: its output is not a review (#655)", async () => {
    const t = harness(loop, { agents: { reviewer: crashed, reviewer_retry: crashed } });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:0:false:false:review-incomplete");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_retry"]);
  });

  it("a failed review whose partial output says APPROVED is still a failure, not an approval (#655)", async () => {
    const said = { ...crashed, output: "VERDICT: APPROVED" };
    const t = harness(loop, { agents: { reviewer: said, reviewer_retry: said } });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:0:false:false:review-incomplete");
  });

  it("a re-review is retried the same way, and stops the loop when its retry fails too", async () => {
    const ok = harness(loop, {
      agents: { reviewer: "VERDICT: REQUEST_CHANGES", reviewer_fix_1: "fixed", reviewer_recheck_1: crashed, reviewer_recheck_1_retry: "VERDICT: APPROVED" },
    });
    expect((await ok.run()).outcome?.summary).toBe("APPROVED:1:false:false");
    expect(ok.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_fix_1", "reviewer_recheck_1", "reviewer_recheck_1_retry"]);
    const t = harness(loop, {
      agents: { reviewer: "VERDICT: REQUEST_CHANGES", reviewer_fix_1: "fixed", reviewer_recheck_1: crashed, reviewer_recheck_1_retry: crashed },
    });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:1:false:false:review-incomplete");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_fix_1", "reviewer_recheck_1", "reviewer_recheck_1_retry"]);
  });
});

describe("retryNote", () => {
  it("names the error, capped and on one line, or the missing verdict", () => {
    expect(retryNote({ success: true })).toContain("it ended without a verdict (no `VERDICT:` line)");
    expect(retryNote({ success: false, error: "line one\nline two" })).toContain("it failed: line one line two.");
    expect(retryNote({ success: false, stopReason: "error_timeout" })).toContain("it failed: error_timeout.");
    expect(retryNote({ success: false, error: "x".repeat(400) })).toContain(`${"x".repeat(300)}…`);
  });
});

describe("reviewLoop with a checklist step (the YAML loop messages)", () => {
  const MESSAGES = {
    cycleStart: "cycle {{cycle}}",
    approved: "ok {{cycle}}",
    requestChanges: "changes {{cycle}}/{{maxCycles}}",
    fixStart: "fixing {{cycle}}/{{maxCycles}}",
    maxCycles: "gave up after {{maxCycles}}",
    maxCyclesNote: true,
    fixFailed: "fix {{cycle}} failed",
    reviewIncomplete: "review {{cycle}} incomplete",
  };
  const stepLoop = (ctx: Ctx) =>
    reviewLoop(ctx, {
      name: "reviewer",
      review: { prompt: "review" },
      reReview: { prompt: "recheck" },
      fix: { prompt: "fix" },
      maxCycles: ctx.options.maxCycles,
      step: "reviewer",
      messages: MESSAGES,
      approvalGate: ctx.options.gate ? { gate: "post_reviewer", artifact: "v.md", message: "gate {{cycle}} {{gateKey}} {{x}}", vars: { x: "y" } } : undefined,
    }).then((r) => `${r.verdict}:${r.cycles}:${r.rejected}:${r.fixFailed}`);
  const n = (message: string, status: string, step = "reviewer", extra: Record<string, unknown> = {}) => ({ message, meta: { step, status, ...extra } });
  const phase = (step: string, status = "done") => ({ message: "", meta: { step, status, ledger: "phase" } });
  const recorded = (step: string) => ({ message: "", meta: { step, ledger: "phase" } });

  it("a row per fix and re-review (inserted, as the YAML reporter's insertStep), each review and good fix recorded in the phase history", async () => {
    const t = harness(stepLoop, {
      agents: { reviewer: "VERDICT: REQUEST_CHANGES", reviewer_fix_1: "fixed", reviewer_recheck_1: "VERDICT: APPROVED" },
    });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:1:false:false");
    expect(t.notifyCalls).toEqual([
      n("cycle 1", "running"),
      recorded("reviewer"),
      n("changes 1/2", "done"),
      n("fixing 1/2", "running", "reviewer_fix_1", { insert: { label: "Fix (cycle 1)" } }),
      phase("reviewer_fix_1"),
      n("cycle 2", "running", "reviewer_recheck_1", { insert: { label: "reviewer (cycle 2)" } }),
      n("ok 2", "done", "reviewer_recheck_1", { ledger: "phase" }),
    ]);
    // The turns defer their own phase entry; the reviews ask for the verdict-file fallback.
    for (const c of t.calls) expect(c.config.telemetry?.deferPhaseRecord).toBe(true);
  });

  it("max cycles: the last review's row blocked (recorded), and the same text as a note beside the checklist", async () => {
    const t = harness(stepLoop, { options: { maxCycles: 1 }, agents: { "reviewer*": "VERDICT: REQUEST_CHANGES", reviewer_fix_1: "fixed" } });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:1:false:false");
    expect(t.notifyCalls.slice(-2)).toEqual([n("gave up after 1", "blocked", "reviewer_recheck_1", { ledger: "phase" }), { message: "gave up after 1" }]);
  });

  it("a review that didn't complete, retried, marks its row failed with reviewIncomplete and records no phase entry; a re-review its own row", async () => {
    const t = harness(stepLoop, { agents: { reviewer: { success: false, error: "boom" }, reviewer_retry: { success: false, error: "boom" } } });
    await t.run();
    expect(t.notifyCalls).toEqual([n("cycle 1", "running"), n("review 1 incomplete", "failed")]);
    const r = harness(stepLoop, {
      agents: { reviewer: "VERDICT: REQUEST_CHANGES", reviewer_fix_1: "fixed", reviewer_recheck_1: { success: false }, reviewer_recheck_1_retry: { success: false } },
    });
    await r.run();
    expect(r.notifyCalls.at(-1)).toEqual(n("review 2 incomplete", "failed", "reviewer_recheck_1"));
    expect(r.notifyCalls.filter((c) => c.meta?.step === "reviewer_recheck_1" && c.meta.ledger)).toEqual([]);
  });

  it("a failed fix marks its row failed with on_fix_failed and records no phase entry", async () => {
    const t = harness(stepLoop, { agents: { reviewer: "VERDICT: REQUEST_CHANGES", reviewer_fix_1: { success: false } } });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:1:false:true");
    expect(t.notifyCalls.at(-1)).toEqual(n("fix 1 failed", "failed", "reviewer_fix_1"));
    expect(t.notifyCalls.filter((c) => c.meta?.step === "reviewer_fix_1" && c.meta.ledger)).toEqual([]);
  });

  it("the gate holds the current review's row, after its phase entry; its message rendered with cycle, gateKey and the caller's vars", async () => {
    const t = harness(stepLoop, { options: { gate: true }, agents: { reviewer: "VERDICT: REQUEST_CHANGES" } });
    expect((await t.run()).status).toBe("parked");
    const [gate] = t.approvalRequests;
    expect(gate).toMatchObject({ gate: "post_reviewer:1", step: "reviewer", artifact: "v.md" });
    expect(gate!.message!("a1")).toBe("gate 1 post_reviewer y");
    // Nothing past the gate yet: no "changes" note before the human decides.
    expect(t.notifyCalls).toEqual([n("cycle 1", "running"), recorded("reviewer")]);
  });
});

describe("reviewLoop: the reviewer-verdict.md fallback (the YAML loop's verdictReader)", () => {
  const loop = (ctx: Ctx) =>
    reviewLoop(ctx, { name: "reviewer", review: { prompt: "review" }, reReview: { prompt: "recheck" }, fix: { prompt: "fix" }, maxCycles: 2 }).then(
      (r) => `${r.verdict}:${r.cycles}:${r.last.success}`,
    );
  const reader = (verdict: "APPROVED" | "REQUEST_CHANGES") => {
    const reads: Array<{ repo: string; issueDir: string; taskId: string }> = [];
    return {
      reads,
      verdictReader: {
        read: ({ repo, issueDir, taskId }: { repo: string; issueDir: string; taskId: string }) => {
          reads.push({ repo, issueDir, taskId });
          return { verdict, viaFallback: false };
        },
      },
    };
  };
  const vars = { repo: "widgets", issueDir: ".lastlight/issue-1", taskId: "widgets-1-build" };

  it("a soft review with no VERDICT marker takes the file's APPROVED: no fix cycle, read once (a replay re-reads nothing)", async () => {
    const r = reader("APPROVED");
    const t = harness(loop, {
      vars,
      services: { verdictReader: r.verdictReader },
      agents: { reviewer: { success: false, output: "wrote the verdict file", stopReason: "unknown" } },
    });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:0:true");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer"]);
    expect(r.reads).toEqual([vars]);
    await t.restart();
    expect(r.reads).toHaveLength(1);
  });

  it("a hard failure is never masked by a (stale) file: the loop stops as a failed review (#655)", async () => {
    const r = reader("APPROVED");
    const t = harness(loop, {
      vars,
      services: { verdictReader: r.verdictReader },
      agents: {
        reviewer: { success: false, output: "", error: "sandbox died", stopReason: "error_fatal" },
        reviewer_retry: { success: false, output: "", error: "sandbox died", stopReason: "error_fatal" },
        reviewer_fix_1: "ok",
        reviewer_recheck_1: "VERDICT: APPROVED",
      },
    });
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:0:false");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_retry"]);
    expect(r.reads).toEqual([]);
  });

  it("a marker in stdout wins: the file is not read", async () => {
    const r = reader("APPROVED");
    const t = harness(loop, { vars, services: { verdictReader: r.verdictReader }, agents: { reviewer: "VERDICT: APPROVED" } });
    await t.run();
    expect(r.reads).toEqual([]);
  });

  it("the re-review too: a soft re-review with no marker takes the file's verdict", async () => {
    const r = reader("APPROVED");
    const t = harness(loop, {
      vars,
      services: { verdictReader: r.verdictReader },
      agents: { reviewer: "VERDICT: REQUEST_CHANGES", reviewer_fix_1: "ok", reviewer_recheck_1: { success: true, output: "" } },
    });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:1:true");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_fix_1", "reviewer_recheck_1"]);
    expect(r.reads).toHaveLength(1);
  });

  it("a hard-failed re-review is not masked either", async () => {
    const r = reader("APPROVED");
    const t = harness(loop, {
      vars,
      services: { verdictReader: r.verdictReader },
      agents: {
        reviewer: "VERDICT: REQUEST_CHANGES",
        "reviewer_fix_*": "ok",
        "reviewer_recheck_*": { success: false, output: "", error: "terminated", stopReason: "error_fatal" },
      },
    });
    // The first re-review that fails twice ends the loop (#655): no second fix.
    expect((await t.run()).outcome?.summary).toBe("REQUEST_CHANGES:1:false");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_fix_1", "reviewer_recheck_1", "reviewer_recheck_1_retry"]);
    expect(r.reads).toEqual([]);
  });

  it("a verdict file this turn didn't write is an earlier attempt's or cycle's, not recovered: the turn is retried (#655)", async () => {
    const r = reader("REQUEST_CHANGES");
    const t = harness(loop, {
      vars,
      services: { verdictReader: r.verdictReader },
      agents: {
        reviewer: "VERDICT: REQUEST_CHANGES",
        reviewer_fix_1: "fixed",
        // Ended without a marker, and wrote no notes: the file is last cycle's.
        reviewer_recheck_1: { success: false, output: "", stopReason: "unknown", notesWritten: [] },
        reviewer_recheck_1_retry: "VERDICT: APPROVED",
      },
    });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:1:true");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_fix_1", "reviewer_recheck_1", "reviewer_recheck_1_retry"]);
  });

  it("a verdict file this turn wrote is recovered, even word for word the same as last cycle's: another fix cycle, not a retry", async () => {
    // A re-review that writes the very same REQUEST_CHANGES (nothing changed), its reply without the marker.
    const r = reader("REQUEST_CHANGES");
    const t = harness(loop, {
      vars,
      services: { verdictReader: r.verdictReader },
      agents: {
        reviewer: "VERDICT: REQUEST_CHANGES",
        "reviewer_fix_*": "fixed",
        reviewer_recheck_1: { success: true, output: "Same findings as before; see the verdict file.", notesWritten: ["reviewer-verdict.md"] },
        reviewer_recheck_2: "VERDICT: APPROVED",
      },
    });
    expect((await t.run()).outcome?.summary).toBe("APPROVED:2:true");
    expect(t.calls.map((c) => c.step)).toEqual(["reviewer", "reviewer_fix_1", "reviewer_recheck_1", "reviewer_fix_2", "reviewer_recheck_2"]);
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
    const t = harness(body, { agents: { "qa_iter_1": "working", "qa_iter_2": "DONE" }, bash: { "qa_iter_1_check": { success: false } } });
    expect((await t.run()).outcome?.summary).toBe("true:2:false:DONE");
  });

  it("stops when the untilBash check exits 0", async () => {
    const t = harness(body, { agents: { "qa_iter_*": "working" }, bash: { "qa_iter_1_check": { success: true } } });
    expect((await t.run()).outcome?.summary).toBe("true:1:false:working");
  });

  it("feeds the previous rounds' output into the next round", async () => {
    const t = harness(body, {
      prompts: { qa: "round {{iteration}} after [{{previousOutput}}]" },
      agents: { "qa_iter_1": "one", "qa_iter_2": "two", "qa_iter_3": "DONE" },
      bash: { "qa_iter_*_check": { success: false } },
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
      agents: { "qa_iter_1": { success: false, stopReason: "unknown" }, "qa_iter_1_retry": "DONE" },
    });
    expect((await t.run()).outcome?.summary).toBe("true:1:false:DONE");
  });

  it("gives up after maxIterations without completing", async () => {
    const t = harness(body, { agents: { "qa_iter_*": "nope" }, bash: { "qa_iter_*_check": { success: false } } });
    expect((await t.run()).outcome?.summary).toBe("false:3:false:nope");
  });

  const gated = (gate: Partial<IterateGate> = {}) => (ctx: Ctx) =>
    iterate(ctx, {
      name: "ask",
      maxIterations: 2,
      agent: ({ iteration, reply, exchanges }) => ({
        prompt: "ask",
        vars: { iteration, reply: reply ?? "", seen: exchanges.map((e) => `${e.iteration}:${e.output}=${e.decision.reply ?? ""}@${e.decision.by ?? ""}`).join(",") },
      }),
      until: (out) => out.includes("READY"),
      gate: { kind: "reply", ...gate },
    }).then((r) => `${r.completed}:${r.iterations}:${r.failed}:${r.exchanges.map((e) => e.decision.reply).join("|")}`);

  it("a reply gate between rounds: names the gate after the round, and hands the reply and every exchange to the next round", async () => {
    const t = harness(gated({ message: "round {{iteration}}/{{maxIterations}} id {{approvalId}}" }), {
      prompts: { ask: "r{{iteration}} reply=[{{reply}}] seen=[{{seen}}]" },
      agents: { ask_iter_1: "Q1?", ask_iter_2: "READY" },
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.approvalRequests).toHaveLength(1);
    expect(t.approvalRequests[0]).toMatchObject({ gate: "ask_iter_1", kind: "reply", summary: "Loop ask iteration 1/2 complete." });
    expect(t.approvalRequests[0]!.step).toBeUndefined();
    expect(t.approvalRequests[0]!.message!("a-1")).toBe("round 1/2 id a-1");
    await t.reply("ask_iter_1", "use pg", { by: "alice", at: "2026-01-01T00:00:00.000Z" });
    expect(t.state().outcome?.summary).toBe("true:2:false:use pg");
    expect(t.calls.map((c) => c.text)).toEqual(["r1 reply=[] seen=[]", "r2 reply=[use pg] seen=[1:Q1?=use pg@alice]"]);
    // No `step`: the loop touches no checklist.
    expect(t.notifyCalls).toEqual([]);
  });

  it("a function message is posted as written (agent output is never a template), and `step` re-marks the step running once answered", async () => {
    const t = harness(gated({ step: "ask", message: ({ iteration, output }) => `${iteration}: ${output}` }), {
      agents: { ask_iter_1: "Q {{x}}", ask_iter_2: "READY" },
    });
    await t.run();
    expect(t.approvalRequests[0]).toMatchObject({ step: "ask" });
    expect(t.approvalRequests[0]!.message!("a-1")).toBe("1: Q {{x}}");
    await t.reply("ask_iter_1", "ok");
    expect(t.notifyCalls).toEqual([{ message: "", meta: { step: "ask", status: "running" } }]);
    expect(t.executed()).toContain("notify:ask_iter_1:answered");
  });

  it("no gate after the last round by default; `afterLastRound` gates it too and records the answer", async () => {
    const plain = harness(gated(), { agents: { "ask_iter_*": "Q?" } });
    await plain.run();
    await plain.reply("ask_iter_1", "a1");
    expect(plain.state().outcome?.summary).toBe("false:2:false:a1");
    expect(plain.approvalRequests.map((a) => a.gate)).toEqual(["ask_iter_1"]);

    const last = harness(gated({ afterLastRound: true }), { agents: { "ask_iter_*": "Q?" } });
    await last.run();
    await last.reply("ask_iter_1", "a1");
    expect(last.state().status).toBe("parked");
    await last.reply("ask_iter_2", "a2");
    expect(last.state().outcome?.summary).toBe("false:2:false:a1|a2");
  });

  it("a rejected gate fails the loop, the rejection kept in `exchanges`", async () => {
    const t = harness(gated(), { agents: { "ask_iter_*": "Q?" } });
    await t.run();
    await t.reject("ask_iter_1", "timed out");
    expect(t.state().outcome?.summary).toBe("false:1:true:");
  });

  it("a soft round that survives its retries under `then: complete` completes the loop", async () => {
    const t = harness(
      (ctx) =>
        iterate(ctx, {
          name: "s",
          maxIterations: 3,
          agent: () => ({ prompt: "p" }),
          onSoftFailure: { retries: 2, then: "complete" },
        }).then((r) => `${r.completed}:${r.softCompleted}:${r.iterations}`),
      { agents: { "s_iter_*": { success: false, stopReason: "unknown" } } },
    );
    expect((await t.run()).outcome?.summary).toBe("true:true:1");
    expect(t.calls.map((c) => c.step)).toEqual(["s_iter_1", "s_iter_1_retry", "s_iter_1_retry_2"]);
  });
});

describe("iterate: the YAML `until` + `until_bash` pairing (the fix loop)", () => {
  const fixLoop = (ctx: Ctx) =>
    iterate(ctx, {
      name: "fix",
      maxIterations: 2,
      agent: () => ({ prompt: "fix", parse: (out: string) => out.length }),
      until: (out) => out.includes("pushed"),
      untilBash: { command: "bash .git/gate.sh", timeoutSeconds: 900, access: "repo-write" },
    }).then((r) => `${r.completed}:${r.iterations}:${r.last?.value}`);

  it("`until` is asked first: a match runs no check", async () => {
    const t = harness(fixLoop, { agents: { "fix_iter_1": "pushed" } });
    expect((await t.run()).outcome?.summary).toBe("true:1:6");
    expect(t.calls.map((c) => c.step)).toEqual(["fix_iter_1"]);
  });

  it("the check is a condition step in the checkout: the run's access, its timeout, no transcript, `conditionCheck` telemetry", async () => {
    const seen: Array<{ access?: string; timeout?: number; writeSession?: boolean; condition?: boolean }> = [];
    const t = harness(fixLoop, {
      agents: { "fix_iter_*": "nope" },
      bash: {
        "fix_iter_*_check": (call) => {
          seen.push({
            access: call.opts.githubAccess?.profile,
            timeout: call.opts.timeoutSeconds,
            writeSession: call.opts.writeSession,
            condition: call.config.telemetry?.conditionCheck,
          });
          return { success: call.call === 2 };
        },
      },
    });
    expect((await t.run()).outcome?.summary).toBe("true:2:4");
    expect(t.calls.map((c) => c.step)).toEqual(["fix_iter_1", "fix_iter_1_check", "fix_iter_2", "fix_iter_2_check"]);
    expect(seen).toEqual([
      { access: "repo-write", timeout: 900, writeSession: false, condition: true },
      { access: "repo-write", timeout: 900, writeSession: false, condition: true },
    ]);
  });
});

describe("iterate: a round that defers its phase entry (`deferPhaseRecord`)", () => {
  const deferred = (ctx: Ctx) =>
    iterate(ctx, {
      name: "fix",
      maxIterations: 2,
      agent: () => ({ prompt: "fix", deferPhaseRecord: true }),
      until: (out) => out.includes("pushed"),
      onSoftFailure: { retries: 1, then: "fail" },
    }).then((r) => `${r.completed}:${r.iterations}:${r.failed}`);
  const ledger = (t: { notifyCalls: Array<{ meta?: unknown }> }) =>
    t.notifyCalls.filter((c) => (c.meta as { ledger?: string } | undefined)?.ledger).map((c) => c.meta);

  it("a successful round records its own entry once it ends, under the step that ran; a replay records nothing", async () => {
    const t = harness(deferred, {
      agents: { fix_iter_1: "nope", fix_iter_2: { success: false, stopReason: "unknown" }, fix_iter_2_retry: "pushed" },
    });
    expect((await t.run()).outcome?.summary).toBe("true:2:false");
    expect(t.calls.map((c) => c.config.telemetry?.deferPhaseRecord)).toEqual([true, true, true]);
    expect(ledger(t)).toEqual([
      { step: "fix_iter_1", ledger: "phase" },
      { step: "fix_iter_2_retry", ledger: "phase" },
    ]);
    const posted = t.notifyCalls.length;
    await t.restart();
    expect(t.notifyCalls).toHaveLength(posted);
  });

  it("a failed round records none, as the YAML loop", async () => {
    const t = harness(deferred, { agents: { fix_iter_1: { success: false, output: "", error: "sandbox died" } } });
    expect((await t.run()).outcome?.summary).toBe("false:1:true");
    expect(ledger(t)).toEqual([]);
  });

  it("without `deferPhaseRecord` a round sends no ledger note (the projection records it)", async () => {
    const t = harness(
      (ctx) => iterate(ctx, { name: "qa", maxIterations: 1, agent: () => ({ prompt: "qa" }), until: () => true }).then(String),
      { agents: { qa_iter_1: "ok" } },
    );
    await t.run();
    expect(t.notifyCalls).toEqual([]);
  });
});

describe("agent steps: the turn hook (the YAML `onPhaseEnd`)", () => {
  it("runs inside the step after the turn, its return recorded on the result; a replay runs it again never", async () => {
    const hookCalls: string[] = [];
    const t = harness(
      async (ctx) => {
        const r = await ctx.agent("diagnose", { prompt: "d", turnHook: "harvest" });
        const missing = await ctx.agent("other", { prompt: "o", turnHook: "not-wired" });
        return `${JSON.stringify(r.hook)}:${missing.hook === undefined}`;
      },
      {
        agents: { diagnose: "class=flaky", other: "x" },
        services: {
          turnHooks: {
            harvest: async ({ step, result, runId }) => {
              hookCalls.push(`${runId}/${step}:${result.output}`);
              return { drained: step };
            },
          },
        },
      },
    );
    expect((await t.run()).outcome?.summary).toBe('{"drained":"diagnose"}:true');
    expect(hookCalls).toEqual(["test-lib-test/diagnose:class=flaky"]);
    await t.restart();
    expect(hookCalls).toHaveLength(1);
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
