/**
 * The `dependabot-pr-merge` port (#435 Phase 2): one `assess` turn on
 * `prompts/dependabot-pr-merge.md` with a read token, the
 * `ASSESSMENT_COMPLETE` sign-off as its parse, the YAML's failure note, and
 * the harness's `act` effect, which alone labels, comments and merges.
 * The PR gate it crosses at dispatch is covered end to end
 * (`tests/e2e/dependabot-pr-merge.e2e.test.ts`); here the run only reads the
 * snapshot's projection from its vars.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import {
  definition,
  FAILURE_NOTE,
  parseAssessment,
} from "#workflows/dependabot-pr-merge.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { DEPENDENCY_PR_ACTIONS_EFFECT } from "#src/workflows/durable/lib/dependency-merge.js";

/** The harness's act effect, answering that it enabled auto-merge. */
const ACT_OK = { effects: { [DEPENDENCY_PR_ACTIONS_EFFECT]: (async () => ({ ok: true, merge: "automerge", reason: "", applied: [] })) as never } };

/** What dispatch puts in the run input: the context plus the snapshot's projection. */
const vars = {
  owner: "acme",
  repo: "widget",
  prNumber: 7,
  issueNumber: 7,
  issueTitle: "Bump lodash from 4.17.20 to 4.17.21",
  taskId: "widget-7-dependabot-pr-merge",
  headSha: "abc1234",
  prLabels: ["dependencies"],
  checksState: "passing",
  settledCheckCount: 2,
  mayMerge: true,
  mayMergeReason: "checks-passing: 2 settled check(s), all green",
  dependencies: { autoMergeMaxImpact: "medium", requireSettledChecks: true, minSettledChecks: 1, auditComment: true },
  explicitRequest: false,
};
const prompts = {
  "prompts/dependabot-pr-merge.md": readFileSync(
    new URL("../../../../workflows/prompts/dependabot-pr-merge.md", import.meta.url),
    "utf8",
  ),
};
const SIGNED = "Enabled auto-merge.\nASSESSMENT_COMPLETE: pr=7 verdict=TRIVIAL impact=none action=automerge";

describe("dependabot-pr-merge port: run", () => {
  it("assesses with a read token on its two skills, rendering the dispatch snapshot", async () => {
    let access: unknown;
    const t = workflowTest(definition, {
      vars,
      services: ACT_OK,
      options: { model: "m/r", variant: "high" },
      agents: {
        assess: (call) => {
          access = call.opts.githubAccess;
          return SIGNED;
        },
      },
      prompts,
    });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: "Assessed: TRIVIAL (impact none), merge automerge" });
    expect(t.notifications).toEqual([]);
    expect(access).toEqual({ owner: "acme", repo: "widget", profile: "read" });
    const [call] = t.calls;
    expect(call.config).toMatchObject({ model: "m/r", variant: "high", skillPaths: ["/skills/code-review", "/skills/dependency-impact"] });
    expect(call.text).toContain("PR #7: Bump lodash from 4.17.20 to 4.17.21");
    expect(call.text).toContain("Checks: **passing** — 2 settled check(s)");
    expect(call.text).toContain("Gate open: **true** — checks-passing");
    expect(call.text).not.toContain("On this run the gate is CLOSED");
  });

  it("renders the closed-gate banner from the snapshot's mayMerge", async () => {
    const closed = { ...vars, checksState: "none", settledCheckCount: 0, mayMerge: false, mayMergeReason: "no-checks: the head commit has no checks or statuses at all" };
    const t = workflowTest(definition, { vars: closed, services: ACT_OK, agents: { assess: SIGNED }, prompts });
    await t.run();
    expect(t.calls[0].text).toContain("On this run the gate is CLOSED** — no-checks");
  });

  it("posts the failure note when the turn fails or never signs off", async () => {
    for (const [agent, summary] of [
      [{ success: false, output: "", error: "provider 500" }, "provider 500"],
      ["Looked at it.", 'phase produced no outcome — missing completion marker "ASSESSMENT_COMPLETE"'],
    ] as const) {
      const t = workflowTest(definition, { vars, agents: { assess: agent }, prompts });
      expect((await t.run()).outcome).toEqual({ success: false, summary });
      expect(t.notifications).toEqual([FAILURE_NOTE]);
    }
  });

  it("parks on a usage limit, resumes without a failure note, and replays without re-running", async () => {
    const t = workflowTest(definition, {
      vars,
      agents: { assess: { success: false, output: "", stopReason: "usage_limit" }, "assess:resume:1": SIGNED },
      services: ACT_OK,
      prompts,
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.notifications).toEqual([]);
    expect((await t.admit("assess:usage-limit:1")).outcome?.success).toBe(true);
    await t.restart();
    expect(t.calls).toHaveLength(2);
    expect(t.notifications).toEqual([]);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(
      readFileSync(new URL("../../../../workflow-graphs/dependabot-pr-merge@1.json", import.meta.url), "utf8"),
    ) as GraphDocument;
    const scenarios: NonNullable<WorkflowTestOptions["agents"]>[] = [
      { assess: SIGNED },
      { assess: "no marker" },
      { assess: { success: false, output: "", stopReason: "usage_limit" as const }, "assess:resume:1": SIGNED },
    ];
    for (const agents of scenarios) {
      const t = workflowTest(definition, { vars, agents, prompts, services: ACT_OK });
      await t.run();
      if (t.state().status === "parked") await t.admit("assess:usage-limit:1");
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });
});

describe("dependabot-pr-merge port: the harness acts", () => {
  it("hands the turn's verdict, branch request, labels and drafted comments to the act effect", async () => {
    const calls: unknown[] = [];
    const services = {
      effects: {
        [DEPENDENCY_PR_ACTIONS_EFFECT]: (async ({ args }: { args: unknown }) => (
          calls.push(args), { ok: true, merge: "withheld", reason: "verdict FUNCTIONAL", applied: [] }
        )) as never,
      },
    };
    const output = [
      "Major bump of a runtime dependency.",
      "```pr-comment",
      "Needs a human: runtime major.",
      "```",
      "```issue-actions",
      "add-label: requires-human",
      "add-label: something-else",
      "```",
      "ASSESSMENT_COMPLETE: pr=7 verdict=FUNCTIONAL impact=high action=rebase-and-human branch=recreate",
    ].join("\n");
    const t = workflowTest(definition, { vars, services, agents: { assess: output }, prompts });
    expect((await t.run()).outcome).toEqual({ success: true, summary: "Assessed: FUNCTIONAL (impact high), merge withheld" });
    expect(calls).toEqual([
      {
        verdict: "FUNCTIONAL",
        impact: "high",
        branch: "recreate",
        addLabels: ["requires-human", "something-else"],
        comment: "Needs a human: runtime major.",
        auditComment: "",
      },
    ]);
  });

  it("fails the run with the failure note when the harness could not act", async () => {
    const services = { effects: { [DEPENDENCY_PR_ACTIONS_EFFECT]: (async () => ({ ok: false, error: "403", applied: [] })) as never } };
    const t = workflowTest(definition, { vars, services, agents: { assess: SIGNED }, prompts });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "Could not act on the dependency PR: 403" });
    expect(t.notifications).toEqual([FAILURE_NOTE]);
  });
});

describe("dependabot-pr-merge port: parse", () => {
  it("reads the sign-off fields wherever the marker sits", () => {
    expect(parseAssessment("x\n  ASSESSMENT_COMPLETE: pr=12 verdict=FUNCTIONAL impact=high action=rebase-and-human\n")).toEqual({
      pr: 12,
      verdict: "FUNCTIONAL",
      impact: "high",
      action: "rebase-and-human",
    });
  });

  it("ignores values outside the vocabulary, and throws without the marker", () => {
    expect(parseAssessment("ASSESSMENT_COMPLETE: pr=x verdict=MAYBE impact=huge")).toEqual({});
    expect(() => parseAssessment("all done")).toThrow(/missing completion marker "ASSESSMENT_COMPLETE"/);
  });
});
