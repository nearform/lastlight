/**
 * A run's issue vars do not depend on how it was triggered. `/api/run` (the
 * CLI and the dashboard) passes only the repo and the issue number, unlike a
 * webhook, which carries the issue's title, body and labels. The dispatch
 * choke point reads the missing ones from GitHub (`hydrateIssueFacts`), so
 * `issue-triage`'s prompt carries the same `contextSnapshot` (the body inside
 * the untrusted-content markers) and `issueLabels` either way.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { UNTRUSTED_OPEN } from "#src/engine/screen/screen.js";
import { startHarness, type Harness } from "./harness.js";

const ISSUE = {
  number: 9,
  title: "Login redirect loops on expired session",
  body: "After the session cookie expires, /login redirects back to /account forever.",
  labels: ["needs-triage"],
};

describe("e2e: issue vars on a CLI dispatch", () => {
  let h: Harness;
  let triage: ScriptHandle;
  let prompt = "";

  beforeAll(async () => {
    h = await startHarness({
      scenario: "issue-vars-cli",
      github: { issues: [ISSUE], existingLabels: ["needs-triage", "bug"] },
    });
    triage = registerScript("triage", [
      {
        // Nothing to say on the issue: the final message is only the sign-off.
        text: `TRIAGE_COMPLETE: repo=${h.fullName} triaged=1 labelled=0 commented=0`,
        usage: { input: 900, output: 30 },
        expect: (ctx) => {
          prompt = ctx.prompt;
        },
      },
    ]);
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("fills the issue's title, body and labels from GitHub when the context carries only the number", async () => {
    await h.admin.run("issue-triage", { repo: h.fullName, issueNumber: ISSUE.number });
    const run = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "issue-triage" && ["succeeded", "failed"].includes(r.status)),
      { label: "issue-triage to finish" },
    );
    expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
    triage.assertConsumed();

    // `contextSnapshot`: the title (and the branch slugged from it), and the
    // body inside the untrusted markers. The scripted turn calls no tool, so
    // all of it came from the dispatch's read.
    expect(prompt).toContain(`Branch: lastlight/${ISSUE.number}-login-redirect-loops-on-expired-session`);
    expect(prompt).toContain(`Issue title:\n${UNTRUSTED_OPEN} source="github-issue-title">>>\n${ISSUE.title}`);
    expect(prompt).toContain(`${UNTRUSTED_OPEN} source="github-issue-body">>>\n${ISSUE.body}`);
    // `issueLabels`.
    expect(prompt).toContain("needs-triage");

    await h.recordHistory();
  });
});
