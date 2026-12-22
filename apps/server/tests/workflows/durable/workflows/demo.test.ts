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
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import { definition, MESSAGES, options } from "#workflows/demo.js";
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
    const cases: [object, string][] = [
      [{}, "needs the docker sandbox; this host runs none"],
      [{ services: { host: docker(false) } }, "the browser-QA image (lastlight-sandbox-qa) is not built on this host"],
      [{ services: { host: { sandbox: "gondolin", qaImageAvailable: () => true } as HostInfo } }, "needs the docker sandbox; this host runs gondolin"],
    ];
    for (const [services, reason] of cases) {
      const t = workflowTest(definition, { vars, prompts, agents: { demo: REPORT }, ...services });
      const r = await t.run();
      expect(r.outcome).toEqual({ success: true, summary: "Demo skipped: needs the docker browser-QA image" });
      expect(t.calls).toEqual([]);
      // No footer: the YAML's `{{demoResult}}` renders empty on a skip. The
      // skip note says why (#509).
      expect(t.notifyCalls).toEqual([step("skipped", MESSAGES.onSkippedDone!.replace("{{skipReason}}", reason))]);
    }
  });
});

describe("demo port: run", () => {
  it("runs the PR's code with a read-only token: only the harness posts", async () => {
    let access: unknown;
    const t = workflowTest(definition, {
      vars,
      prompts,
      agents: { demo: (call) => ((access = call.opts.githubAccess), REPORT) },
      services: QA_HOST,
    });
    await t.run();
    expect(access).toMatchObject({ profile: "read" });
    expect(definition.policy.gitAccess).toBe("read");
  });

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
  it("defaults every option", () => {
    expect(options.parse({})).toEqual({ model: "", variant: "", requiresSandbox: "docker" });
  });

});
