/**
 * The `verify` and `qa-test` ports (#435 Phase 2) on the in-memory engine.
 * One shape, two ports: a text turn, a browser turn gated on docker + the QA
 * image, and a synthesis turn whose output is the checklist's footer. The
 * skip and failure paths are the YAML scheduler's: `synthesize` is
 * `none_failed_min_one_success`, so a skipped browser step still lets it run
 * on the text report alone, while a failed dep skips it.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import type { HostInfo, WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";
import { getWorkflow } from "#src/workflows/loader.js";
import { stepsFromPhases } from "#src/notify/model.js";
import { configOptionLayer } from "#src/workflows/durable/workflows/index.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import type { DurableConfigView } from "#src/workflows/durable/workflows/config-view.js";
import type { PhaseMessages } from "#src/workflows/durable/lib/phase-notes.js";
import * as verify from "#src/workflows/durable/workflows/verify.js";
import * as qaTest from "#src/workflows/durable/workflows/qa-test.js";

interface PortCase {
  name: string;
  definition: WorkflowDefinition;
  configLayer: (cfg: DurableConfigView) => Record<string, unknown>;
  options: { parse: (v: unknown) => unknown };
  /** The YAML's phase names: text, browser, synth. */
  text: string;
  browser: string;
  /** The model template key. */
  key: string;
  textSkills: string[];
  browserSkills: string[];
  prompts: { text: string; browser: string; synth: string };
  /** The synth prompt's vars for the text and browser reports. */
  textVar: string;
  browserVar: string;
  messages: { text: PhaseMessages; browser: PhaseMessages; synth: PhaseMessages };
  successSummary: string;
}

const PORTS: PortCase[] = [
  {
    name: "verify",
    definition: verify.definition,
    configLayer: verify.configLayer,
    options: verify.options,
    text: "verify",
    browser: "verify_browser",
    key: "verify",
    textSkills: ["verify", "building"],
    browserSkills: ["verify", "building", "browser-qa"],
    prompts: { text: "prompts/verify.md", browser: "prompts/verify-browser.md", synth: "prompts/verify-synth.md" },
    textVar: "verifyResult",
    browserVar: "verifyBrowserResult",
    messages: { text: verify.VERIFY_MESSAGES, browser: verify.BROWSER_MESSAGES, synth: verify.SYNTH_MESSAGES },
    successSummary: "Verdict posted",
  },
  {
    name: "qa-test",
    definition: qaTest.definition,
    configLayer: qaTest.configLayer,
    options: qaTest.options,
    text: "qa_test",
    browser: "qa_browser",
    key: "qa-test",
    textSkills: ["qa-test", "building"],
    browserSkills: ["qa-test", "building", "browser-qa"],
    prompts: { text: "prompts/qa-test.md", browser: "prompts/qa-browser.md", synth: "prompts/qa-synth.md" },
    textVar: "qaResult",
    browserVar: "qaBrowserResult",
    messages: { text: qaTest.QA_MESSAGES, browser: qaTest.BROWSER_MESSAGES, synth: qaTest.SYNTH_MESSAGES },
    successSummary: "Report posted",
  },
];

const vars = {
  owner: "acme",
  repo: "widget",
  issueNumber: 12,
  issueTitle: "Add rate limiter",
  issueBody: "Block at 100 req/s.",
  commentBody: "confirm the limiter blocks at 100 req/s",
  branch: "lastlight/12-add-rate-limiter",
  baseBranch: "main",
  issueDir: ".lastlight/issue-12",
  artifactBaseUrl: "",
  taskId: "widget-12-verify-x",
};
const readPrompt = (p: string) => readFileSync(new URL(`../../../../workflows/${p}`, import.meta.url), "utf8");
const docker = (qa: boolean): HostInfo => ({ sandbox: "docker", qaImageAvailable: () => qa });
const QA_HOST = { host: docker(true) };
const TEXT = "Text report: blocked at request 101. {{text}}";
const BROWSER = "Browser report: ![limit](https://x/limit.png) {{browser}}";
const SYNTH = "**CONFIRMED** — the limiter blocks. {{x}}";

const note = (step: string, status: string, message = "") => ({ message, meta: { step, status } });

for (const port of PORTS) {
  const prompts = Object.fromEntries(Object.values(port.prompts).map((p) => [p, readPrompt(p)]));
  const T = port.text;
  const B = port.browser;
  const M = port.messages;
  const allAgents = { [T]: TEXT, [B]: BROWSER, synthesize: `  ${SYNTH}\n` };
  const make = (opts: Partial<WorkflowTestOptions> = {}) =>
    workflowTest(port.definition, { vars, prompts, agents: allAgents, ...opts });

  describe(`${port.name} port: the browser gate`, () => {
    it("on a host with no docker, or docker without the QA image: the browser step skips, synthesize runs on the text report alone and is the footer", async () => {
      const hosts = [undefined, docker(false), { sandbox: "gondolin", qaImageAvailable: () => true } as HostInfo];
      for (const host of hosts) {
        const t = make(host ? { services: { host } } : {});
        const r = await t.run();
        expect(r.outcome).toEqual({ success: true, summary: port.successSummary });
        expect(t.calls.map((c) => c.step)).toEqual([T, "synthesize"]);
        const synth = t.calls[1]!;
        expect(synth.text).toContain(TEXT);
        // No browser var: the prompt's `{{#if <browserVar>}}` blocks drop out.
        expect(synth.text).not.toContain("Browser-QA report");
        expect(synth.text).not.toContain("screenshot");
        expect(t.notifyCalls).toEqual([
          note(T, "running", M.text.onStart),
          note(T, "done", M.text.onSuccess),
          note(B, "skipped", M.browser.onSkippedDone),
          note("synthesize", "running", M.synth.onStart),
          note("synthesize", "done", M.synth.onSuccess),
          { message: SYNTH, meta: { footer: true } },
        ]);
      }
    });
  });

  describe(`${port.name} port: run`, () => {
    it("runs all three turns on docker + QA, then sets the synthesis as the footer, unrendered", async () => {
      const t = make({
        services: QA_HOST,
        options: { model: "m/t", variant: "high", browserModel: "m/b", browserVariant: "low", synthModel: "m/s", synthVariant: "medium" },
      });
      const r = await t.run();
      expect(r.outcome).toEqual({ success: true, summary: port.successSummary });
      expect(t.calls.map((c) => c.step)).toEqual([T, B, "synthesize"]);
      const [text, browser, synth] = t.calls;
      expect(text!.config).toMatchObject({ model: "m/t", variant: "high", skillPaths: port.textSkills.map((s) => `/skills/${s}`) });
      expect(text!.config.sandboxImage).toBeUndefined();
      expect(text!.text).toContain(vars.commentBody);
      expect(text!.text).toContain(vars.branch);
      expect(browser!.config).toMatchObject({ model: "m/b", variant: "low", sandboxImage: "qa", skillPaths: port.browserSkills.map((s) => `/skills/${s}`) });
      expect(browser!.text).toContain(vars.issueDir);
      expect(synth!.config).toMatchObject({ model: "m/s", variant: "medium" });
      expect(synth!.config.sandboxImage).toBeUndefined();
      expect(synth!.config.skillPaths).toBeUndefined();
      // Both reports reach the synthesis prompt as vars: `{{…}}` in them stays literal.
      expect(synth!.text).toContain(TEXT);
      expect(synth!.text).toContain(BROWSER);
      expect(synth!.text).toContain(vars.commentBody);
      expect(t.notifyCalls).toEqual([
        note(T, "running", M.text.onStart),
        note(T, "done", M.text.onSuccess),
        note(B, "running", M.browser.onStart),
        note(B, "done", M.browser.onSuccess),
        note("synthesize", "running", M.synth.onStart),
        note("synthesize", "done", M.synth.onSuccess),
        { message: SYNTH, meta: { footer: true } },
      ]);
    });

    it("a failed text turn: on_failure, both downstream steps skipped with no message, the run fails, no footer", async () => {
      const t = make({ services: QA_HOST, agents: { ...allAgents, [T]: { success: false, output: "", error: "install failed" } } });
      expect((await t.run()).outcome).toEqual({ success: false, summary: "install failed" });
      expect(t.calls.map((c) => c.step)).toEqual([T]);
      expect(t.notifyCalls).toEqual([
        note(T, "running", M.text.onStart),
        note(T, "failed", M.text.onFailure),
        note(B, "skipped"),
        note("synthesize", "skipped"),
      ]);
      // The gate is never asked: the browser step is trigger-rule skipped first.
      expect(t.executed()).not.toContain(`${B}:available`);
    });

    it("a failed browser turn: a bare failed mark (no on_failure), synthesize skipped, the run fails", async () => {
      const t = make({ services: QA_HOST, agents: { ...allAgents, [B]: { success: false, output: "", error: "chromium crashed" } } });
      expect((await t.run()).outcome).toEqual({ success: false, summary: "chromium crashed" });
      expect(t.calls.map((c) => c.step)).toEqual([T, B]);
      expect(t.notifyCalls).toEqual([
        note(T, "running", M.text.onStart),
        note(T, "done", M.text.onSuccess),
        note(B, "running", M.browser.onStart),
        note(B, "failed"),
        note("synthesize", "skipped"),
      ]);
    });

    it("a failed synthesis: on_failure, the run fails, no footer", async () => {
      const t = make({ services: QA_HOST, agents: { ...allAgents, synthesize: { success: false, output: "", error: "model 500" } } });
      expect((await t.run()).outcome).toEqual({ success: false, summary: "model 500" });
      expect(t.notifyCalls.slice(-2)).toEqual([note("synthesize", "running", M.synth.onStart), note("synthesize", "failed", M.synth.onFailure)]);
      expect(t.notifyCalls.some((n) => n.meta && "footer" in n.meta)).toBe(false);
    });

    it("parks on a usage limit with no failure note, and resumes without re-posting or re-running a turn", async () => {
      const t = make({
        services: QA_HOST,
        agents: { ...allAgents, [B]: { success: false, output: "", stopReason: "usage_limit" }, [`${B}:resume:1`]: BROWSER },
      });
      expect((await t.run()).status).toBe("parked");
      expect(t.notifyCalls).toEqual([note(T, "running", M.text.onStart), note(T, "done", M.text.onSuccess), note(B, "running", M.browser.onStart)]);
      await t.admit(`${B}:usage-limit:1`);
      await t.restart();
      expect(t.state().status).toBe("completed");
      expect(t.notifyCalls).toHaveLength(7);
      expect(t.notifyCalls.at(-1)).toEqual({ message: SYNTH, meta: { footer: true } });
      // The text turn ran once; a replay of the finished run re-posts nothing.
      expect(t.calls.filter((c) => c.step === T)).toHaveLength(1);
      const calls = t.calls.length;
      await t.restart();
      expect(t.notifyCalls).toHaveLength(7);
      expect(t.calls).toHaveLength(calls);
    });

    it("records only step names its committed graph has a node for (decision 10)", async () => {
      const graph = JSON.parse(
        readFileSync(new URL(`../../../../workflow-graphs/${port.name}@1.json`, import.meta.url), "utf8"),
      ) as GraphDocument;
      const fail = { success: false, output: "", error: "x" };
      const scenarios: Array<[NonNullable<WorkflowTestOptions["agents"]>, HostInfo | undefined]> = [
        [allAgents, undefined],
        [allAgents, docker(true)],
        [{ ...allAgents, [T]: fail }, docker(true)],
        [{ ...allAgents, [B]: fail }, docker(true)],
        [{ ...allAgents, synthesize: fail }, docker(true)],
        [{ ...allAgents, [T]: { success: false, output: "", stopReason: "usage_limit" as const }, [`${T}:resume:1`]: TEXT }, docker(true)],
      ];
      for (const [agents, host] of scenarios) {
        const t = workflowTest(port.definition, { vars, prompts, agents, ...(host ? { services: { host } } : {}) });
        await t.run();
        if (t.state().status === "parked") await t.admit(`${T}:usage-limit:1`);
        expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
      }
    });
  });

  describe(`${port.name} port: config and parity`, () => {
    it("defaults every option; each phase reads the template key, then its own phase name, then the default", () => {
      expect(port.options.parse({})).toEqual({
        model: "",
        variant: "",
        browserModel: "",
        browserVariant: "",
        synthModel: "",
        synthVariant: "",
        requiresSandbox: "docker",
      });
      // The template key wins for every phase.
      expect(port.configLayer({ models: { default: "m/d", [T]: "m/t", [B]: "m/b", synthesize: "m/s", [port.key]: "m/k" }, variants: { [port.key]: "high" } })).toEqual({
        model: "m/k",
        variant: "high",
        browserModel: "m/k",
        browserVariant: "high",
        synthModel: "m/k",
        synthVariant: "high",
      });
      // Without it, each phase's own name (`resolveModelVariant`'s `modelFor(phaseName)`).
      // `verify`'s text phase IS named after the template key, so there a
      // `models.verify` is the template and wins for every phase.
      const textIsKey = T === port.key;
      expect(port.configLayer({ models: { default: "m/d", [T]: "m/t", [B]: "m/b", synthesize: "m/s" }, variants: { [B]: "low", default: "min" } })).toEqual({
        model: "m/t",
        variant: "min",
        browserModel: textIsKey ? "m/t" : "m/b",
        browserVariant: "low",
        synthModel: textIsKey ? "m/t" : "m/s",
        synthVariant: "min",
      });
      expect(port.configLayer({ models: { default: "m/d", [B]: "m/b", synthesize: "m/s" }, variants: {} })).toMatchObject({
        model: "m/d",
        browserModel: "m/b",
        synthModel: "m/s",
      });
      expect(configOptionLayer(port.name, { models: { default: "m/d" }, variants: {} })).toMatchObject({ model: "m/d", synthModel: "m/d" });
    });

    it(`matches workflows/${port.name}.yaml: the checklist, phases, messages, policy and routing`, () => {
      const yaml = getWorkflow(port.name);
      expect(yaml.phases.map((p) => [p.name, p.type ?? "agent", p.depends_on, p.trigger_rule])).toEqual([
        ["phase_0", "context", [], undefined],
        [T, "agent", ["phase_0"], undefined],
        [B, "agent", [T], undefined],
        // A browser skip still runs synthesize; a failed dep (or no succeeded one) does not.
        ["synthesize", "agent", [T, B], "none_failed_min_one_success"],
      ]);
      expect(yaml.status_checklist).toBe(true);
      expect(port.definition.checklist?.steps).toEqual(stepsFromPhases(yaml).map(({ key, label }) => ({ key, label })));
      const [, text, browser, synth] = yaml.phases;
      for (const p of [text!, browser!, synth!]) {
        expect(p.model).toBe(`{{models.${port.key}}}`);
        expect(p.variant).toBe(`{{variants.${port.key}}}`);
      }
      expect([text!.prompt, browser!.prompt, synth!.prompt]).toEqual([port.prompts.text, port.prompts.browser, port.prompts.synth]);
      expect(text!.skills).toEqual(port.textSkills);
      expect(browser!.skills).toEqual(port.browserSkills);
      expect(synth!.skills).toBeUndefined();
      expect(text!.requires_sandbox).toBeUndefined();
      expect(browser!.requires_sandbox).toBe("docker");
      expect(browser!.sandbox_image).toBe("qa");
      expect([text!.output_var, browser!.output_var, synth!.output_var]).toEqual([port.textVar, port.browserVar, "synthesisResult"]);
      expect(yaml.final_message).toBe("{{synthesisResult}}");
      const msgs = (m: PhaseMessages) =>
        Object.fromEntries(
          Object.entries({ on_start: m.onStart, on_success: m.onSuccess, on_failure: m.onFailure, on_skipped_done: m.onSkippedDone }).filter(([, v]) => v !== undefined),
        );
      expect(text!.messages).toEqual(msgs(port.messages.text));
      expect(browser!.messages).toEqual(msgs(port.messages.browser));
      expect(synth!.messages).toEqual(msgs(port.messages.synth));
      expect(port.definition.policy).toEqual({
        gitAccess: yaml.git_access,
        workspace: yaml.workspace ?? "per-run",
        prepopulateSynthBranch: yaml.prepopulate_synth_branch,
        prepopulatePrHeadRef: yaml.prepopulate_pr_head_ref,
      });
      expect(port.definition.classification).toEqual(yaml.classification);
      expect(port.definition.chat).toEqual(yaml.chat);
    });
  });
}
