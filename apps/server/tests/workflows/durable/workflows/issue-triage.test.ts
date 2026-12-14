/**
 * The `issue-triage` port (#435 Phase 2) on the in-memory engine: every branch
 * of its `run`, its config layer, and its parity with the YAML it replaces.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";
import { getWorkflow } from "#src/workflows/loader.js";
import { configLayer, definition, parseTriageReport } from "#src/workflows/durable/workflows/issue-triage.js";
import { configOptionLayer } from "#src/workflows/durable/workflows/index.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";

const vars = { owner: "acme", repo: "widgets", issueNumber: 7, taskId: "widgets-7-issue-triage-abc" };
const DONE = "Labelled #7 as bug.\n\nTRIAGE_COMPLETE: repo=acme/widgets triaged=1 labelled=1 commented=1";

describe("issue-triage port: run", () => {
  it("runs one triage turn on the issue-triage skill, with an issues-write token, and succeeds on the sign-off", async () => {
    let access: unknown;
    const t = workflowTest(definition, {
      vars,
      options: { model: "anthropic/claude-haiku-5-5", variant: "minimal" },
      agents: {
        triage: (call) => {
          access = call.opts.githubAccess;
          return DONE;
        },
      },
    });
    const r = await t.run();
    expect(r.status).toBe("completed");
    expect(r.outcome).toEqual({ success: true, summary: "Triaged: 1 triaged, 1 labelled, 1 commented" });
    expect(t.executed()).toEqual(["triage"]);
    const [call] = t.calls;
    expect(call.config).toMatchObject({
      model: "anthropic/claude-haiku-5-5",
      variant: "minimal",
      skillPaths: ["/skills/issue-triage"],
    });
    expect(call.text).toContain("**issue-triage** skill");
    expect(call.text).toContain("issueNumber: 7");
    expect(access).toEqual({ owner: "acme", repo: "widgets", profile: "issues-write" });
  });

  it("leaves model and variant to the executor when the options are empty", async () => {
    const t = workflowTest(definition, { vars, agents: { triage: DONE } });
    await t.run();
    expect(t.calls[0].config.model).toBeUndefined();
    expect(t.calls[0].config.variant).toBeUndefined();
  });

  it("fails a turn that succeeds without the TRIAGE_COMPLETE marker (the YAML's requires_marker)", async () => {
    const t = workflowTest(definition, { vars, agents: { triage: "I could not reach the github tools." } });
    const r = await t.run();
    expect(r.status).toBe("completed");
    expect(r.outcome?.success).toBe(false);
    expect(r.outcome?.summary).toContain('missing completion marker "TRIAGE_COMPLETE"');
  });

  it("fails on a failed turn, with its error", async () => {
    const t = workflowTest(definition, {
      vars,
      agents: { triage: { success: false, output: "", error: "provider 500", stopReason: "error_agent" } },
    });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: "provider 500" });
  });

  it("parks on a usage limit and resumes the turn under triage:resume:1", async () => {
    const t = workflowTest(definition, {
      vars,
      agents: {
        triage: { success: false, output: "", stopReason: "usage_limit", usageLimitResetAt: "2099-01-01T00:00:00Z" },
        "triage:resume:1": DONE,
      },
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.parks.map((p) => p.key)).toEqual(["triage:usage-limit:1"]);
    const r = await t.admit("triage:usage-limit:1");
    expect(r.outcome?.success).toBe(true);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(
      readFileSync(new URL("../../../../workflow-graphs/issue-triage@1.json", import.meta.url), "utf8"),
    ) as GraphDocument;
    const scenarios: NonNullable<WorkflowTestOptions["agents"]>[] = [
      { triage: DONE },
      {
        triage: { success: false, output: "", stopReason: "usage_limit" as const },
        "triage:resume:1": DONE,
      },
    ];
    for (const agents of scenarios) {
      const t = workflowTest(definition, { vars, agents });
      await t.run();
      if (t.state().status === "parked") await t.admit("triage:usage-limit:1");
      const recorded = t.executed().map(graphStepName);
      expect(matchSteps(graph.workflows[0]!, recorded).unmatched).toEqual([]);
    }
  });

  it("replays a finished run without re-running the turn", async () => {
    const t = workflowTest(definition, { vars, agents: { triage: DONE } });
    await t.run();
    const r = await t.restart();
    expect(r.outcome?.success).toBe(true);
    expect(t.calls).toHaveLength(1);
  });
});

describe("issue-triage port: parseTriageReport", () => {
  it("reads the counts off the marker line, wherever it sits", () => {
    expect(parseTriageReport("done. TRIAGE_COMPLETE: repo=a/b triaged=2 labelled=1 commented=0")).toEqual({
      repo: "a/b",
      triaged: 2,
      labelled: 1,
      commented: 0,
    });
  });

  it("accepts a bare marker, and ignores counts that are not counts", () => {
    expect(parseTriageReport("TRIAGE_COMPLETE")).toEqual({});
    expect(parseTriageReport("TRIAGE_COMPLETE: triaged=lots labelled=-1")).toEqual({});
  });

  it("throws when there is no marker", () => {
    expect(() => parseTriageReport("nothing to see")).toThrow(/missing completion marker/);
  });
});

describe("issue-triage port: options from config", () => {
  it("reads models.triage and variants.triage, falling back to the defaults as {{models.triage}} does", () => {
    expect(
      configLayer({ models: { default: "m/default", triage: "m/triage" }, variants: { triage: "minimal" } }),
    ).toEqual({ model: "m/triage", variant: "minimal" });
    expect(configLayer({ models: { default: "m/default" }, variants: {} })).toEqual({ model: "m/default", variant: "" });
  });

  it("is the layer dispatch picks for issue-triage, and none for an unported workflow", () => {
    const cfg = { models: { default: "m/default" }, variants: {} };
    expect(configOptionLayer("issue-triage", cfg)).toEqual({ model: "m/default", variant: "" });
    expect(configOptionLayer("durable-demo", cfg)).toBeUndefined();
  });
});

describe("issue-triage port: parity with workflows/issue-triage.yaml", () => {
  const yaml = getWorkflow("issue-triage");

  it("has the YAML's one phase, skill, token profile and completion marker", () => {
    expect(yaml.phases.map((p) => p.name)).toEqual(["triage"]);
    expect(yaml.phases[0].skills ?? [yaml.phases[0].skill]).toEqual(["issue-triage"]);
    expect(yaml.phases[0].model).toBe("{{models.triage}}");
    expect(yaml.phases[0].on_output?.requires_marker).toBe("TRIAGE_COMPLETE");
    expect(definition.policy.gitAccess).toBe(yaml.git_access);
  });

  it("carries the YAML's routing metadata", () => {
    expect(definition.classification).toEqual(yaml.classification);
    expect(definition.chat).toEqual(yaml.chat);
  });
});
