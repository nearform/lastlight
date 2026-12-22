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
import { workflowTest as baseWorkflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import * as repoHealth from "#workflows/repo-health.js";
import * as securityReview from "#workflows/security-review.js";
import * as securityFeedback from "#workflows/security-feedback.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { SECURITY_SCAN_ANCHOR_EFFECT } from "#src/workflows/durable/lib/security-scan-anchor.js";

const vars = { owner: "acme", repo: "widget", taskId: "widget-run-x" };

const SHA = "c".repeat(40);
/** The harness's anchor read, answering `result`. */
const anchorServices = (result: unknown = { ok: true }) => ({ effects: { [SECURITY_SCAN_ANCHOR_EFFECT]: (async () => result) as never } });

const PORTS = [
  { name: "repo-health", port: repoHealth, phase: "report", access: "read", before: [] as string[], services: undefined },
  { name: "security-review", port: securityReview, phase: "scan", access: "issues-write", before: ["anchor"], services: anchorServices() },
  { name: "security-feedback", port: securityFeedback, phase: "feedback", access: "repo-write", before: [] as string[], services: undefined },
] as const;

describe.each(PORTS)("$name port", ({ name, port, phase, access, before, services: svc }) => {
  const { definition } = port;
  const workflowTest = (def: typeof definition, opts: WorkflowTestOptions) => baseWorkflowTest(def, svc ? { ...opts, services: svc as never } : opts);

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
    expect(t.executed()).toEqual([...before, phase]);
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

});

describe("security-review port: the prior-scan anchor", () => {
  it("hands the turn the anchor the harness read, and nothing when the read failed", async () => {
    const t = baseWorkflowTest(securityReview.definition, {
      vars,
      agents: { scan: "done" },
      services: anchorServices({ ok: true, priorScanSha: SHA, priorScanTs: "2026-12-12T00:00:00Z", priorScanIssueNumber: 8 }) as never,
    });
    await t.run();
    expect(t.calls[0].text).toContain(`priorScanSha: ${SHA}`);
    expect(t.calls[0].text).toContain("priorScanTs: 2026-12-12T00:00:00Z");
    expect(t.calls[0].text).toContain("priorScanIssueNumber: 8");

    const failed = baseWorkflowTest(securityReview.definition, { vars, agents: { scan: "done" }, services: anchorServices({ ok: false, error: "boom" }) as never });
    expect((await failed.run()).outcome?.success).toBe(true);
    expect(failed.calls[0].text).not.toContain("priorScan");
  });
});

describe.each([
  { name: "security-review", port: securityReview, phase: "scan", services: anchorServices() },
  { name: "security-feedback", port: securityFeedback, phase: "feedback", services: undefined },
] as const)("$name port: the bot's handle", ({ port, phase, services: svc }) => {
  it("gives the agent this deployment's handle, which its skill writes into commands", async () => {
    const t = baseWorkflowTest(port.definition, {
      vars: { ...vars, botMention: "@nearform-lastlight" },
      agents: { [phase]: "done" },
      ...(svc ? { services: svc as never } : {}),
    });
    await t.run();
    expect(t.calls[0].text).toContain("botMention: @nearform-lastlight");
  });
});
