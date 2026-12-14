/**
 * The `demo` port (#435 Phase 2) on the in-memory engine: the YAML
 * scheduler's `requires_sandbox: docker` + `sandbox_image: qa` skip, one
 * recording turn in the QA image, and every message as an edit of the one
 * status checklist (`demo` step transitions, the output as its footer).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import type { HostInfo } from "lastlight-workflow-engine/durable";
import { workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";
import { getWorkflow } from "#src/workflows/loader.js";
import { stepsFromPhases } from "#src/notify/model.js";
import { configLayer, definition, MESSAGES, options } from "#src/workflows/durable/workflows/demo.js";
import { configOptionLayer } from "#src/workflows/durable/workflows/index.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";

const vars = {
  owner: "acme",
  repo: "widget",
  issueNumber: 12,
  issueTitle: "Add dark-mode toggle",
  issueBody: "Show the toggle in the header.",
  branch: "lastlight/12-dark-mode",
  baseBranch: "main",
  issueDir: ".lastlight/issue-12",
  taskId: "widget-12-demo-x",
};
const prompts = { "prompts/demo.md": readFileSync(new URL("../../../../workflows/prompts/demo.md", import.meta.url), "utf8") };
const docker = (qa: boolean): HostInfo => ({ sandbox: "docker", qaImageAvailable: () => qa });
const QA_HOST = { host: docker(true) };
const REPORT = "Recorded the toggle: ![demo]({{x}}) 30s mp4.";

const step = (status: string, message: string) => ({ message, meta: { step: "demo", status } });

describe("demo port: the sandbox gate", () => {
  it("skips without failing on a host with no docker, and on docker without the QA image", async () => {
    for (const services of [{}, { services: { host: docker(false) } }, { services: { host: { sandbox: "gondolin", qaImageAvailable: () => true } as HostInfo } }]) {
      const t = workflowTest(definition, { vars, prompts, agents: { demo: REPORT }, ...services });
      const r = await t.run();
      expect(r.outcome).toEqual({ success: true, summary: "Demo skipped: needs the docker browser-QA image" });
      expect(t.calls).toEqual([]);
      // No footer: the YAML's `{{demoResult}}` renders empty on a skip.
      expect(t.notifyCalls).toEqual([step("skipped", MESSAGES.onSkippedDone!)]);
    }
  });
});

describe("demo port: run", () => {
  it("records in the QA image with the YAML's skills, then sets the output as the footer, unrendered", async () => {
    const t = workflowTest(definition, {
      vars,
      prompts,
      options: { model: "m/demo", variant: "high" },
      agents: { demo: `  ${REPORT}\n` },
      services: QA_HOST,
    });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: "Demo recorded" });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.config).toMatchObject({
      model: "m/demo",
      variant: "high",
      sandboxImage: "qa",
      skillPaths: ["/skills/demo", "/skills/browser-qa", "/skills/building"],
    });
    expect(t.calls[0]!.text).toContain("lastlight/12-dark-mode");
    expect(t.notifyCalls).toEqual([
      step("running", MESSAGES.onStart!),
      step("done", MESSAGES.onSuccess!),
      // `{{x}}` in the agent's text is posted as written.
      { message: REPORT, meta: { footer: true } },
    ]);
  });

  it("a failed turn marks the step failed, fails the run, and sets no footer", async () => {
    const t = workflowTest(definition, {
      vars,
      prompts,
      agents: { demo: { success: false, output: "", error: "ffmpeg exited 1" } },
      services: QA_HOST,
    });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "ffmpeg exited 1" });
    expect(t.notifyCalls).toEqual([step("running", MESSAGES.onStart!), step("failed", MESSAGES.onFailure!)]);
  });

  it("parks on a usage limit with no failure note, and resumes without re-posting", async () => {
    const t = workflowTest(definition, {
      vars,
      prompts,
      agents: { demo: { success: false, output: "", stopReason: "usage_limit" }, "demo:resume:1": REPORT },
      services: QA_HOST,
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.notifyCalls).toEqual([step("running", MESSAGES.onStart!)]);
    await t.admit("demo:usage-limit:1");
    await t.restart();
    expect(t.state().status).toBe("completed");
    expect(t.notifyCalls).toEqual([
      step("running", MESSAGES.onStart!),
      step("done", MESSAGES.onSuccess!),
      { message: REPORT, meta: { footer: true } },
    ]);
    // A replay of the finished run re-posts nothing and re-runs no turn.
    const calls = t.calls.length;
    await t.restart();
    expect(t.notifyCalls).toHaveLength(3);
    expect(t.calls).toHaveLength(calls);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(readFileSync(new URL("../../../../workflow-graphs/demo@1.json", import.meta.url), "utf8")) as GraphDocument;
    const scenarios: Array<[NonNullable<WorkflowTestOptions["agents"]>, HostInfo | undefined]> = [
      [{ demo: REPORT }, undefined],
      [{ demo: REPORT }, docker(true)],
      [{ demo: { success: false, output: "", error: "x" } }, docker(true)],
      [{ demo: { success: false, output: "", stopReason: "usage_limit" as const }, "demo:resume:1": REPORT }, docker(true)],
    ];
    for (const [agents, host] of scenarios) {
      const t = workflowTest(definition, { vars, prompts, agents, ...(host ? { services: { host } } : {}) });
      await t.run();
      if (t.state().status === "parked") await t.admit("demo:usage-limit:1");
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });
});

describe("demo port: config and parity", () => {
  it("defaults every option and reads models.demo / variants.demo, falling back to the defaults", () => {
    expect(options.parse({})).toEqual({ model: "", variant: "", requiresSandbox: "docker" });
    expect(configLayer({ models: { default: "m/d", demo: "m/demo" }, variants: { demo: "high", default: "low" } })).toEqual({ model: "m/demo", variant: "high" });
    expect(configLayer({ models: { default: "m/d" }, variants: { default: "low" } })).toEqual({ model: "m/d", variant: "low" });
    expect(configOptionLayer("demo", { models: { default: "m/d" }, variants: {} })).toEqual({ model: "m/d", variant: "" });
  });

  it("matches workflows/demo.yaml: the checklist, the demo phase, its messages, policy and routing", () => {
    const yaml = getWorkflow("demo");
    expect(yaml.phases.map((p) => [p.name, p.type ?? "agent"])).toEqual([
      ["phase_0", "context"],
      ["demo", "agent"],
    ]);
    // The checklist the YAML reporter would seed (context phases dropped).
    expect(yaml.status_checklist).toBe(true);
    expect(definition.checklist?.steps).toEqual(stepsFromPhases(yaml).map(({ key, label }) => ({ key, label })));
    const phase = yaml.phases[1]!;
    expect(phase.prompt).toBe("prompts/demo.md");
    expect(phase.skills).toEqual(["demo", "browser-qa", "building"]);
    expect(phase.model).toBe("{{models.demo}}");
    expect(phase.variant).toBe("{{variants.demo}}");
    expect(phase.requires_sandbox).toBe(options.parse({}).requiresSandbox);
    expect(phase.sandbox_image).toBe("qa");
    expect(phase.output_var).toBe("demoResult");
    expect(yaml.final_message).toBe("{{demoResult}}");
    expect(phase.messages).toEqual({
      on_start: MESSAGES.onStart,
      on_success: MESSAGES.onSuccess,
      on_failure: MESSAGES.onFailure,
      on_skipped_done: MESSAGES.onSkippedDone,
    });
    expect(definition.policy).toEqual({
      gitAccess: yaml.git_access,
      workspace: yaml.workspace ?? "per-run",
      prepopulateSynthBranch: yaml.prepopulate_synth_branch,
      prepopulatePrHeadRef: yaml.prepopulate_pr_head_ref,
    });
    expect(definition.classification).toEqual(yaml.classification);
    expect(definition.chat).toEqual(yaml.chat);
  });
});
