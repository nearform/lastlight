/**
 * The `issue-triage` port (#435 Phase 2) on the in-memory engine: every branch
 * of its `run`, its config layer, and its parity with the YAML it replaces.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import { definition, parseTriageReport, FAILURE_NOTE, JIRA_FAILURE_NOTE } from "#workflows/issue-triage.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { ISSUE_ACTIONS_EFFECT } from "#src/workflows/durable/lib/issue-actions.js";
import { JIRA_TICKET_ACTIONS_EFFECT } from "#src/workflows/durable/lib/jira.js";

const vars = { owner: "acme", repo: "widgets", issueNumber: 7, taskId: "widgets-7-issue-triage-abc" };
/** The harness's issue-actions effect, answering success. */
const OK = { effects: { [ISSUE_ACTIONS_EFFECT]: (async () => ({ ok: true, applied: [] })) as never } };
const DONE = "Labelled #7 as bug.\n\nTRIAGE_COMPLETE: repo=acme/widgets triaged=1 labelled=1 commented=1";

describe("issue-triage port: run", () => {
  it("runs one triage turn on the issue-triage skill, with a read-only token, and succeeds on the sign-off", async () => {
    let access: unknown;
    const t = workflowTest(definition, { services: OK,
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
    expect(t.executed()).toEqual(["triage", "apply"]);
    const [call] = t.calls;
    expect(call.config).toMatchObject({
      model: "anthropic/claude-haiku-5-5",
      variant: "minimal",
      skillPaths: ["/skills/issue-triage"],
    });
    expect(call.text).toContain("**issue-triage** skill");
    expect(call.text).toContain("issueNumber: 7");
    expect(access).toEqual({ owner: "acme", repo: "widgets", profile: "read" });
  });

  it("the harness, not the agent, applies the turn's labels, state and comment to the run's issue", async () => {
    const calls: unknown[] = [];
    const services = { effects: { [ISSUE_ACTIONS_EFFECT]: (async ({ args }: { args: unknown }) => (calls.push(args), { ok: true, applied: [] })) as never } };
    const output = [
      "## Triage Notes",
      "",
      "We still need a repro.",
      "",
      "```issue-actions",
      "add-label: bug",
      "add-label: needs-info",
      "remove-label: needs-triage",
      "```",
      "TRIAGE_COMPLETE: repo=acme/widgets triaged=1 labelled=2 commented=1",
    ].join("\n");
    const t = workflowTest(definition, { vars, services, agents: { triage: output } });
    expect((await t.run()).outcome?.success).toBe(true);
    expect(calls).toEqual([
      { addLabels: ["bug", "needs-info"], removeLabels: ["needs-triage"], comment: "## Triage Notes\n\nWe still need a repro." },
    ]);
  });

  describe("on a Jira ticket (#501 phase 4)", () => {
    const jiraVars = { owner: "acme", repo: "widgets", triggerId: "jira:acme.atlassian.net:KAN-7", jira: { key: "KAN-7", url: "https://acme.atlassian.net/browse/KAN-7" }, taskId: "widgets-kan-7-issue-triage-abc" };
    const verdict = [
      "Needs repro steps before anyone can take it.",
      "",
      "```issue-actions",
      "add-label: needs-info",
      "remove-label: needs-triage",
      "```",
      "TRIAGE_COMPLETE: repo=acme/widgets triaged=1 labelled=1 commented=1",
    ].join("\n");

    it("reads the ticket from its context, read-only on GitHub, and the Jira effect applies the verdict", async () => {
      const jiraCalls: unknown[] = [];
      const githubCalls: unknown[] = [];
      const services = {
        effects: {
          [JIRA_TICKET_ACTIONS_EFFECT]: (async ({ args }: { args: unknown }) => (jiraCalls.push(args), { ok: true, applied: [] })) as never,
          [ISSUE_ACTIONS_EFFECT]: (async ({ args }: { args: unknown }) => (githubCalls.push(args), { ok: true, applied: [] })) as never,
        },
      };
      let access: unknown;
      const t = workflowTest(definition, { vars: jiraVars, services, agents: { triage: (call) => ((access = call.opts.githubAccess), verdict) } });
      expect((await t.run()).outcome?.success).toBe(true);
      expect(t.executed()).toEqual(["triage", "apply"]);
      expect(t.calls[0].text).toContain("KAN-7");
      expect(t.calls[0].text).not.toContain("issueNumber:");
      expect(access).toEqual({ owner: "acme", repo: "widgets", profile: "read" });
      expect(jiraCalls).toEqual([{ addLabels: ["needs-info"], removeLabels: ["needs-triage"], comment: "Needs repro steps before anyone can take it." }]);
      expect(githubCalls).toEqual([]);
    });

    it("fails the run when the ticket couldn't be updated", async () => {
      const services = { effects: { [JIRA_TICKET_ACTIONS_EFFECT]: (async () => ({ ok: false, error: "Jira 400", applied: [] })) as never } };
      const t = workflowTest(definition, { vars: jiraVars, services, agents: { triage: verdict } });
      expect((await t.run()).outcome).toEqual({ success: false, summary: "Could not apply the triage to the ticket: Jira 400" });
      // Asked for on the ticket, so the note says how to ask again.
      expect(t.notifications).toEqual([JIRA_FAILURE_NOTE]);
    });
  });

  it("fails the run when the harness could not apply the triage", async () => {
    const services = { effects: { [ISSUE_ACTIONS_EFFECT]: (async () => ({ ok: false, error: "403", applied: [] })) as never } };
    const t = workflowTest(definition, { vars, services, agents: { triage: DONE } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "Could not apply the triage to the issue: 403" });
    expect(t.notifications).toEqual([FAILURE_NOTE]);
  });

  it("leaves model and variant to the executor when the options are empty", async () => {
    const t = workflowTest(definition, { services: OK, vars, agents: { triage: DONE } });
    await t.run();
    expect(t.calls[0].config.model).toBeUndefined();
    expect(t.calls[0].config.variant).toBeUndefined();
  });

  it("fails a turn that succeeds without the TRIAGE_COMPLETE marker (the YAML's requires_marker)", async () => {
    const t = workflowTest(definition, { services: OK, vars, agents: { triage: "I could not reach the github tools." } });
    const r = await t.run();
    expect(r.status).toBe("completed");
    expect(r.outcome?.success).toBe(false);
    expect(r.outcome?.summary).toContain('missing completion marker "TRIAGE_COMPLETE"');
    // Not silent on the issue (the KAN-11 case: a turn that never signed off).
    expect(t.notifications).toEqual([FAILURE_NOTE]);
  });

  it("fails on a failed turn, with its error", async () => {
    const t = workflowTest(definition, { services: OK,
      vars,
      agents: { triage: { success: false, output: "", error: "provider 500", stopReason: "error_agent" } },
    });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: "provider 500" });
  });

  it("parks on a usage limit and resumes the turn under triage:resume:1", async () => {
    const t = workflowTest(definition, { services: OK,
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
      const t = workflowTest(definition, { services: OK, vars, agents });
      await t.run();
      if (t.state().status === "parked") await t.admit("triage:usage-limit:1");
      const recorded = t.executed().map(graphStepName);
      expect(matchSteps(graph.workflows[0]!, recorded).unmatched).toEqual([]);
    }
  });

  it("replays a finished run without re-running the turn", async () => {
    const t = workflowTest(definition, { services: OK, vars, agents: { triage: DONE } });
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
