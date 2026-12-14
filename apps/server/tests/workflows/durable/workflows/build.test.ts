/**
 * The `build` port (#435 Phase 2) on the in-memory engine: guardrails with its
 * BLOCKED stop and the bootstrap bypass, the harness-run gate command, the
 * architect and its `post_architect` gate, the executor, the reviewer ⇄ fix
 * loop and its `post_reviewer` gate, then the PR, every message an edit of the
 * one status checklist and every phase-history entry where the YAML engine
 * writes it.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { renderTemplate, type TemplateContext } from "lastlight-workflow-engine";
import { workflowTest, type StubCall, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";
import { getWorkflow } from "#src/workflows/loader.js";
import { stepsFromPhases } from "#src/notify/model.js";
import { ISSUE_THREAD_WORKFLOWS } from "#src/engine/issue-dispatch.js";
import { configOptionLayer } from "#src/workflows/durable/workflows/index.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import {
  ARCHITECT_GATE_MESSAGE,
  ARCHITECT_MESSAGES,
  configLayer,
  definition,
  EXECUTOR_MESSAGES,
  GATE_BLOCKED,
  GATE_COMMAND,
  GATE_MESSAGES,
  GUARDRAILS_BLOCKED,
  GUARDRAILS_MESSAGES,
  isBootstrapTask,
  options,
  PR_MESSAGES,
  REVIEW_GATE_MESSAGE,
  REVIEW_MESSAGES,
} from "#src/workflows/durable/workflows/build.js";

const vars = {
  owner: "acme",
  repo: "widget",
  issueNumber: 12,
  issueTitle: "Add a multiply helper",
  issueLabels: ["ready-for-agent"],
  issueBody: "",
  branch: "lastlight/12-add-a-multiply-helper",
  baseBranch: "main",
  issueDir: ".lastlight/issue-12",
  externalizeArtifacts: false,
  botMention: "@last-light",
  contextSnapshot: "Repo: acme/widget#12",
  bootstrapLabel: "lastlight:bootstrap",
  gate: { timeoutSeconds: 600, maxTimeoutSeconds: 3600, phaseTimeoutSeconds: 1800 },
  taskId: "widget-12-build",
};
const PROMPTS = ["guardrails", "architect", "executor", "reviewer", "re-reviewer", "fix", "pr"].map((p) => `prompts/${p}.md`);
const prompts = Object.fromEntries(PROMPTS.map((p) => [p, readFileSync(new URL(`../../../../workflows/${p}`, import.meta.url), "utf8")]));

const APPROVED = "VERDICT: APPROVED\n\nLooks good.";
const CHANGES = "VERDICT: REQUEST_CHANGES\n\nDocument it.";
const PR = "PR #7 https://github.com/acme/widget/pull/7";
const READY = "READY — full test suite passed (exit 0) in 3s";

const OPTS = { phaseTimeoutSeconds: 1800 };
const make = (agents: NonNullable<WorkflowTestOptions["agents"]> = {}, opts: Partial<WorkflowTestOptions> = {}) =>
  workflowTest(definition, {
    vars,
    prompts,
    options: OPTS,
    agents: { guardrails: "GATE_PENDING — gate written", architect: "Plan written", executor: "Implemented", reviewer: APPROVED, pr: PR, ...agents },
    bash: { guardrails_gate: READY },
    ...opts,
  });
const render = (template: string, extra: Record<string, unknown> = {}) =>
  renderTemplate(template, { ...vars, ...extra } as unknown as TemplateContext);
const note = (step: string, status: string, message = "", ledger?: string) => ({
  message,
  meta: { step, status, ...(ledger ? { ledger } : {}) },
});
const skipped = (...steps: string[]) => steps.map((s) => note(s, "skipped"));

/** The happy path's checklist, guardrails through executor. */
const THROUGH_EXECUTOR = [
  note("guardrails", "running"),
  note("guardrails", "done", GUARDRAILS_MESSAGES.onSuccess, "phase"),
  note("guardrails_gate", "running", render(GATE_MESSAGES.onStart!)),
  note("guardrails_gate", "done", render(GATE_MESSAGES.onSuccess!), "phase"),
  note("architect", "running"),
  note("architect", "done", render(ARCHITECT_MESSAGES.onSuccess!), "phase"),
  note("executor", "running", EXECUTOR_MESSAGES.onStart),
  note("executor", "done", render(EXECUTOR_MESSAGES.onSuccess!), "phase"),
];

describe("build port: guardrails", () => {
  it("BLOCKED stops the run: the step blocked with the rule's message (its row failed), every later step skipped, no other turn", async () => {
    const t = make({ guardrails: "Missing a test runner.\nBLOCKED" });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: GUARDRAILS_BLOCKED.message });
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails"]);
    expect(t.notifyCalls).toEqual([
      note("guardrails", "running"),
      note("guardrails", "blocked", GUARDRAILS_BLOCKED.message, "failed"),
      ...skipped("guardrails_gate", "architect", "executor", "reviewer", "pr"),
    ]);
    // Deferred: the projection writes no phase entry for a BLOCKED step.
    expect(t.calls[0]!.config.telemetry?.deferPhaseRecord).toBe(true);
  });

  it.each([
    ["the bootstrap label", { issueLabels: ["lastlight:bootstrap"] }],
    ["a `guardrails:` title", { issueTitle: "Guardrails: add a test runner" }],
    ["a `[guardrails]` title", { issueTitle: "[guardrails] add lint" }],
  ])("a bootstrap task (%s) bypasses BLOCKED: the bypass note, then the build goes on", async (_label, extra) => {
    const t = make({ guardrails: "BLOCKED: no tests" }, { vars: { ...vars, ...extra }, bash: { guardrails_gate: "BLOCKED — no gate" } });
    const r = await t.run();
    expect(r.outcome).toMatchObject({ success: true, terminalPhase: "complete" });
    const bypass = { message: render(GUARDRAILS_BLOCKED.bypassMessage, extra) };
    const gateBypass = { message: render(GATE_BLOCKED.bypassMessage, extra) };
    expect(t.notifyCalls.slice(0, 6)).toEqual([
      note("guardrails", "running"),
      bypass,
      note("guardrails", "done", GUARDRAILS_MESSAGES.onSuccess, "phase"),
      note("guardrails_gate", "running", render(GATE_MESSAGES.onStart!)),
      gateBypass,
      note("guardrails_gate", "done", render(GATE_MESSAGES.onSuccess!), "phase"),
    ]);
  });

  it("a failed guardrails turn fails the step and skips the rest", async () => {
    const t = make({ guardrails: { success: false, error: "sandbox died" } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "sandbox died" });
    expect(t.notifyCalls).toEqual([note("guardrails", "running"), note("guardrails", "failed"), ...skipped("guardrails_gate", "architect", "executor", "reviewer", "pr")]);
  });

  it("isBootstrapTask: label, or a case-insensitive title prefix", () => {
    expect(isBootstrapTask({ issueLabels: ["lastlight:bootstrap"] })).toBe(true);
    expect(isBootstrapTask({ issueTitle: "GUARDRAILS: x" })).toBe(true);
    expect(isBootstrapTask({ issueTitle: "Fix guardrails: x" })).toBe(false);
    expect(isBootstrapTask({})).toBe(false);
  });
});

describe("build port: guardrails_gate", () => {
  it("runs the YAML command rendered with issueDir and gate.timeoutSeconds, under the phase timeout", async () => {
    const t = make();
    await t.run();
    const gate = t.calls.find((c) => c.step === "guardrails_gate")!;
    expect(gate.kind).toBe("bash");
    expect(gate.text).toBe(render(GATE_COMMAND));
    expect(gate.text).toContain("dir='.lastlight/issue-12'\nlimit='600'\n");
    expect(gate.config.telemetry?.deferPhaseRecord).toBe(true);
  });

  it("BLOCKED from the suite stops the run before the architect", async () => {
    const t = make({}, { bash: { guardrails_gate: "BLOCKED — full test suite failed (exit 1)" } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: GATE_BLOCKED.message });
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails", "guardrails_gate"]);
    expect(t.notifyCalls.slice(3)).toEqual([
      note("guardrails_gate", "blocked", GATE_BLOCKED.message, "failed"),
      ...skipped("architect", "executor", "reviewer", "pr"),
    ]);
  });

  it("'already verified' (READY from an earlier run's status.md) is a plain READY: the build goes on", async () => {
    const t = make({}, { bash: { guardrails_gate: "READY — guardrails already verified (the full test suite passed on an earlier run)" } });
    expect((await t.run()).outcome).toMatchObject({ success: true });
  });

  it("a command that exits non-zero (the gate machinery broke) fails the step", async () => {
    const t = make({}, { bash: { guardrails_gate: { success: false, error: "exit 2" } } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "exit 2" });
    expect(t.notifyCalls.slice(3)).toEqual([note("guardrails_gate", "failed"), ...skipped("architect", "executor", "reviewer", "pr")]);
  });
});

describe("build port: architect, executor, reviewer, pr", () => {
  it("the happy path: every turn's prompt, model, skills and timeout; approved first time; the PR link and terminal marker", async () => {
    const seen: StubCall[] = [];
    const rec = (out: string) => (c: StubCall) => (seen.push(c), out);
    const t = make({ guardrails: rec("ok"), architect: rec("Plan"), executor: rec("Done"), reviewer: rec(APPROVED), pr: rec(PR) }, {
      bash: { guardrails_gate: rec(READY) },
      options: {
        ...OPTS,
        guardrailsModel: "m/g",
        architectModel: "m/a",
        architectVariant: "high",
        executorModel: "m/e",
        reviewerModel: "m/r",
        prModel: "m/p",
        autonomyMerge: { configured: "auto", effective: "auto", auto: true },
      },
    });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: "PR opened", terminalPhase: "complete", prNumber: 7 });
    expect(t.calls.map((c) => [c.step, c.config.model])).toEqual([
      ["guardrails", "m/g"],
      ["guardrails_gate", undefined],
      ["architect", "m/a"],
      ["executor", "m/e"],
      ["reviewer", "m/r"],
      ["pr", "m/p"],
    ]);
    const call = (s: string) => t.calls.find((c) => c.step === s)!;
    expect(call("architect").config.variant).toBe("high");
    expect(call("guardrails").text).toContain("Repo: acme/widget#12");
    expect(call("architect").text).toContain("Repo: acme/widget#12");
    expect(call("executor").config.skillPaths?.map((p) => p.split("/").at(-1))).toEqual(["building"]);
    expect(call("reviewer").config.skillPaths?.map((p) => p.split("/").at(-1))).toEqual(["code-review", "building"]);
    expect(Object.fromEntries(seen.map((c) => [c.step, [c.opts.timeoutSeconds, c.opts.githubAccess?.profile]]))).toEqual({
      guardrails: [1800, "repo-write"],
      guardrails_gate: [1800, "repo-write"],
      architect: [undefined, "repo-write"],
      executor: [1800, "repo-write"],
      reviewer: [1800, "repo-write"],
      pr: [undefined, "repo-write"],
    });
    // `{{review.*}}` and `{{autonomyMerge.auto}}` reach the PR prompt.
    expect(call("pr").text).not.toContain("unresolved reviewer");
    expect(t.notifyCalls).toEqual([
      ...THROUGH_EXECUTOR,
      note("reviewer", "running", render(REVIEW_MESSAGES.cycleStart, { cycle: 1 })),
      note("reviewer", "done", render(REVIEW_MESSAGES.approved, { cycle: 1 }), "phase"),
      note("pr", "running", PR_MESSAGES.onStart),
      note("pr", "done", "", "phase"),
      note("pr", "done", "[PR #7](https://github.com/acme/widget/pull/7)"),
    ]);
  });

  it("autonomyMerge renders into the PR prompt only when auto (a human's build parks the PR)", async () => {
    const auto = make({}, { options: { ...OPTS, autonomyMerge: { configured: "auto", effective: "auto", auto: true } } });
    await auto.run();
    const human = make();
    await human.run();
    const pr = (t: ReturnType<typeof make>) => t.calls.find((c) => c.step === "pr")!.text;
    expect(pr(auto)).not.toEqual(pr(human));
    expect(pr(human)).toBe(renderTemplate(prompts["prompts/pr.md"]!, { ...vars, review: { approved: true, cycles: 0 }, autonomyMerge: { configured: "none", effective: "none", auto: false } } as unknown as TemplateContext));
  });

  it("REQUEST_CHANGES → fix → re-review APPROVED: YAML ledger names, the fix on its own model, the cycle in the prompts", async () => {
    const t = make({ reviewer: CHANGES, reviewer_fix_1: "Fixed", reviewer_recheck_1: APPROVED }, { options: { ...OPTS, fixModel: "m/f" } });
    expect((await t.run()).outcome).toMatchObject({ success: true, prNumber: 7 });
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails", "guardrails_gate", "architect", "executor", "reviewer", "reviewer_fix_1", "reviewer_recheck_1", "pr"]);
    const fix = t.calls.find((c) => c.step === "reviewer_fix_1")!;
    expect(fix.config.model).toBe("m/f");
    expect(fix.text).toContain("fix cycle 1");
    expect(t.calls.find((c) => c.step === "reviewer_recheck_1")!.text).toContain("RE-REVIEW");
    expect(t.calls.find((c) => c.step === "pr")!.text).toBe(
      renderTemplate(prompts["prompts/pr.md"]!, { ...vars, review: { approved: true, cycles: 1 }, autonomyMerge: { configured: "none", effective: "none", auto: false } } as unknown as TemplateContext),
    );
    // The YAML loop's checklist: a row per fix and re-review, inserted above PR.
    expect(t.notifyCalls.slice(THROUGH_EXECUTOR.length, -3)).toEqual([
      note("reviewer", "running", render(REVIEW_MESSAGES.cycleStart, { cycle: 1 })),
      { message: "", meta: { step: "reviewer", ledger: "phase" } },
      note("reviewer", "done", render(REVIEW_MESSAGES.requestChanges, { cycle: 1, maxCycles: 2 })),
      { message: render(REVIEW_MESSAGES.fixStart, { cycle: 1, maxCycles: 2 }), meta: { step: "reviewer_fix_1", status: "running", insert: { label: "Fix (cycle 1)" } } },
      note("reviewer_fix_1", "done", "", "phase"),
      { message: render(REVIEW_MESSAGES.cycleStart, { cycle: 2 }), meta: { step: "reviewer_recheck_1", status: "running", insert: { label: "Reviewer (cycle 2)" } } },
      note("reviewer_recheck_1", "done", render(REVIEW_MESSAGES.approved, { cycle: 2 }), "phase"),
    ]);
    // Every loop turn defers its phase entry (the notes above record it).
    for (const c of t.calls.filter((c) => c.step.startsWith("reviewer"))) expect(c.config.telemetry?.deferPhaseRecord).toBe(true);
  });

  it("max cycles: blocked with on_max_cycles (and the note), then the PR with review.approved false", async () => {
    const t = make({ reviewer: CHANGES, "reviewer_fix_*": "Fixed", "reviewer_recheck_*": CHANGES });
    expect((await t.run()).outcome).toMatchObject({ success: true });
    expect(t.calls.filter((c) => c.step.startsWith("reviewer_fix_"))).toHaveLength(2);
    const msg = render(REVIEW_MESSAGES.maxCycles, { cycle: 2, maxCycles: 2 });
    expect(t.notifyCalls).toContainEqual(note("reviewer_recheck_2", "blocked", msg, "phase"));
    expect(t.notifyCalls).toContainEqual({ message: msg });
    expect(t.calls.find((c) => c.step === "pr")!.text).toContain("unresolved");
  });

  it("a failed fix: on_fix_failed, the PR still opens, and the run fails with no terminal marker", async () => {
    const t = make({ reviewer: CHANGES, reviewer_fix_1: { success: false, error: "gave up" } });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: "reviewer fix cycle 1 failed" });
    expect(t.calls.map((c) => c.step).at(-1)).toBe("pr");
    expect(t.notifyCalls).toContainEqual(note("reviewer_fix_1", "failed", render(REVIEW_MESSAGES.fixFailed, { cycle: 1 })));
    // No phase entry for the failed fix (the YAML ledger writes none).
    expect(t.notifyCalls.filter((c) => c.meta?.step === "reviewer_fix_1" && c.meta.ledger)).toEqual([]);
    expect(t.notifyCalls.at(-1)).toEqual(note("pr", "done", "", "phase"));
  });

  it("an executor failure skips reviewer and pr", async () => {
    const t = make({ executor: { success: false, error: "oom" } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "oom" });
    expect(t.notifyCalls.slice(-3)).toEqual([note("executor", "failed"), ...skipped("reviewer", "pr")]);
  });
});

describe("build port: approval gates (frozen options)", () => {
  const gated = (gates: { post_architect?: boolean; post_reviewer?: boolean }, agents: NonNullable<WorkflowTestOptions["agents"]> = {}) =>
    make(agents, { options: { ...OPTS, approvalGates: { post_architect: false, post_reviewer: false, ...gates } } });

  it("post_architect on: parks after the architect, holding its step; approved, the step is done with no note and the build goes on", async () => {
    const t = gated({ post_architect: true });
    expect((await t.run()).status).toBe("parked");
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails", "guardrails_gate", "architect"]);
    const [gate] = t.approvalRequests;
    expect(gate).toMatchObject({
      gate: "post_architect",
      kind: "approve",
      step: "architect",
      artifact: "architect-plan.md",
      summary: "architect complete — awaiting post_architect approval.",
    });
    expect(gate!.message!("ap-1")).toBe(render(ARCHITECT_GATE_MESSAGE, { approvalId: "ap-1" }));
    // No phase entry for the architect before the gate (the YAML records it once passed).
    expect(t.notifyCalls.at(-1)).toEqual(note("architect", "running"));
    await t.restart();
    expect(t.state().status).toBe("parked");
    const r = await t.approve("post_architect");
    expect(r.outcome).toMatchObject({ success: true, prNumber: 7 });
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails", "guardrails_gate", "architect", "executor", "reviewer", "pr"]);
    expect(t.notifyCalls).toContainEqual(note("architect", "done", "", "phase"));
  });

  it("post_architect rejected: the run fails where it stands", async () => {
    const t = gated({ post_architect: true });
    await t.run();
    const r = await t.reject("post_architect", "wrong approach");
    expect(r.outcome).toEqual({ success: false, summary: "Rejected: wrong approach" });
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails", "guardrails_gate", "architect"]);
  });

  it("post_reviewer on: parks before the fix with on_pause_for_approval, holding the reviewer step", async () => {
    const t = gated({ post_reviewer: true }, { reviewer: CHANGES, reviewer_fix_1: "Fixed", reviewer_recheck_1: APPROVED });
    expect((await t.run()).status).toBe("parked");
    const [gate] = t.approvalRequests;
    expect(gate).toMatchObject({ gate: "post_reviewer:1", step: "reviewer", artifact: "reviewer-verdict.md" });
    expect(gate!.message!("ap-2")).toBe(render(REVIEW_GATE_MESSAGE, { approvalId: "ap-2", cycle: 1, maxCycles: 2, gateKey: "post_reviewer" }));
    expect((await t.approve("post_reviewer:1")).outcome).toMatchObject({ success: true });
    expect(t.calls.map((c) => c.step).slice(-3)).toEqual(["reviewer_fix_1", "reviewer_recheck_1", "pr"]);
  });

  it("the gates are the run's FROZEN options: they hold across a restart and resume whatever config says now", async () => {
    // Options are resolved once at dispatch (`resolveWorkflowOptions`) and stored
    // with the run; nothing in the port reads config (lint rule
    // `durable-ports-no-live-config`), so a resumed execution sees the same map.
    const t = gated({ post_architect: true, post_reviewer: true }, { reviewer: CHANGES, reviewer_fix_1: "Fixed", reviewer_recheck_1: APPROVED });
    await t.run();
    await t.restart();
    await t.approve("post_architect");
    expect(t.state().status).toBe("parked");
    expect(t.approvalRequests.map((a) => a.gate)).toEqual(["post_architect", "post_reviewer:1"]);
    await t.restart();
    expect((await t.approve("post_reviewer:1")).outcome).toMatchObject({ success: true });
  });
});

describe("build port: durability", () => {
  it("parks on a usage limit with no failure note, resumes, and a replay re-posts nothing", async () => {
    const t = make({ executor: { success: false, output: "", stopReason: "usage_limit" }, "executor:resume:1": "Implemented" });
    expect((await t.run()).status).toBe("parked");
    expect(t.notifyCalls.at(-1)).toEqual(note("executor", "running", EXECUTOR_MESSAGES.onStart));
    await t.admit("executor:usage-limit:1");
    await t.restart();
    expect(t.state().outcome).toMatchObject({ success: true });
    const posted = t.notifyCalls.length;
    const calls = t.calls.length;
    await t.restart();
    expect(t.notifyCalls).toHaveLength(posted);
    expect(t.calls).toHaveLength(calls);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(readFileSync(new URL("../../../../workflow-graphs/build@1.json", import.meta.url), "utf8")) as GraphDocument;
    const fail = { success: false, output: "", error: "x" };
    const scenarios: Array<{ agents?: NonNullable<WorkflowTestOptions["agents"]>; bash?: string; gates?: boolean; approve?: string[]; reject?: string; vars?: Record<string, unknown> }> = [
      {},
      { agents: { guardrails: "BLOCKED" } },
      { agents: { guardrails: "BLOCKED" }, bash: "BLOCKED", vars: { issueLabels: ["lastlight:bootstrap"] } },
      { bash: "BLOCKED" },
      { agents: { guardrails: fail } },
      { agents: { architect: fail } },
      { agents: { executor: fail } },
      { agents: { pr: fail } },
      { agents: { reviewer: CHANGES, reviewer_fix_1: "ok", reviewer_recheck_1: APPROVED } },
      { agents: { reviewer: CHANGES, "reviewer_fix_*": "ok", "reviewer_recheck_*": CHANGES } },
      { agents: { reviewer: CHANGES, reviewer_fix_1: fail } },
      { gates: true, agents: { reviewer: CHANGES, reviewer_fix_1: "ok", reviewer_recheck_1: APPROVED }, approve: ["post_architect", "post_reviewer:1"] },
      { gates: true, reject: "post_architect" },
    ];
    for (const s of scenarios) {
      const t = make(s.agents ?? {}, {
        ...(s.bash ? { bash: { guardrails_gate: s.bash } } : {}),
        ...(s.vars ? { vars: { ...vars, ...s.vars } as never } : {}),
        ...(s.gates ? { options: { ...OPTS, approvalGates: { post_architect: true, post_reviewer: true } } } : {}),
      });
      await t.run();
      for (const g of s.approve ?? []) await t.approve(g);
      if (s.reject) await t.reject(s.reject);
      expect(t.state().status).not.toBe("parked");
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });
});

describe("build port: config and parity", () => {
  it("defaults every option; each phase reads its template key then the default; the fix's YAML fallback chain", () => {
    expect(options.parse({})).toMatchObject({
      phaseTimeoutSeconds: 0,
      maxCycles: 2,
      approvalGates: { post_architect: false, post_reviewer: false },
      autonomous: false,
      autonomyMerge: { configured: "none", effective: "none", auto: false },
    });
    expect(
      configLayer({
        models: { default: "m/d", guardrails: "m/g", reviewer: "m/r", reviewer_fix: "m/rf" },
        variants: { default: "low", fix: "max" },
        approval: { post_architect: true },
        gate: { timeoutSeconds: 600, maxTimeoutSeconds: 3600, phaseTimeoutSeconds: 1800 },
        autonomous: true,
        autonomyMerge: { configured: "auto", effective: "auto", auto: true },
      }),
    ).toEqual({
      guardrailsModel: "m/g",
      guardrailsVariant: "low",
      architectModel: "m/d",
      architectVariant: "low",
      executorModel: "m/d",
      executorVariant: "low",
      reviewerModel: "m/r",
      reviewerVariant: "low",
      fixModel: "m/rf",
      fixVariant: "max",
      prModel: "m/d",
      prVariant: "low",
      phaseTimeoutSeconds: 1800,
      approvalGates: { post_architect: true, post_reviewer: false },
      autonomous: true,
      autonomyMerge: { configured: "auto", effective: "auto", auto: true },
    });
    expect(configLayer({ models: { default: "", fix: "m/f", reviewer: "m/r" }, variants: {} })).toMatchObject({ fixModel: "m/f", reviewerModel: "m/r" });
    expect(configLayer({ models: { default: "", reviewer: "m/r" }, variants: {} })).toMatchObject({ fixModel: "m/r" });
    expect(configOptionLayer("build", { models: { default: "m/d" }, variants: {} })).toMatchObject({ prModel: "m/d" });
  });

  it("matches workflows/build.yaml: phases, prompts, models, timeouts, rules, gates, loop, messages, checklist, policy and routing", () => {
    const yaml = getWorkflow("build");
    expect(yaml.phases.map((p) => [p.name, p.type ?? "agent"])).toEqual([
      ["phase_0", "context"],
      ["guardrails", "agent"],
      ["guardrails_gate", "bash"],
      ["architect", "agent"],
      ["executor", "agent"],
      ["reviewer", "agent"],
      ["pr", "agent"],
    ]);
    expect(yaml.phases.some((p) => p.depends_on?.length || p.trigger_rule)).toBe(false);
    expect(yaml.status_checklist).toBe(true);
    expect(definition.checklist?.steps).toEqual(stepsFromPhases(yaml).map(({ key, label }) => ({ key, label })));
    const [, guardrails, gate, architect, executor, reviewer, pr] = yaml.phases;
    expect([guardrails, architect, executor, reviewer, pr].map((p) => p!.prompt)).toEqual(
      ["guardrails", "architect", "executor", "reviewer", "pr"].map((p) => `prompts/${p}.md`),
    );
    for (const p of [guardrails, architect, executor, reviewer, pr]) {
      expect(p!.model).toBe(`{{models.${p!.name}}}`);
      expect(p!.variant).toBe(`{{variants.${p!.name}}}`);
    }
    expect(executor!.skill).toBe("building");
    expect(reviewer!.skills).toEqual(["code-review", "building"]);
    for (const p of [guardrails, gate, executor, reviewer]) expect(p!.timeout_seconds).toEqual({ from: "gate.phaseTimeoutSeconds" });
    expect(architect!.timeout_seconds).toBeUndefined();
    expect(pr!.timeout_seconds).toBeUndefined();
    expect(gate!.command).toBe(GATE_COMMAND);
    // The BLOCKED rules.
    const rule = (p: typeof guardrails) => p!.on_output!.contains_BLOCKED!;
    for (const [p, r] of [[guardrails, GUARDRAILS_BLOCKED], [gate, GATE_BLOCKED]] as const) {
      expect(rule(p)).toEqual({
        action: "fail",
        message: r.message,
        unless_label: "lastlight:bootstrap",
        unless_title_matches: "^(guardrails:|\\[guardrails\\])",
        bypass_message: r.bypassMessage,
      });
    }
    expect(gate!.on_output!.contains_READY).toEqual({ action: "continue" });
    // Messages.
    expect(guardrails!.messages).toEqual({ on_success: GUARDRAILS_MESSAGES.onSuccess, on_blocked: GUARDRAILS_MESSAGES.onBlocked });
    expect(gate!.messages).toEqual({
      on_start: GATE_MESSAGES.onStart,
      on_skipped_done: GATE_MESSAGES.onSkippedDone,
      on_success: GATE_MESSAGES.onSuccess,
      on_blocked: GATE_MESSAGES.onBlocked,
    });
    expect(architect!.messages).toEqual({ on_success: ARCHITECT_MESSAGES.onSuccess });
    expect(executor!.messages).toEqual({ on_start: EXECUTOR_MESSAGES.onStart, on_skipped_done: EXECUTOR_MESSAGES.onSkippedDone, on_success: EXECUTOR_MESSAGES.onSuccess });
    expect(pr!.messages).toEqual({ on_start: PR_MESSAGES.onStart });
    // Gates.
    expect([architect!.approval_gate, architect!.approval_artifact, architect!.approval_gate_message]).toEqual(["post_architect", "architect-plan.md", ARCHITECT_GATE_MESSAGE]);
    // The loop.
    expect(reviewer!.output_var).toBe("review");
    expect(reviewer!.loop).toEqual({
      max_cycles: options.parse({}).maxCycles,
      on_request_changes: {
        fix_prompt: "prompts/fix.md",
        fix_model: "{{models.fix}}",
        fix_variant: "{{variants.fix}}",
        re_review_prompt: "prompts/re-reviewer.md",
      },
      approval_gate: "post_reviewer",
      approval_artifact: "reviewer-verdict.md",
      messages: {
        on_cycle_start: REVIEW_MESSAGES.cycleStart,
        on_approved: REVIEW_MESSAGES.approved,
        on_request_changes: REVIEW_MESSAGES.requestChanges,
        on_fix_start: REVIEW_MESSAGES.fixStart,
        on_fix_failed: REVIEW_MESSAGES.fixFailed,
        on_max_cycles: REVIEW_MESSAGES.maxCycles,
        on_pause_for_approval: REVIEW_GATE_MESSAGE,
      },
    });
    expect(pr!.on_success).toEqual({ set_phase: "complete" });
    expect(yaml.final_message).toBeUndefined();
    // Policy.
    expect(definition.policy).toEqual({
      gitAccess: yaml.git_access,
      workspace: yaml.workspace,
      prepopulateSynthBranch: yaml.prepopulate_synth_branch,
      enrichIssueThread: ISSUE_THREAD_WORKFLOWS.has("build"),
    });
    expect(yaml.prepopulate_pr_head_ref ?? false).toBe(false);
    expect(yaml.pr_scoped ?? false).toBe(false);
    // Routing, verbatim.
    expect(definition.classification).toEqual(yaml.classification);
    expect(definition.chat).toEqual(yaml.chat);
  });
});
