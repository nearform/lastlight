/**
 * The `explore` port (#435 Phase 2) on the in-memory engine: read the
 * context, a reply-gated socratic loop whose Q&A renders exactly as the YAML
 * engine's `{{scratch.socratic.qa}}`, then synthesize and publish, every
 * message an edit of the one status checklist.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { renderTemplate, type TemplateContext } from "lastlight-workflow-engine";
import { workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";
import { getWorkflow } from "#src/workflows/loader.js";
import { stepsFromPhases } from "#src/notify/model.js";
import { ISSUE_THREAD_WORKFLOWS } from "#src/engine/issue-dispatch.js";
import { configOptionLayer } from "#src/workflows/durable/workflows/index.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import type { PhaseMessages } from "#src/workflows/durable/lib/phase-notes.js";
import {
  configLayer,
  definition,
  GATE_MESSAGE,
  MAX_ROUNDS,
  options,
  PUBLISH_MESSAGES,
  READ_MESSAGES,
  SYNTH_MESSAGES,
} from "#src/workflows/durable/workflows/explore.js";

const vars = {
  owner: "acme",
  repo: "widget",
  issueNumber: 12,
  issueTitle: "Add webhooks",
  issueBody: "",
  commentBody: "explore this",
  branch: "lastlight/12-add-webhooks",
  baseBranch: "main",
  issueDir: ".lastlight/issue-12",
  externalizeArtifacts: false,
  taskId: "widget-12-explore-x",
};
const PROMPTS = ["prompts/explore-read.md", "prompts/explore-ask.md", "prompts/explore-synthesize.md", "prompts/explore-publish.md"];
const prompts = Object.fromEntries(PROMPTS.map((p) => [p, readFileSync(new URL(`../../../../workflows/${p}`, import.meta.url), "utf8")]));

const BASELINE = "What we know: webhooks are new. {{b}}";
const Q1 = "  I'd extend `EventBus` rather than add a service. Sound right? {{q}}\n";
const Q2 = "Should deliveries retry? I'd say 3 times.";
const READY = "I have enough.\nREADY";
const SPEC = "Spec covers delivery and retries.";
const PUBLISHED = "**Spec published:** https://github.com/acme/widget/issues/12#issuecomment-5 {{p}}";
const AT = "2026-12-14T10:00:00.000Z";

const note = (step: string, status: string, message = "") => ({ message, meta: { step, status } });
const render = (template: string, extra: Record<string, unknown> = {}) =>
  renderTemplate(template, { ...vars, ...extra } as unknown as TemplateContext);
const readStart = note("read_context", "running", render(READ_MESSAGES.onStart!));
const readDone = note("read_context", "done", render(READ_MESSAGES.onSuccess!));
const gateText = (question: string) => `${question.trim()}\n\n---\n\n${render(GATE_MESSAGE).trim()}`;

const make = (agents: NonNullable<WorkflowTestOptions["agents"]>, opts: Partial<WorkflowTestOptions> = {}) =>
  workflowTest(definition, {
    vars,
    prompts,
    agents: { read_context: BASELINE, synthesize: SPEC, publish: PUBLISHED, ...agents },
    ...opts,
  });
const promptOf = (t: ReturnType<typeof make>, step: string) => t.calls.find((c) => c.step === step)!.text;
/** What the YAML engine renders for `{{scratch.socratic.qa}}` (`renderTemplate` → JSON.stringify). */
const qaJson = (qa: Array<{ question: string; answer: string; sender: string; at: string }>) => JSON.stringify(qa);

describe("explore port: run", () => {
  it("READY on round 1: no gate, synthesize and publish, the publish output as the step's note and the ledger's terminal marker", async () => {
    const t = make({ socratic_iter_1: READY }, { options: { model: "m/r", askModel: "m/a", synthModel: "m/s", publishModel: "m/p", askVariant: "high" } });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: "Spec published", terminalPhase: "complete" });
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1", "synthesize", "publish"]);
    expect(t.approvalRequests).toEqual([]);
    const [read, ask, synth, publish] = t.calls;
    for (const c of [read!, ask!, synth!]) expect(c.config).toMatchObject({ unrestrictedEgress: true, webSearch: true });
    expect(publish!.config.unrestrictedEgress).toBeFalsy();
    expect(publish!.config.webSearch).toBeFalsy();
    expect([read, ask, synth, publish].map((c) => c!.config.model)).toEqual(["m/r", "m/a", "m/s", "m/p"]);
    expect(ask!.config.variant).toBe("high");
    expect(read!.text).toContain("explore this");
    // Round 1: the baseline as written, the "first round" placeholder, the round counter.
    expect(ask!.text).toContain(BASELINE);
    expect(ask!.text).toContain("_(no questions answered yet — this is the first round)_");
    expect(ask!.text).toContain(`This is iteration 1 of\n${MAX_ROUNDS}.`);
    // No reply yet: `{{scratch.socratic.qa}}` renders empty, as on the YAML path.
    expect(synth!.text).toContain("## Full Q&A transcript\n\n```\n\n```");
    expect(synth!.text).toContain(BASELINE);
    expect(t.notifyCalls).toEqual([
      readStart,
      readDone,
      note("socratic", "running"),
      note("socratic", "done"),
      note("synthesize", "running", SYNTH_MESSAGES.onStart),
      note("synthesize", "done"),
      note("publish", "running", PUBLISH_MESSAGES.onStart),
      note("publish", "done", PUBLISHED),
    ]);
  });

  it("two rounds with a reply between, across a restart: the reply reaches round 2 and synthesize as the YAML's Q&A JSON", async () => {
    const t = make({ socratic_iter_1: Q1, socratic_iter_2: READY });
    expect((await t.run()).status).toBe("parked");
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1"]);
    expect(t.approvalRequests).toHaveLength(1);
    const [gate] = t.approvalRequests;
    expect(gate).toMatchObject({ gate: "socratic_iter_1", kind: "reply", step: "socratic", summary: `Loop socratic iteration 1/${MAX_ROUNDS} complete.` });
    // The round's question (literal `{{q}}`), then the gate message.
    expect(gate!.message!("approval-1")).toBe(gateText(Q1));
    await t.restart();
    expect(t.state().status).toBe("parked");
    expect(t.calls).toHaveLength(2);

    await t.reply("socratic_iter_1", "Yes, extend it. {{a}}", { by: "alice", at: AT });
    const r = t.state();
    expect(r.outcome).toEqual({ success: true, summary: "Spec published", terminalPhase: "complete" });
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1", "socratic_iter_2", "synthesize", "publish"]);
    const qa = qaJson([{ question: Q1, answer: "Yes, extend it. {{a}}", sender: "alice", at: AT }]);
    const round2 = promptOf(t, "socratic_iter_2");
    expect(round2).toContain(`## Q&A accumulated so far in this thread\n\n\n\`\`\`\n${qa}\n\`\`\`\n`);
    expect(round2).not.toContain("no questions answered yet");
    expect(round2).toContain("This is iteration 2 of");
    expect(round2).toContain(BASELINE);
    expect(promptOf(t, "synthesize")).toContain(`## Full Q&A transcript\n\n\`\`\`\n${qa}\n\`\`\``);
    expect(t.notifyCalls).toEqual([
      readStart,
      readDone,
      note("socratic", "running"),
      // The gate held the step `awaiting` (the app's job); answered, it runs again.
      note("socratic", "running"),
      note("socratic", "done"),
      note("synthesize", "running", SYNTH_MESSAGES.onStart),
      note("synthesize", "done"),
      note("publish", "running", PUBLISH_MESSAGES.onStart),
      note("publish", "done", PUBLISHED),
    ]);
  });

  it("runs out of rounds: gates after the last round too, marks socratic failed, then synthesizes from all eight answers", async () => {
    const t = make({ "socratic_iter_*": Q2 });
    await t.run();
    for (let i = 1; i <= MAX_ROUNDS; i++) {
      expect(t.state().status).toBe("parked");
      await t.reply(`socratic_iter_${i}`, `answer ${i}`, { by: "bob", at: AT });
    }
    expect(t.state().outcome).toEqual({ success: true, summary: "Spec published", terminalPhase: "complete" });
    expect(t.approvalRequests.map((a) => a.gate)).toEqual(Array.from({ length: MAX_ROUNDS }, (_, i) => `socratic_iter_${i + 1}`));
    expect(t.calls.filter((c) => c.step.startsWith("socratic_iter_"))).toHaveLength(MAX_ROUNDS);
    const qa = qaJson(Array.from({ length: MAX_ROUNDS }, (_, i) => ({ question: Q2, answer: `answer ${i + 1}`, sender: "bob", at: AT })));
    expect(promptOf(t, "synthesize")).toContain(qa);
    expect(t.notifyCalls).toContainEqual(note("socratic", "failed"));
    expect(t.notifyCalls.at(-1)).toEqual(note("publish", "done", PUBLISHED));
  });

  it("a soft round is retried once; still soft, the loop completes and the run goes on", async () => {
    const soft = { success: false, output: "", stopReason: "unknown" as const };
    const t = make({ socratic_iter_1: soft, socratic_iter_1_retry: soft });
    expect((await t.run()).outcome).toMatchObject({ success: true });
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1", "socratic_iter_1_retry", "synthesize", "publish"]);
    expect(t.notifyCalls).toContainEqual(note("socratic", "done"));
  });

  it("a soft round whose retry answers READY continues normally", async () => {
    const t = make({ socratic_iter_1: { success: false, output: "", stopReason: "error_truncated" }, socratic_iter_1_retry: READY });
    expect((await t.run()).outcome).toMatchObject({ success: true });
    expect(t.calls.map((c) => c.step)).toContain("socratic_iter_1_retry");
  });

  it("a hard round failure fails socratic, skips synthesize and publish, and fails the run", async () => {
    const t = make({ socratic_iter_1: { success: false, output: "", error: "sandbox died", stopReason: "error_fatal" } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "sandbox died" });
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1"]);
    expect(t.notifyCalls.slice(2)).toEqual([
      note("socratic", "running"),
      note("socratic", "failed"),
      note("synthesize", "skipped"),
      note("publish", "skipped"),
    ]);
  });

  it("a rejected (timed-out) reply gate fails the run", async () => {
    const t = make({ socratic_iter_1: Q1 });
    await t.run();
    await t.reject("socratic_iter_1", "approval timed out after 72h");
    expect(t.state().outcome).toEqual({ success: false, summary: "approval timed out after 72h" });
    expect(t.notifyCalls.slice(-3)).toEqual([note("socratic", "failed"), note("synthesize", "skipped"), note("publish", "skipped")]);
  });

  it("a failed read_context: a bare failed mark, every later step skipped", async () => {
    const t = make({ read_context: { success: false, output: "", error: "clone failed" } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "clone failed" });
    expect(t.notifyCalls).toEqual([
      readStart,
      note("read_context", "failed"),
      note("socratic", "skipped"),
      note("synthesize", "skipped"),
      note("publish", "skipped"),
    ]);
  });

  it("a failed synthesize skips publish; a failed publish posts its on_failure", async () => {
    const s = make({ socratic_iter_1: READY, synthesize: { success: false, output: "", error: "x" } });
    expect((await s.run()).outcome).toEqual({ success: false, summary: "x" });
    expect(s.notifyCalls.slice(-2)).toEqual([note("synthesize", "failed"), note("publish", "skipped")]);

    const p = make({ socratic_iter_1: READY, publish: { success: false, output: "", error: "403" } });
    expect((await p.run()).outcome).toEqual({ success: false, summary: "403" });
    expect(p.notifyCalls.slice(-2)).toEqual([note("publish", "running", PUBLISH_MESSAGES.onStart), note("publish", "failed", PUBLISH_MESSAGES.onFailure)]);
  });

  it("a `#N` in the publish output is the run's PR: the step is re-marked with the link (the YAML terminal-phase wrap-up)", async () => {
    const t = make({ socratic_iter_1: READY, publish: "Opened https://github.com/acme/widget/pull/31 for #31" });
    expect((await t.run()).outcome).toEqual({ success: true, summary: "Spec published", terminalPhase: "complete", prNumber: 31 });
    expect(t.notifyCalls.at(-1)).toEqual(note("publish", "done", "[PR #31](https://github.com/acme/widget/pull/31)"));
  });

  it("parks on a usage limit with no failure note, resumes, and a replay re-posts nothing", async () => {
    const t = make({
      socratic_iter_1: READY,
      read_context: { success: false, output: "", stopReason: "usage_limit" },
      "read_context:resume:1": BASELINE,
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.notifyCalls).toEqual([readStart]);
    await t.admit("read_context:usage-limit:1");
    await t.restart();
    expect(t.state().status).toBe("completed");
    const posted = t.notifyCalls.length;
    const calls = t.calls.length;
    await t.restart();
    expect(t.notifyCalls).toHaveLength(posted);
    expect(t.calls).toHaveLength(calls);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(readFileSync(new URL("../../../../workflow-graphs/explore@1.json", import.meta.url), "utf8")) as GraphDocument;
    const soft = { success: false, output: "", stopReason: "unknown" as const };
    const fail = { success: false, output: "", error: "x" };
    const scenarios: Array<{ agents: NonNullable<WorkflowTestOptions["agents"]>; replies?: number; reject?: boolean }> = [
      { agents: { socratic_iter_1: READY } },
      { agents: { socratic_iter_1: Q1, socratic_iter_2: READY }, replies: 1 },
      { agents: { socratic_iter_1: soft, socratic_iter_1_retry: soft } },
      { agents: { socratic_iter_1: Q1 }, reject: true },
      { agents: { read_context: fail } },
      { agents: { socratic_iter_1: fail } },
      { agents: { socratic_iter_1: READY, synthesize: fail } },
      { agents: { socratic_iter_1: READY, publish: fail } },
      { agents: { socratic_iter_1: READY, publish: "PR #4" } },
    ];
    for (const s of scenarios) {
      const t = make(s.agents);
      await t.run();
      for (let i = 1; i <= (s.replies ?? 0); i++) await t.reply(`socratic_iter_${i}`, "ok");
      if (s.reject) await t.reject("socratic_iter_1");
      expect(t.state().status).not.toBe("parked");
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });
});

describe("explore port: config and parity", () => {
  it("defaults every option; each phase reads its template key, then its phase name, then the default", () => {
    expect(options.parse({})).toEqual({
      model: "",
      variant: "",
      askModel: "",
      askVariant: "",
      synthModel: "",
      synthVariant: "",
      publishModel: "",
      publishVariant: "",
    });
    expect(
      configLayer({
        models: { default: "m/d", explore: "m/e", architect: "m/a", executor: "m/x", read_context: "m/r", socratic: "m/s", synthesize: "m/y", publish: "m/p" },
        variants: { default: "low", read_context: "high", socratic: "max" },
      }),
    ).toEqual({
      model: "m/e",
      variant: "high",
      askModel: "m/e",
      askVariant: "max",
      synthModel: "m/a",
      synthVariant: "low",
      publishModel: "m/x",
      publishVariant: "low",
    });
    expect(configLayer({ models: { default: "m/d", socratic: "m/s", publish: "m/p" }, variants: {} })).toEqual({
      model: "m/d",
      variant: "",
      askModel: "m/s",
      askVariant: "",
      synthModel: "m/d",
      synthVariant: "",
      publishModel: "m/p",
      publishVariant: "",
    });
    expect(configOptionLayer("explore", { models: { default: "m/d" }, variants: {} })).toMatchObject({ model: "m/d", publishModel: "m/d" });
  });

  it("matches workflows/explore.yaml: phases, loop, messages, checklist, policy and routing", () => {
    const yaml = getWorkflow("explore");
    expect(yaml.phases.map((p) => [p.name, p.type ?? "agent"])).toEqual([
      ["phase_0", "context"],
      ["read_context", "agent"],
      ["socratic", "agent"],
      ["synthesize", "agent"],
      ["publish", "agent"],
    ]);
    expect(yaml.phases.some((p) => p.depends_on?.length || p.trigger_rule)).toBe(false);
    expect(yaml.status_checklist).toBe(true);
    expect(definition.checklist?.steps).toEqual(stepsFromPhases(yaml).map(({ key, label }) => ({ key, label })));
    const [, read, ask, synth, publish] = yaml.phases;
    expect([read!.prompt, ask!.prompt, synth!.prompt, publish!.prompt]).toEqual(PROMPTS);
    expect([read!.model, ask!.model, synth!.model, publish!.model]).toEqual([
      "{{models.explore}}",
      "{{models.explore}}",
      "{{models.architect}}",
      "{{models.executor}}",
    ]);
    for (const p of yaml.phases) expect(p.variant).toBeUndefined();
    expect([read, ask, synth, publish].map((p) => [p!.unrestricted_egress ?? false, p!.web_search ?? false])).toEqual([
      [true, true],
      [true, true],
      [true, true],
      [false, false],
    ]);
    expect([read!.output_var, ask!.output_var, synth!.output_var, publish!.output_var]).toEqual(["baseline", undefined, "spec", "publishResult"]);
    for (const p of yaml.phases) expect(p.skills ?? []).toEqual([]);
    expect(publish!.on_success).toEqual({ set_phase: "complete" });
    expect(yaml.final_message).toBeUndefined();
    const loop = ask!.generic_loop!;
    expect(loop).toEqual({
      max_iterations: MAX_ROUNDS,
      until: "output.contains('READY')",
      interactive: true,
      gate_kind: "reply",
      scratch_key: "socratic",
      on_soft_failure: { retries: 1, then: "complete" },
      gate_message: GATE_MESSAGE,
      // The port passes no `previousOutput`; the prompts never read it.
      fresh_context: false,
    });
    const msgs = (m: PhaseMessages) =>
      Object.fromEntries(Object.entries({ on_start: m.onStart, on_success: m.onSuccess, on_failure: m.onFailure }).filter(([, v]) => v !== undefined));
    expect(read!.messages).toEqual(msgs(READ_MESSAGES));
    expect(ask!.messages).toBeUndefined();
    expect(synth!.messages).toEqual(msgs(SYNTH_MESSAGES));
    expect(publish!.messages).toEqual(msgs(PUBLISH_MESSAGES));
    expect(definition.policy).toEqual({
      gitAccess: yaml.git_access,
      workspace: yaml.workspace ?? "per-run",
      enrichIssueThread: ISSUE_THREAD_WORKFLOWS.has("explore"),
    });
    expect(yaml.prepopulate_synth_branch).toBeFalsy();
    expect(yaml.prepopulate_pr_head_ref).toBeFalsy();
    expect(yaml.pr_scoped).toBeFalsy();
    expect(definition.classification).toEqual(yaml.classification);
    expect(definition.chat).toEqual(yaml.chat);
  });
});
