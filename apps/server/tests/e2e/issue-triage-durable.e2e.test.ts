/**
 * Scenario a, on the durable engine (#435 Phase 2): the same `issues.opened`
 * webhook and the same scripted triage session as `issue-triage.e2e.test.ts`,
 * with the `issue-triage` port registered and `durable.enabled` on, so
 * dispatch queues a durable run and admission starts it. The recorded history
 * must match the YAML scenario's: one `issue-triage:triage` execution.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition as issueTriage } from "#src/workflows/durable/workflows/issue-triage.js";
import { startHarness, type Harness } from "./harness.js";
import { issueOpened } from "./payloads.js";

const ISSUE = {
  number: 7,
  title: "Crash when the CSV export is empty",
  body: "Exporting a table with zero rows throws `TypeError: cannot read 'map' of undefined` instead of producing an empty file.",
};

describe("e2e: issue-triage on the durable engine", () => {
  let h: Harness;
  let triage: ScriptHandle;

  beforeAll(async () => {
    h = await startHarness({
      scenario: "issue-triage-durable",
      github: { issues: [ISSUE], existingLabels: ["bug", "enhancement"] },
      config: { durable: { enabled: true } },
      durableWorkflows: [issueTriage],
    });
    const repo = { owner: h.owner, repo: h.repo };
    triage = registerScript("triage", [
      {
        toolCalls: [{ name: "github_get_issue", args: { ...repo, issue_number: ISSUE.number } }],
        usage: { input: 1200, output: 40 },
      },
      {
        toolCalls: [
          { name: "github_add_labels", args: { ...repo, issue_number: ISSUE.number, labels: ["bug"] } },
          {
            name: "github_add_issue_comment",
            args: { ...repo, issue_number: ISSUE.number, body: "Triaged as a bug: the empty-export path dereferences an undefined row list." },
          },
        ],
        usage: { input: 1500, output: 120 },
        expect: (ctx) => {
          const text = JSON.stringify(ctx.toolResults);
          if (!text.includes(ISSUE.title)) throw new Error(`get_issue did not return the issue: ${text.slice(0, 300)}`);
        },
      },
      {
        text: `Labelled #${ISSUE.number} as bug and explained why.\n\nTRIAGE_COMPLETE: repo=${h.fullName} triaged=1 labelled=1 commented=1`,
        usage: { input: 1700, output: 60 },
      },
    ]);
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("routes the webhook to the durable issue-triage port and records the agent's GitHub writes", async () => {
    const res = await h.deliverWebhook("issues", issueOpened({ owner: h.owner, repo: h.repo }, ISSUE));
    expect(res.status).toBe(202);

    const run = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "issue-triage" && ["succeeded", "failed"].includes(r.status)),
      { label: "issue-triage to finish" },
    );
    expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
    expect(run.engine).toBe("durable");
    // The harness maps `models.triage` to `scripted/triage`, and `models.default`
    // to a script nobody registered: the turn reaching THIS script proves the
    // config layer froze `models.triage` into the run's options at dispatch.
    triage.assertConsumed();

    // The classifier ran against the helper fake (and only it).
    expect(h.helperLlmCalls.some((c) => c.model === "classifier")).toBe(true);

    expect(h.github.labelsOn(ISSUE.number)).toContain("bug");
    expect(h.github.commentsOn(ISSUE.number).some((b) => b.includes("Triaged as a bug"))).toBe(true);

    const history = await h.recordHistory();
    expect(history.runs.map((r) => r.workflow)).toEqual(["issue-triage"]);
    expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual(["issue-triage:triage"]);
  });
});
