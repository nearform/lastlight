/**
 * The single-turn ports with no marker and no messages (#435 Phase 2):
 * `repo-health`, `security-review`, `security-feedback`. Each is one agent turn
 * whose success is the run's; these pin the turn's skill, token, model and
 * variant chain, the usage-limit park, replay, the committed graph, and parity
 * with the YAML each replaces.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";
import { getWorkflow } from "#src/workflows/loader.js";
import * as repoHealth from "#src/workflows/durable/workflows/repo-health.js";
import * as securityReview from "#src/workflows/durable/workflows/security-review.js";
import * as securityFeedback from "#src/workflows/durable/workflows/security-feedback.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { expectYamlParity } from "../support/yaml-parity.js";

const vars = { owner: "acme", repo: "widget", taskId: "widget-run-x" };

const PORTS = [
  { name: "repo-health", port: repoHealth, phase: "report", access: "read" },
  { name: "security-review", port: securityReview, phase: "scan", access: "issues-write" },
  { name: "security-feedback", port: securityFeedback, phase: "feedback", access: "repo-write" },
] as const;

describe.each(PORTS)("$name port", ({ name, port, phase, access }) => {
  const { definition, configLayer } = port;

  it("runs one turn on its skill with its token and succeeds with it", async () => {
    let seen: unknown;
    const t = workflowTest(definition, {
      vars,
      options: { model: "m/x", variant: "high" },
      agents: {
        [phase]: (call) => {
          seen = call.opts.githubAccess;
          return "done";
        },
      },
    });
    const r = await t.run();
    expect(r.outcome?.success).toBe(true);
    expect(t.executed()).toEqual([phase]);
    expect(t.notifications).toEqual([]);
    expect(t.calls[0].config).toMatchObject({ model: "m/x", variant: "high", skillPaths: [`/skills/${name}`] });
    expect(t.calls[0].text).toContain(`**${name}** skill`);
    expect(seen).toEqual({ owner: "acme", repo: "widget", profile: access });
  });

  it("leaves model and variant to the executor when the options are empty", async () => {
    const t = workflowTest(definition, { vars, agents: { [phase]: "done" } });
    await t.run();
    expect(t.calls[0].config.model).toBeUndefined();
    expect(t.calls[0].config.variant).toBeUndefined();
  });

  it("fails on a failed turn, with its error", async () => {
    const t = workflowTest(definition, { vars, agents: { [phase]: { success: false, output: "", error: "provider 500" } } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "provider 500" });
  });

  it("parks on a usage limit, resumes, and replays without re-running the turn", async () => {
    const t = workflowTest(definition, {
      vars,
      agents: {
        [phase]: { success: false, output: "", stopReason: "usage_limit", usageLimitResetAt: "2099-01-01T00:00:00Z" },
        [`${phase}:resume:1`]: "done",
      },
    });
    expect((await t.run()).status).toBe("parked");
    expect((await t.admit(`${phase}:usage-limit:1`)).outcome?.success).toBe(true);
    await t.restart();
    expect(t.calls).toHaveLength(2);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(
      readFileSync(new URL(`../../../../workflow-graphs/${name}@1.json`, import.meta.url), "utf8"),
    ) as GraphDocument;
    const scenarios: NonNullable<WorkflowTestOptions["agents"]>[] = [
      { [phase]: "done" },
      { [phase]: { success: false, output: "", stopReason: "usage_limit" as const }, [`${phase}:resume:1`]: "done" },
    ];
    for (const agents of scenarios) {
      const t = workflowTest(definition, { vars, agents });
      await t.run();
      if (t.state().status === "parked") await t.admit(`${phase}:usage-limit:1`);
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });

  it(`matches workflows/${name}.yaml: one phase on its skill, no marker; routing, policy, no messages, the model chain`, () => {
    const yaml = getWorkflow(name);
    expect(yaml.phases.map((p) => p.name)).toEqual([phase]);
    expect(yaml.phases[0].skills ?? [yaml.phases[0].skill]).toEqual([name]);
    expect(yaml.phases[0].messages).toBeUndefined();
    expect(yaml.phases[0].on_output).toBeUndefined();
    expectYamlParity(name, { definition, configLayer, models: [{ phase, model: "model", variant: "variant" }] });
  });
});
