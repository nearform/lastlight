/**
 * The `verify` and `qa-test` ports (#435 Phase 2) on the in-memory engine.
 * One shape, two ports: a text turn, a browser turn gated on docker + the QA
 * image, and a synthesis turn whose output is the checklist's footer. The
 * skip and failure paths: a skipped OR failed browser step still lets
 * `synthesize` run on the text report alone (#509); a failed text step skips it.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import type { HostInfo, WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import type { DurableConfigView } from "#src/workflows/durable/config-view.js";
import type { PhaseMessages } from "#src/workflows/durable/lib/phase-notes.js";
import * as verify from "#workflows/verify.js";
import * as qaTest from "#workflows/qa-test.js";

interface PortCase {
  name: string;
  definition: WorkflowDefinition;
  configLayer: (cfg: DurableConfigView) => Record<string, unknown>;
  options: { parse: (v: unknown) => unknown };
  /** The YAML's phase names: text, browser, synth. */
  text: string;
  browser: string;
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
      const hosts: [HostInfo | undefined, string][] = [
        [undefined, "needs the docker sandbox; this host runs none"],
        [docker(false), "the browser-QA image (lastlight-sandbox-qa) is not built on this host"],
        [{ sandbox: "gondolin", qaImageAvailable: () => true } as HostInfo, "needs the docker sandbox; this host runs gondolin"],
      ];
      for (const [host, reason] of hosts) {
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
          // The skip note says why (#509).
          note(B, "skipped", M.browser.onSkippedDone!.replace("{{skipReason}}", reason)),
          note("synthesize", "running", M.synth.onStart),
          note("synthesize", "done", M.synth.onSuccess),
          { message: SYNTH, meta: { footer: true } },
        ]);
      }
    });
  });

  describe(`${port.name} port: run`, () => {
    it("every turn, which runs the PR's code or reads its output, gets a read-only token: only the harness posts", async () => {
      const access: Record<string, unknown> = {};
      const recording = (step: string, out: string) => (call: { opts: { githubAccess?: { profile?: string } } }) => {
        access[step] = call.opts.githubAccess?.profile;
        return out;
      };
      const t = make({
        services: QA_HOST,
        agents: { [T]: recording(T, TEXT), [B]: recording(B, BROWSER), synthesize: recording("synthesize", SYNTH) },
      });
      await t.run();
      expect(access).toEqual({ [T]: "read", [B]: "read", synthesize: "read" });
    });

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

    it("a failed browser turn: a bare failed mark, and synthesize still posts the text report (#509)", async () => {
      const t = make({ services: QA_HOST, agents: { ...allAgents, [B]: { success: false, output: "half a report", error: "chromium crashed" } } });
      expect((await t.run()).outcome).toEqual({ success: true, summary: port.successSummary });
      expect(t.calls.map((c) => c.step)).toEqual([T, B, "synthesize"]);
      const synth = t.calls[2]!;
      expect(synth.text).toContain(TEXT);
      // The failed pass's output is not handed on as if it were a report.
      expect(synth.text).not.toContain("half a report");
      expect(t.notifyCalls).toEqual([
        note(T, "running", M.text.onStart),
        note(T, "done", M.text.onSuccess),
        note(B, "running", M.browser.onStart),
        note(B, "failed"),
        note("synthesize", "running", M.synth.onStart),
        note("synthesize", "done", M.synth.onSuccess),
        { message: SYNTH, meta: { footer: true } },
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
    it("defaults every option", () => {
      expect(port.options.parse({})).toEqual({
        model: "",
        variant: "",
        browserModel: "",
        browserVariant: "",
        synthModel: "",
        synthVariant: "",
        requiresSandbox: "docker",
      });
    });

  });
}
