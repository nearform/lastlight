/**
 * The fix family's durable ports (#435 Phase 2, slice 11): `pr-fix` and
 * `dependabot-ci-fix` on the in-memory engine. One `diagnose` turn whose
 * `DIAGNOSIS_COMPLETE` line is a typed parse, then the `fix` loop: skipped on
 * a stopping class (`flaky` only until the dispatch promotes it), else rounds
 * until `outcome=pushed tried=` or the agent's push gate goes green. Every
 * turn runs the `pr-harvest` turn hook (the YAML `onPhaseEnd`) inside its
 * step; the hook itself (core's `harvestFixMarkers` on the run row's
 * checkout) is covered at the bottom, writing `scratch.fixMarkers` as the YAML
 * harvest does.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { renderTemplate, type TemplateContext } from "lastlight-workflow-engine";
import { workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";
import type { Json, TurnHook, WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { getWorkflow } from "#src/workflows/loader.js";
import { stepsFromPhases } from "#src/notify/model.js";
import { ISSUE_THREAD_WORKFLOWS } from "#src/engine/issue-dispatch.js";
import { escalateFixModel, FLAKY_SKIP_IF_EXPRESSION, isFlakyPromoted, promoteFlakyDiagnosis } from "#src/workflows/simple.js";
import { defaultFixConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import { configOptionLayer } from "#src/workflows/durable/workflows/index.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { createWorkflowServices } from "#src/workflows/durable/services.js";
import { PR_NOTES_FILE_NAME } from "#src/engine/pr-notes.js";
import { VERIFY_SCRIPT_NAME } from "#src/engine/fix-scratch.js";
import { readHarvestedMarkers } from "#src/engine/fix-harvest.js";
import type { PhaseMessages } from "#src/workflows/durable/lib/phase-notes.js";
import {
  DIAGNOSE_MARKER,
  FIX_MARKER,
  FIX_SKIP_CLASSES,
  PR_HARVEST_HOOK,
  PUSH_GATE_COMMAND,
  UNTIL_PUSHED,
  fixOptions,
} from "#src/workflows/durable/lib/fix-loop.js";
import * as prFix from "#src/workflows/durable/workflows/pr-fix.js";
import * as ciFix from "#src/workflows/durable/workflows/dependabot-ci-fix.js";

const vars = {
  owner: "acme",
  repo: "widget",
  prNumber: 7,
  issueNumber: 7,
  issueTitle: "Fix the parser",
  prTitle: "Fix the parser",
  branch: "fix/parser",
  baseBranch: "main",
  taskId: "widget-7-fix",
  commentBody: "",
  botOwnedBranch: false,
  attempt: 1,
  maxAttempts: 3,
  priorAttempts: [] as string[],
  priorNotes: "",
  notesFile: PR_NOTES_FILE_NAME,
  verifyScript: VERIFY_SCRIPT_NAME,
  ciSection: "CI FAILURES: test",
  flakyDeferrals: 0,
  maxFlakyDeferrals: 2,
  checksState: "failing",
  settledCheckCount: 1,
};
const PROMPTS = ["prompts/diagnose-ci.md", "prompts/pr-fix.md", "prompts/dependabot-ci-fix.md"];
const prompts = Object.fromEntries(PROMPTS.map((p) => [p, readFileSync(new URL(`../../../../workflows/${p}`, import.meta.url), "utf8")]));

const diag = (cls: string) => `Root cause found.\n${DIAGNOSE_MARKER} pr=7 attempt=1 class=${cls} cause=a test asserts the old output ci_vs_local=none unreproducible=none`;
const fixed = (outcome: "pushed" | "no-change" | "gave-up", gate = "green") => `Done.\n${FIX_MARKER} pr=7 attempt=1 outcome=${outcome} tried=updated the snapshot gate=${gate}`;

const note = (step: string, status: string, message = "") => ({ message, meta: { step, status } });
const render = (template: string | undefined, extra: Record<string, unknown> = {}, v: Record<string, unknown> = vars) =>
  renderTemplate(template ?? "", { ...v, ...extra } as unknown as TemplateContext);

type Port = typeof prFix | typeof ciFix;
const PORTS: Array<[string, Port]> = [
  ["pr-fix", prFix],
  ["dependabot-ci-fix", ciFix],
];

/** A harness whose turn hook counts calls per step (the journal drain). */
function make(port: Port, agents: NonNullable<WorkflowTestOptions["agents"]>, opts: Partial<WorkflowTestOptions> = {}) {
  const hooks: string[] = [];
  const hook: TurnHook = async ({ step, result }) => {
    hooks.push(step);
    return { step, output: result.output.slice(0, 10) } as Json;
  };
  const t = workflowTest(port.definition as WorkflowDefinition, {
    vars,
    prompts,
    agents,
    ...opts,
    services: { turnHooks: { [PR_HARVEST_HOOK]: hook }, ...opts.services },
  });
  return Object.assign(t, { hooks });
}

for (const [name, port] of PORTS) {
  const D = port.DIAGNOSE_MESSAGES;
  const F = port.FIX_MESSAGES;
  const fixPrompt = name === "pr-fix" ? "prompts/pr-fix.md" : "prompts/dependabot-ci-fix.md";

  describe(`${name} port: diagnose → fix`, () => {
    it("a flaky diagnosis skips the fix (non-failing, on_skipped_done), no sandbox gate", async () => {
      const t = make(port, { diagnose: diag("flaky") });
      const r = await t.run();
      expect(r.outcome).toEqual({ success: true, summary: "fix skipped: diagnosis class flaky" });
      expect(t.calls.map((c) => c.step)).toEqual(["diagnose"]);
      expect(t.notifyCalls).toEqual([
        note("diagnose", "running", render(D.onStart)),
        { message: "", meta: { step: "diagnose", status: "done", ledger: "phase" } },
        note("fix", "skipped", F.onSkippedDone),
      ]);
      // The diagnose turn: its prompt, skill, token, deferred phase entry, the hook.
      const [d] = t.calls;
      expect(d!.text).toContain("PR #7");
      expect(d!.config.skillPaths).toEqual(["/skills/fixing"]);
      expect(d!.config.telemetry?.deferPhaseRecord).toBe(true);
      expect(t.hooks).toEqual(["diagnose"]);
    });

    it("every stopping class skips; `flaky` runs once the dispatch promoted it; `reproducible` and an unknown class run", async () => {
      for (const cls of FIX_SKIP_CLASSES) {
        const t = make(port, { diagnose: diag(cls) });
        expect((await t.run()).outcome?.summary).toBe(`fix skipped: diagnosis class ${cls}`);
      }
      for (const [cls, options] of [
        ["flaky", { skipFlaky: false }],
        ["reproducible", {}],
        ["probably-flaky", {}],
      ] as const) {
        const t = make(port, { diagnose: diag(cls), fix_iter_1: fixed("pushed") }, { options });
        expect((await t.run()).outcome).toEqual({ success: true, summary: "fix complete after 1 iteration(s)" });
        expect(t.calls.map((c) => c.step)).toEqual(["diagnose", "fix_iter_1"]);
      }
      // `infra-dependent` / `upstream-broken` stay skipped under the promotion.
      const t = make(port, { diagnose: diag("upstream-broken") }, { options: { skipFlaky: false } });
      expect((await t.run()).outcome?.summary).toBe("fix skipped: diagnosis class upstream-broken");
    });

    it("pushes on round 1: `until` short-circuits the push gate (no check runs)", async () => {
      const t = make(port, { diagnose: diag("reproducible"), fix_iter_1: fixed("pushed") }, { options: { fixModel: "m/fix", fixVariant: "high", maxIterations: 2 } });
      expect((await t.run()).outcome).toEqual({ success: true, summary: "fix complete after 1 iteration(s)" });
      expect(t.calls.map((c) => c.step)).toEqual(["diagnose", "fix_iter_1"]);
      const fix = t.calls[1]!;
      expect(fix.config).toMatchObject({ model: "m/fix", variant: "high", skillPaths: ["/skills/fixing", "/skills/building"] });
      // The round defers its phase entry and records it once it succeeds (a
      // failed round writes none, as the YAML loop: see the soft-round test).
      expect(fix.config.telemetry?.deferPhaseRecord).toBe(true);
      // The diagnosis reaches the fix prompt (`{{phaseOutputs.diagnosis}}`), and the round counter.
      expect(fix.text).toContain("a test asserts the old output");
      expect(fix.text).toContain("iteration 1");
      expect(t.notifyCalls.slice(2)).toEqual([
        note("fix", "running", render(F.onStart, { iteration: 0, maxIterations: 2 })),
        { message: "", meta: { step: "fix_iter_1", ledger: "phase" } },
        note("fix", "done", render(F.onSuccess, { iteration: 1, maxIterations: 2 })),
      ]);
      expect(t.hooks).toEqual(["diagnose", "fix_iter_1"]);
      expect(fixPrompt).toBe(name === "pr-fix" ? "prompts/pr-fix.md" : "prompts/dependabot-ci-fix.md");
    });

    it("not pushed → the gate is red → round 2 pushes; the check runs the YAML command in the checkout under gate.timeoutSeconds", async () => {
      const t = make(
        port,
        { diagnose: diag("reproducible"), fix_iter_1: fixed("no-change", "red"), fix_iter_2: fixed("pushed") },
        { bash: { fix_iter_1_check: { success: false, output: "1 failing" } }, options: { gateTimeoutSeconds: 900 } },
      );
      expect((await t.run()).outcome).toEqual({ success: true, summary: "fix complete after 2 iteration(s)" });
      expect(t.calls.map((c) => c.step)).toEqual(["diagnose", "fix_iter_1", "fix_iter_1_check", "fix_iter_2"]);
      const check = t.calls[2]!;
      expect(check.text).toBe(PUSH_GATE_COMMAND);
      expect(check.config.telemetry?.conditionCheck).toBe(true);
      // Round 2 carries round 1's output forward (`fresh_context: false`).
      expect(t.calls[3]!.text).toContain("iteration 2");
      expect(t.hooks).toEqual(["diagnose", "fix_iter_1", "fix_iter_2"]);
    });

    it("a green gate after `no-change` ends the loop", async () => {
      const t = make(port, { diagnose: diag("reproducible"), fix_iter_1: fixed("no-change") }, { bash: { fix_iter_1_check: { success: true } } });
      expect((await t.run()).outcome).toEqual({ success: true, summary: "fix complete after 1 iteration(s)" });
      expect(t.notifyCalls.at(-1)).toEqual(note("fix", "done", render(F.onSuccess, { iteration: 1, maxIterations: 2 })));
    });

    it("out of rounds (`gave-up`): the step fails with on_failure but the run succeeds, as the YAML loop", async () => {
      const t = make(port, { diagnose: diag("reproducible"), "fix_iter_*": fixed("gave-up", "red") }, { bash: { "fix_iter_*_check": { success: false } } });
      expect((await t.run()).outcome).toEqual({ success: true, summary: "fix ran 2 iteration(s) without meeting its condition" });
      expect(t.calls.map((c) => c.step)).toEqual(["diagnose", "fix_iter_1", "fix_iter_1_check", "fix_iter_2", "fix_iter_2_check"]);
      expect(t.notifyCalls.at(-1)).toEqual(note("fix", "failed", render(F.onFailure, { iteration: 2, maxIterations: 2 })));
    });

    it("the last round never signs off: the loop's own note, then the postcondition fails the run", async () => {
      const t = make(port, { diagnose: diag("reproducible"), fix_iter_1: "I pushed something" }, { bash: { fix_iter_1_check: { success: true } } });
      expect((await t.run()).outcome).toEqual({ success: false, summary: `phase produced no outcome — missing completion marker "${FIX_MARKER}"` });
      expect(t.notifyCalls.slice(-2)).toEqual([
        note("fix", "done", render(F.onSuccess, { iteration: 1, maxIterations: 2 })),
        note("fix", "failed", render(F.onFailure, { iteration: 1, maxIterations: 2 })),
      ]);
    });

    it("diagnose without its marker, or failed: on_failure, the fix skipped bare, the run failed", async () => {
      const t = make(port, { diagnose: "It's broken." });
      expect((await t.run()).outcome).toEqual({ success: false, summary: `phase produced no outcome — missing completion marker "${DIAGNOSE_MARKER}"` });
      expect(t.notifyCalls).toEqual([note("diagnose", "running", render(D.onStart)), note("diagnose", "failed", render(D.onFailure)), note("fix", "skipped")]);
      const f = make(port, { diagnose: { success: false, output: "", error: "sandbox died" } });
      expect((await f.run()).outcome).toEqual({ success: false, summary: "sandbox died" });
      expect(f.hooks).toEqual(["diagnose"]);
    });

    it("a soft round fails the run (no `on_soft_failure`: no retry), the step failed with on_failure", async () => {
      const t = make(port, { diagnose: diag("reproducible"), fix_iter_1: { success: false, output: "", stopReason: "unknown" } });
      expect((await t.run()).outcome).toEqual({ success: false, summary: "fix_iter_1 failed (unknown)" });
      expect(t.calls.map((c) => c.step)).toEqual(["diagnose", "fix_iter_1"]);
      expect(t.notifyCalls.at(-1)).toEqual(note("fix", "failed", render(F.onFailure, { iteration: 1 })));
    });

    it("a failed round writes no phase-history entry, as the YAML loop; a good round before it keeps its own", async () => {
      const t = make(
        port,
        { diagnose: diag("reproducible"), fix_iter_1: fixed("no-change", "red"), fix_iter_2: { success: false, output: "", error: "sandbox died" } },
        { bash: { fix_iter_1_check: { success: false } } },
      );
      expect((await t.run()).outcome).toEqual({ success: false, summary: "sandbox died" });
      // Every round defers its entry; only the successful one records it.
      expect(t.calls.filter((c) => c.step.startsWith("fix_iter_") && !c.step.endsWith("_check")).map((c) => c.config.telemetry?.deferPhaseRecord)).toEqual([true, true]);
      expect(t.notifyCalls.filter((c) => (c.meta as { ledger?: string }).ledger === "phase").map((c) => c.meta)).toEqual([
        { step: "diagnose", status: "done", ledger: "phase" },
        { step: "fix_iter_1", ledger: "phase" },
      ]);
    });

    it("a usage limit parks the round and resumes it; the journal is drained once per turn, a replay drains nothing", async () => {
      const t = make(port, {
        diagnose: diag("reproducible"),
        fix_iter_1: { success: false, output: "", stopReason: "usage_limit" },
        "fix_iter_1:resume:1": fixed("pushed"),
      });
      expect((await t.run()).status).toBe("parked");
      expect(t.notifyCalls.at(-1)).toEqual(note("fix", "running", render(F.onStart, { iteration: 0, maxIterations: 2 })));
      await t.admit("fix_iter_1:usage-limit:1");
      expect(t.state().outcome).toMatchObject({ success: true });
      // The resumed turn reports the step it belongs to.
      expect(t.hooks).toEqual(["diagnose", "fix_iter_1", "fix_iter_1"]);
      const posted = t.notifyCalls.length;
      await t.restart();
      expect(t.hooks).toHaveLength(3);
      expect(t.notifyCalls).toHaveLength(posted);
    });

    it("records only step names its committed graph has a node for (decision 10)", async () => {
      const graph = JSON.parse(readFileSync(new URL(`../../../../workflow-graphs/${name}@1.json`, import.meta.url), "utf8")) as GraphDocument;
      const scenarios: Array<[NonNullable<WorkflowTestOptions["agents"]>, Record<string, unknown>?, Record<string, unknown>?]> = [
        [{ diagnose: diag("flaky") }],
        [{ diagnose: "nope" }],
        [{ diagnose: { success: false, output: "", error: "x" } }],
        [{ diagnose: diag("reproducible"), fix_iter_1: fixed("pushed") }],
        [{ diagnose: diag("reproducible"), "fix_iter_*": fixed("no-change") }, { "fix_iter_*_check": { success: false } }],
        [{ diagnose: diag("reproducible"), fix_iter_1: "no marker" }, { fix_iter_1_check: { success: true } }],
        [{ diagnose: diag("reproducible"), fix_iter_1: { success: false, output: "", error: "x" } }],
        [{ "fix_iter_*": fixed("no-change") }, { "fix_iter_*_check": { success: true } }, { reason: "behind" }],
      ];
      for (const [agents, bash, extra] of scenarios) {
        if (extra && name !== "dependabot-ci-fix") continue;
        const t = make(port, agents, { ...(bash ? { bash: bash as never } : {}), ...(extra ? { vars: { ...vars, ...extra } as never } : {}) });
        await t.run();
        expect(t.state().status).not.toBe("parked");
        expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
      }
    });
  });
}

describe("dependabot-ci-fix port: merge-blocked PRs and bot-owned branches (#442)", () => {
  it("a `behind` / `dirty` / `blocked` dispatch skips diagnose (no message) and runs the fix with no diagnosis", async () => {
    for (const reason of ciFix.MERGE_BLOCKED_REASONS) {
      const t = make(ciFix, { fix_iter_1: fixed("pushed") }, { vars: { ...vars, reason } });
      expect((await t.run()).outcome).toMatchObject({ success: true });
      expect(t.calls.map((c) => c.step)).toEqual(["fix_iter_1"]);
      expect(t.notifyCalls[0]).toEqual(note("diagnose", "skipped"));
      // `{{#if !phaseOutputs.diagnosis}}`: the prompt's no-diagnosis branch.
      expect(t.calls[0]!.text).not.toContain("a test asserts the old output");
    }
    const red = make(ciFix, { diagnose: diag("reproducible"), fix_iter_1: fixed("pushed") }, { vars: { ...vars, reason: "checks-failing" } });
    await red.run();
    expect(red.calls.map((c) => c.step)).toEqual(["diagnose", "fix_iter_1"]);
  });

  it("on a `dependabot/…` branch the round drives the bot, closes on its no-op gate, and the note says no fix was pushed", async () => {
    const bot = { ...vars, branch: "dependabot/npm_and_yarn/lodash-4.17.21", botOwnedBranch: true, reason: "behind" };
    const t = make(ciFix, { fix_iter_1: fixed("no-change") }, { vars: bot, bash: { fix_iter_1_check: { success: true } } });
    expect((await t.run()).outcome).toEqual({ success: true, summary: "fix complete after 1 iteration(s)" });
    // The prompt's bot-owned branch section reaches the agent with the branch named.
    expect(t.calls[0]!.text).toContain("dependabot/npm_and_yarn/lodash-4.17.21");
    expect(t.calls[0]!.text).toContain("@dependabot rebase");
    const done = t.notifyCalls.at(-1)!;
    expect(done).toEqual(note("fix", "done", render(ciFix.FIX_MESSAGES.onSuccess, { iteration: 1, maxIterations: 2 }, bot)));
    expect(done.message).toBe("**No fix pushed** — `dependabot/npm_and_yarn/lodash-4.17.21` is owned by its dependency-update bot, so I asked the bot to update it (or flagged it for a human) instead.");
    // A branch nobody's bot owns: "Fix pushed".
    const human = make(ciFix, { diagnose: diag("reproducible"), fix_iter_1: fixed("pushed") });
    await human.run();
    expect(human.notifyCalls.at(-1)!.message).toBe("**Fix pushed** to `fix/parser`.");
  });
});

describe("fix family: config, dispatch-time policy and parity", () => {
  it("defaults; each phase's model chain; the budgets and the frozen flaky promotion", () => {
    expect(fixOptions.parse({})).toEqual({
      diagnoseModel: "",
      diagnoseVariant: "",
      fixModel: "",
      fixVariant: "",
      maxIterations: 2,
      gateTimeoutSeconds: 0,
      skipFlaky: true,
    });
    const fix = { ...defaultFixConfig(), localIterations: 3 };
    const gate = { timeoutSeconds: 600, maxTimeoutSeconds: 3600, phaseTimeoutSeconds: 1800 };
    for (const port of [prFix, ciFix]) {
      expect(
        port.configLayer({ models: { default: "m/d", diagnose: "m/diag", "pr-fix": "m/pf", fix: "m/f" }, variants: { default: "low", fix: "max" }, fix, gate }),
      ).toEqual({ diagnoseModel: "m/diag", diagnoseVariant: "low", fixModel: "m/pf", fixVariant: "max", maxIterations: 3, gateTimeoutSeconds: 600, skipFlaky: true });
      // `{{models.pr-fix}}` empty → the phase name's key → the default.
      expect(port.configLayer({ models: { default: "m/d", fix: "m/f" }, variants: {} })).toMatchObject({ diagnoseModel: "m/d", fixModel: "m/f" });
      expect(port.configLayer({ models: { default: "m/d" }, variants: {}, flakyPromoted: true })).toMatchObject({ fixModel: "m/d", skipFlaky: false });
    }
    expect(configOptionLayer("pr-fix", { models: { default: "m/d" }, variants: {} })).toMatchObject({ fixModel: "m/d" });
    expect(configOptionLayer("dependabot-ci-fix", { models: { default: "m/d" }, variants: {} })).toMatchObject({ fixModel: "m/d" });
  });

  it("the model escalation and the flaky promotion are the YAML run's own policy, resolved at dispatch", () => {
    const fix = { ...defaultFixConfig(), escalateModelAfterAttempt: 1, maxFlakyDeferrals: 2 };
    const models = { default: "m/d", "pr-fix": "m/base", "pr-fix-retry": "m/strong" };
    // Attempt 1 (empty journal): the base model. Attempt 2: escalated.
    expect(prFix.configLayer({ models: escalateFixModel("pr-fix", models, 0, fix, true)!, variants: {} }).fixModel).toBe("m/base");
    expect(prFix.configLayer({ models: escalateFixModel("pr-fix", models, 1, fix, true)!, variants: {} }).fixModel).toBe("m/strong");
    // Not fix-shaped: untouched.
    expect(escalateFixModel("pr-review", models, 5, fix, false)).toBe(models);
    // The promotion: the same predicate the YAML run's `skip_if` edit uses.
    for (const deferrals of [0, 1, 2, 3]) {
      const promoted = isFlakyPromoted(deferrals, fix);
      expect(promoted).toBe(deferrals >= 2);
      const yamlRows = promoteFlakyDiagnosis(getWorkflow("pr-fix"), deferrals, fix).phases.find((p) => p.name === "fix")!.skip_if;
      expect(([] as string[]).concat(yamlRows ?? []).includes(FLAKY_SKIP_IF_EXPRESSION)).toBe(!promoted);
      expect(prFix.configLayer({ models: { default: "" }, variants: {}, flakyPromoted: promoted }).skipFlaky).toBe(!promoted);
    }
  });

  for (const [name, port] of PORTS) {
    it(`matches workflows/${name}.yaml: phases, prompts, models, markers, skip_if, loop, messages, checklist, policy, routing`, () => {
      const yaml = getWorkflow(name);
      expect(yaml.phases.map((p) => p.name)).toEqual(["diagnose", "fix"]);
      expect(yaml.phases.some((p) => p.depends_on?.length || (p.type && p.type !== "agent"))).toBe(false);
      // dependabot-ci-fix's fix runs after a SKIPPED diagnose (a merge-blocked PR), never after a failed one.
      expect(yaml.phases.map((p) => p.trigger_rule)).toEqual([undefined, name === "dependabot-ci-fix" ? "none_failed" : undefined]);
      expect(yaml.status_checklist).toBe(true);
      expect(port.definition.checklist?.steps).toEqual(stepsFromPhases(yaml).map(({ key, label }) => ({ key, label })));
      const [diagnose, fix] = yaml.phases;
      // diagnose
      expect([diagnose!.prompt, diagnose!.skill, diagnose!.model, diagnose!.variant, diagnose!.output_var]).toEqual([
        "prompts/diagnose-ci.md",
        "fixing",
        "{{models.diagnose}}",
        undefined,
        "diagnosis",
      ]);
      expect(diagnose!.on_output).toEqual({ requires_marker: DIAGNOSE_MARKER });
      expect(diagnose!.timeout_seconds).toBeUndefined();
      const msgs = (p: typeof diagnose): PhaseMessages => ({
        ...(p!.messages?.on_start ? { onStart: p!.messages.on_start } : {}),
        ...(p!.messages?.on_success ? { onSuccess: p!.messages.on_success } : {}),
        ...(p!.messages?.on_failure ? { onFailure: p!.messages.on_failure } : {}),
        ...(p!.messages?.on_skipped_done ? { onSkippedDone: p!.messages.on_skipped_done } : {}),
      });
      expect(msgs(diagnose)).toEqual(port.DIAGNOSE_MESSAGES);
      expect(Object.keys(diagnose!.messages ?? {}).sort()).toEqual(["on_failure", "on_start"]);
      expect(diagnose!.skip_if).toEqual(name === "dependabot-ci-fix" ? ciFix.MERGE_BLOCKED_REASONS.map((r) => `reason == '${r}'`) : undefined);
      // fix
      expect([fix!.prompt, fix!.skills, fix!.model, fix!.variant]).toEqual([`prompts/${name}.md`, ["fixing", "building"], "{{models.pr-fix}}", undefined]);
      expect(fix!.skip_if).toEqual(FIX_SKIP_CLASSES.map((c) => `scratch.fixMarkers.diagnosis.class == '${c}'`));
      expect(fix!.skip_if).toContain(FLAKY_SKIP_IF_EXPRESSION);
      expect(fix!.timeout_seconds).toEqual({ from: "gate.timeoutSeconds" });
      expect(fix!.on_output).toEqual({ requires_marker: FIX_MARKER });
      expect(fix!.generic_loop).toEqual({
        max_iterations: { from: "fix.localIterations", default: fixOptions.parse({}).maxIterations },
        until: `output.contains('${UNTIL_PUSHED}')`,
        until_bash: PUSH_GATE_COMMAND,
        fresh_context: false,
        interactive: false,
      });
      expect(msgs(fix)).toEqual(port.FIX_MESSAGES);
      expect(Object.keys(fix!.messages ?? {}).sort()).toEqual(["on_failure", "on_skipped_done", "on_start", "on_success"]);
      expect(yaml.final_message).toBeUndefined();
      // Policy.
      expect(port.definition.policy).toEqual({
        gitAccess: yaml.git_access,
        workspace: yaml.workspace,
        prScoped: yaml.pr_scoped,
        prFixShaped: yaml.pr_fix_shaped,
        ...(ISSUE_THREAD_WORKFLOWS.has(name) ? { enrichIssueThread: true } : {}),
      });
      expect(yaml.prepopulate_pr_head_ref).toBeUndefined();
      expect(yaml.prepopulate_synth_branch).toBeUndefined();
      // Routing.
      expect(port.definition.classification).toEqual(yaml.classification);
      expect(port.definition.chat).toEqual(yaml.chat);
      expect(port.definition.description).toBe(yaml.description);
    });
  }
});

describe("the `pr-harvest` turn hook: core's harvest, as the YAML `onPhaseEnd` writes it", () => {
  let stateDir: string;
  const savedStateDir = process.env.STATE_DIR;
  beforeEach(() => {
    resetRuntimeConfigForTests();
    stateDir = mkdtempSync(join(tmpdir(), "fix-hook-"));
    process.env.STATE_DIR = stateDir;
  });
  afterEach(() => {
    if (savedStateDir === undefined) delete process.env.STATE_DIR;
    else process.env.STATE_DIR = savedStateDir;
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** A run row as the durable dispatch writes it: the bare repo on the row, the taskId and the snapshot on the context. */
  function store() {
    const row = {
      id: "wr-1",
      workflowName: "dependabot-ci-fix",
      repo: "widget",
      owner: "acme",
      triggerId: "acme/widget#7",
      context: { taskId: "widget-7-fix", prState: { headSha: "abc" } } as Record<string, unknown>,
      scratch: {} as Record<string, unknown>,
    };
    return {
      row,
      runs: {
        getRun: async () => row,
        mergeScratch: async (_id: string, patch: Record<string, unknown>) => void Object.assign(row.scratch, patch),
      },
      executions: {},
    };
  }

  it("parses the markers, DRAINS the journal and READS the push gate onto scratch.fixMarkers, per turn", async () => {
    const s = store();
    const checkout = join(stateDir, "sandboxes", "widget-7-fix", "widget");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    writeFileSync(join(checkout, PR_NOTES_FILE_NAME), "finding: the snapshot test pins the old output\n");
    writeFileSync(join(checkout, VERIFY_SCRIPT_NAME), "#!/usr/bin/env bash\nset -euo pipefail\nnode --test\n");
    const services = createWorkflowServices(
      {
        def: ciFix.definition as WorkflowDefinition,
        config: { sandbox: "none" },
        assets: { loadPromptTemplate: () => "", resolveSkillPaths: () => [] },
        store: s as never,
      },
      { runId: "wr-1", vars: {} },
    );
    const hook = services.turnHooks![PR_HARVEST_HOOK]!;
    const signal = new AbortController().signal;
    const input = { vars: {}, options: {} };
    const first = await hook({ runId: "wr-1", input, step: "diagnose", result: { success: true, output: diag("reproducible") }, signal });
    // The journal is drained (deleted), the gate only read.
    expect(existsSync(join(checkout, PR_NOTES_FILE_NAME))).toBe(false);
    expect(existsSync(join(checkout, VERIFY_SCRIPT_NAME))).toBe(true);
    const after = readHarvestedMarkers(s.row as never)!;
    expect(first).toEqual(s.row.scratch.fixMarkers);
    expect(after.diagnosis?.class).toBe("reproducible");
    expect(after.fix).toBeNull();
    expect(after.phases).toEqual(["diagnose"]);
    expect(after.notes.map((n) => [n.kind, n.text, n.workflow, n.phase, n.runId])).toEqual([
      ["finding", "the snapshot test pins the old output", "dependabot-ci-fix", "diagnose", "wr-1"],
    ]);
    expect(after.verifyScript).toContain("node --test");

    // A fix round: its marker lands beside the diagnosis (last of each kind wins), the phase base recorded once.
    await hook({ runId: "wr-1", input, step: "fix_iter_1", result: { success: true, output: fixed("pushed") }, signal });
    const next = readHarvestedMarkers(s.row as never)!;
    expect(next.diagnosis?.class).toBe("reproducible");
    expect(next.fix?.outcome).toBe("pushed");
    expect(next.phases).toEqual(["diagnose", "fix"]);
    expect(next.notes).toHaveLength(1);
  });

  it("a non-fix-shaped PR-scoped port drains only the journal (no markers namespace when it wrote none)", async () => {
    const s = store();
    const services = createWorkflowServices(
      {
        def: { ...(ciFix.definition as WorkflowDefinition), name: "dependabot-pr-merge", policy: { gitAccess: "repo-write", workspace: "per-target-reuse", prScoped: true } } as WorkflowDefinition,
        config: { sandbox: "none" },
        assets: { loadPromptTemplate: () => "", resolveSkillPaths: () => [] },
        store: s as never,
      },
      { runId: "wr-1", vars: {} },
    );
    const out = await services.turnHooks![PR_HARVEST_HOOK]!({
      runId: "wr-1",
      input: { vars: {}, options: {} },
      step: "assess",
      result: { success: true, output: diag("flaky") },
      signal: new AbortController().signal,
    });
    expect(out).toBeNull();
    expect(s.row.scratch.fixMarkers).toBeUndefined();
  });
});
