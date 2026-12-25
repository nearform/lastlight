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
import { workflowTest, type StubCall, type WorkflowTestOptions } from "../support/step-names.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { BUILD_AUTO_MERGE_EFFECT } from "#src/workflows/durable/lib/build-merge.js";
import {
  ARCHITECT_GATE_MESSAGE,
  ARCHITECT_MESSAGES,
  AUTO_MERGE_NOTE,
  configLayer,
  definition,
  EXECUTOR_MESSAGES,
  GATE_BLOCKED,
  GATE_MESSAGES,
  GATE_SCRIPT,
  GUARDRAILS_BLOCKED,
  GUARDRAILS_MESSAGES,
  isBootstrapTask,
  options,
  PR_MESSAGES,
  REVIEW_GATE_MESSAGE,
  REVIEW_MESSAGES,
} from "#workflows/build.js";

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
/** What the `auto-merge` effect was asked, by run, and what it answers (#659). */
let mergeCalls: unknown[] = [];
let mergeAnswer: unknown = { ok: true, merge: "not-autonomous", reason: "not an `on_merge: auto` stage" };
const mergeEffect = { [BUILD_AUTO_MERGE_EFFECT]: (async ({ args }: { args: unknown }) => (mergeCalls.push(args), mergeAnswer)) as never };
const make = (agents: NonNullable<WorkflowTestOptions["agents"]> = {}, opts: Partial<WorkflowTestOptions> = {}) => {
  mergeCalls = [];
  return workflowTest(definition, {
    vars,
    prompts,
    options: OPTS,
    agents: { guardrails: "GATE_PENDING — gate written", architect: "Plan written", executor: "Implemented", reviewer: APPROVED, pr: PR, ...agents },
    bash: { guardrails_gate: READY },
    ...opts,
    services: { ...opts.services, effects: { ...mergeEffect, ...opts.services?.effects } },
  });
};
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
  it("BLOCKED stops the run: the step blocked with the rule's message (its row failed), the on_blocked note, every later step skipped, no other turn", async () => {
    const t = make({ guardrails: "Missing a test runner.\nBLOCKED" });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: GUARDRAILS_BLOCKED.message });
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails"]);
    expect(t.notifyCalls).toEqual([
      note("guardrails", "running"),
      note("guardrails", "blocked", GUARDRAILS_BLOCKED.message, "failed"),
      // A plain note beside the checklist, rendered over the run's vars.
      { message: render(GUARDRAILS_MESSAGES.onBlocked) },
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
    // Since slice 14: the gate script, `{{issueDir}}` / `{{gate.timeoutSeconds}}` as env.
    const t = make();
    await t.run();
    const gate = t.calls.find((c) => c.step === "guardrails_gate")!;
    expect(gate.kind).toBe("bash");
    expect(gate.text).toBe(`script ${GATE_SCRIPT}\nGATE_TIMEOUT_SECONDS=600\nISSUE_DIR=.lastlight/issue-12`);
    expect(gate.config.telemetry?.deferPhaseRecord).toBe(true);
  });

  it("BLOCKED from the suite stops the run before the architect", async () => {
    const t = make({}, { bash: { guardrails_gate: "BLOCKED — full test suite failed (exit 1)" } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: GATE_BLOCKED.message });
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails", "guardrails_gate"]);
    expect(t.notifyCalls.slice(3)).toEqual([
      note("guardrails_gate", "blocked", GATE_BLOCKED.message, "failed"),
      { message: render(GATE_MESSAGES.onBlocked) },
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

  it("each turn's prompt context (services.promptContext) comes from its own model, else the base config's, over the run vars", async () => {
    // What core's claude-code context returns in repo mode (`claudeCodePromptContext`).
    const extra = { skipAgentPublish: true, hostPublishesArtifacts: true };
    const asked = new Set<string | undefined>();
    const t = make(
      {},
      {
        options: { ...OPTS, architectModel: "claude-code/claude-opus-5-5" },
        services: {
          baseConfig: () => ({ model: "m/default" }),
          promptContext: (model) => {
            asked.add(model);
            return model?.startsWith("claude-code/") ? extra : {};
          },
        },
      },
    );
    await t.run();
    expect([...asked].sort()).toEqual(["claude-code/claude-opus-5-5", "m/default"]);
    const call = (s: string) => t.calls.find((c) => c.step === s)!;
    expect(call("architect").text).toBe(render(prompts["prompts/architect.md"]!, extra));
    expect(call("architect").text).not.toBe(render(prompts["prompts/architect.md"]!));
    expect(call("guardrails").text).toBe(render(prompts["prompts/guardrails.md"]!));
  });

  it("the PR prompt never asks for auto-merge: the same for an autonomous build as a human's (#659)", async () => {
    const auto = make({}, { options: { ...OPTS, autonomyMerge: { configured: "auto", effective: "auto", auto: true } } });
    await auto.run();
    const human = make();
    await human.run();
    const pr = (t: ReturnType<typeof make>) => t.calls.find((c) => c.step === "pr")!.text;
    expect(pr(auto)).toEqual(pr(human));
    expect(pr(auto)).toContain("do NOT enable auto-merge");
    expect(pr(auto)).not.toContain("github_enable_auto_merge");
  });

  it("after the PR, the harness decides auto-merge from the review: told the stage's policy and the verdict (#659)", async () => {
    const auto = { ...OPTS, autonomyMerge: { configured: "auto", effective: "auto", auto: true } };
    const approved = make({}, { options: auto });
    await approved.run();
    expect(mergeCalls).toEqual([{ prNumber: 7, auto: true, approved: true, cycles: 0 }]);
    const unapproved = make({ reviewer: CHANGES, "reviewer_recheck_*": CHANGES, "reviewer_fix_*": "fixed" }, { options: auto });
    await unapproved.run();
    expect(mergeCalls).toEqual([{ prNumber: 7, auto: true, approved: false, cycles: 2 }]);
    const human = make();
    await human.run();
    expect(mergeCalls).toEqual([{ prNumber: 7, auto: false, approved: true, cycles: 0 }]);
  });

  it("auto-merge withheld or refused: a note beside the checklist saying why; armed or not autonomous: none", async () => {
    for (const [answer, noted] of [
      [{ ok: true, merge: "withheld", reason: "the review still requested changes after 2 fix cycles" }, true],
      [{ ok: true, merge: "refused", reason: "Auto merge is not allowed for this repository" }, true],
      [{ ok: true, merge: "armed", reason: "the review approved" }, false],
      [{ ok: true, merge: "not-autonomous", reason: "not an `on_merge: auto` stage" }, false],
    ] as const) {
      mergeAnswer = answer;
      const t = make();
      expect((await t.run()).outcome).toMatchObject({ success: true, prNumber: 7 });
      const notes = t.notifyCalls.filter((c) => c.message.includes("Auto-merge not enabled"));
      expect(notes).toEqual(noted ? [{ message: render(AUTO_MERGE_NOTE, { reason: answer.reason }) }] : []);
    }
    mergeAnswer = { ok: true, merge: "not-autonomous", reason: "not an `on_merge: auto` stage" };
  });

  it("auto-merge couldn't be tried (a GitHub error): the note says so, and the build still succeeds", async () => {
    const auto = { ...OPTS, autonomyMerge: { configured: "auto", effective: "auto", auto: true } };
    mergeAnswer = { ok: false, error: "Server Error (502)" };
    const t = make({}, { options: auto });
    expect((await t.run()).outcome).toMatchObject({ success: true, prNumber: 7 });
    expect(t.notifyCalls.filter((c) => c.message.includes("Auto-merge not enabled"))).toEqual([
      { message: render(AUTO_MERGE_NOTE, { reason: "GitHub couldn't be reached to set it up (Server Error (502))" }) },
    ]);
    // Not an auto stage: nothing to say, whatever the effect answered.
    const human = make();
    await human.run();
    expect(human.notifyCalls.filter((c) => c.message.includes("Auto-merge"))).toEqual([]);
    mergeAnswer = { ok: true, merge: "not-autonomous", reason: "not an `on_merge: auto` stage" };
  });

  it("no PR number in the answer: no auto-merge decision at all", async () => {
    const t = make({ pr: "Opened it, see the link above." });
    await t.run();
    expect(mergeCalls).toEqual([]);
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

  it("the steps that publish must have their last github_publish succeed; the review turns and the pr step don't (#634)", async () => {
    const t = make({ reviewer: CHANGES, reviewer_fix_1: "Fixed", reviewer_recheck_1: APPROVED });
    await t.run();
    const must = Object.fromEntries(t.calls.map((c) => [c.step, c.config.mustSucceed]));
    expect(must).toEqual({
      guardrails: ["github_publish"],
      guardrails_gate: undefined,
      architect: ["github_publish"],
      executor: ["github_publish"],
      reviewer: undefined,
      reviewer_fix_1: ["github_publish"],
      reviewer_recheck_1: undefined,
      pr: undefined,
    });
  });

  it("a pr step whose answer names no PR fails the step and the run: no PR was opened (#634)", async () => {
    const t = make({ pr: "I couldn't create the pull request: GitHub returned 403." });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: "pr: no pull request was opened" });
    expect(t.notifyCalls.slice(-2)).toEqual([note("pr", "running", PR_MESSAGES.onStart), note("pr", "failed")]);
  });

  it("a review that fails, and fails again retried, fails the run with no PR: nothing was reviewed (#655)", async () => {
    const t = make({ reviewer: { success: false, error: "provider 529 overloaded" }, reviewer_retry: { success: false, error: "provider 529 overloaded" } });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: "review didn't complete: provider 529 overloaded" });
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails", "guardrails_gate", "architect", "executor", "reviewer", "reviewer_retry"]);
    expect(t.notifyCalls.slice(-2)).toEqual([note("reviewer", "failed", REVIEW_MESSAGES.reviewIncomplete), ...skipped("pr")]);
  });

  it("a review that fails once and completes retried goes on to the PR as usual", async () => {
    const t = make({ reviewer: { success: false, error: "timed out" }, reviewer_retry: APPROVED });
    expect((await t.run()).outcome).toMatchObject({ success: true, prNumber: 7 });
    expect(t.calls.map((c) => c.step)).toEqual(["guardrails", "guardrails_gate", "architect", "executor", "reviewer", "reviewer_retry", "pr"]);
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
  it("defaults every option; the gate budget, approval gates and autonomy from config", () => {
    expect(options.parse({})).toMatchObject({
      phaseTimeoutSeconds: 0,
      maxCycles: 2,
      approvalGates: { post_architect: false, post_reviewer: false },
      autonomous: false,
      autonomyMerge: { configured: "none", effective: "none", auto: false },
    });
    expect(
      configLayer({
        models: { default: "m/d" },
        variants: {},
        approval: { post_architect: true },
        gate: { timeoutSeconds: 600, maxTimeoutSeconds: 3600, phaseTimeoutSeconds: 1800 },
        autonomous: true,
        autonomyMerge: { configured: "auto", effective: "auto", auto: true },
      }),
    ).toMatchObject({
      phaseTimeoutSeconds: 1800,
      approvalGates: { post_architect: true, post_reviewer: false },
      autonomous: true,
      autonomyMerge: { configured: "auto", effective: "auto", auto: true },
    });
  });

});

describe("build port: how an approval gate says to answer it", () => {
  const vars = { branch: "lastlight/12-x", issueDir: ".lastlight/12-x", botMention: "@last-light" };
  it.each([
    ["ARCHITECT_GATE_MESSAGE", ARCHITECT_GATE_MESSAGE],
    ["REVIEW_GATE_MESSAGE", REVIEW_GATE_MESSAGE],
  ])("%s links the dashboard when there's a link, and leaves no empty line without one", (_name, message) => {
    const linked = renderTemplate(message, { ...vars, publicUrl: "https://ll.example", approvalId: "ap-1" } as never);
    expect(linked).toContain("**Review & decide:** https://ll.example/admin/?approval=ap-1\n**Or comment:** `@last-light approve` / `@last-light reject [reason]`");

    const unlinked = renderTemplate(message, { ...vars, approvalId: "ap-1" } as never);
    expect(unlinked).not.toContain("Review & decide");
    expect(unlinked).toContain("**To decide, comment:** `@last-light approve` / `@last-light reject [reason]`");
  });
});

