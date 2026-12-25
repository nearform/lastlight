/**
 * The security pair, on the durable engine (#435 Phase 2):
 * - `security-review`, triggered through `/api/run` with only a repo (no issue
 *   or PR): one scan turn with an issues-write token, which files the summary
 *   issue itself.
 * - `security-feedback`: a maintainer's comment on a `security-scan` summary
 *   issue, which the router diverts there whatever the classifier says; one
 *   turn with a repo-write token.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition as securityReview } from "#workflows/security-review.js";
import { definition as securityFeedback } from "#workflows/security-feedback.js";
import { BOT_NAME, startHarness, type Harness } from "./harness.js";
import { issueComment } from "./payloads.js";
import { twins } from "./twins.js";

const SUMMARY = {
  number: 21,
  title: "Security scan — 2 findings",
  body: "<!-- lastlight:security-scan v1 -->\n- [ ] H1 High: hard-coded token in `src/config.ts:3`",
  labels: ["security", "security-scan"],
  // Only an issue the bot opened is a scan summary.
  author: `${BOT_NAME}[bot]`,
};

const finished = (workflow: string) => (runs: Array<{ workflowName: string; status: string }>) =>
  runs.find((r) => r.workflowName === workflow && ["succeeded", "failed"].includes(r.status));

for (const twin of twins("security-review", securityReview)) {
  describe(`e2e: security-review (${twin.engine})`, () => {
    let h: Harness;
    let script: ScriptHandle;

    beforeAll(async () => {
      h = await startHarness({ ...twin.options, models: { security: "security" } });
      script = registerScript("security", [
        {
          toolCalls: [
            {
              name: "github_create_issue",
              args: { owner: h.owner, repo: h.repo, title: "Security scan — 0 findings", body: "No findings.", labels: ["security-scan"] },
            },
          ],
          usage: { input: 3000, output: 90 },
        },
        { text: "Filed the scan summary.", usage: { input: 3100, output: 20 } },
      ]);
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("runs one scan turn from /api/run and files the summary issue", async () => {
      await h.admin.run("security-review", { repo: h.fullName });
      const run = await h.waitForRun(finished("security-review") as never, { label: "security-review to finish" });
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      script.assertConsumed();
      const history = await h.recordHistory();
      expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual(["security-review:scan"]);
    });
  });
}

for (const twin of twins("security-feedback", securityFeedback)) {
  describe(`e2e: security-feedback (${twin.engine})`, () => {
    let h: Harness;
    let script: ScriptHandle;

    beforeAll(async () => {
      h = await startHarness({ ...twin.options, github: { issues: [SUMMARY] }, models: { security: "security" } });
      script = registerScript("security", [
        {
          toolCalls: [
            {
              name: "github_add_issue_comment",
              args: { owner: h.owner, repo: h.repo, issue_number: SUMMARY.number, body: "Noted — I'll leave H1 open until the token is rotated." },
            },
          ],
          usage: { input: 2500, output: 70 },
        },
        { text: "Replied on the summary issue.", usage: { input: 2600, output: 20 } },
      ]);
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("diverts a comment on a security-scan summary issue to security-feedback", async () => {
      const res = await h.deliverWebhook(
        "issue_comment",
        issueComment({ owner: h.owner, repo: h.repo }, SUMMARY, { body: "@last-light H1 is a test fixture, not a real token" }),
      );
      expect(res.status).toBe(202);
      const run = await h.waitForRun(finished("security-feedback") as never, { label: "security-feedback to finish" });
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      script.assertConsumed();
      expect(h.github.commentsOn(SUMMARY.number).some((b) => b.includes("leave H1 open"))).toBe(true);
      const history = await h.recordHistory();
      expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual(["security-feedback:feedback"]);
    });
  });
}

for (const twin of twins("security-feedback-failed", securityFeedback)) {
  describe(`e2e: security-feedback fails (${twin.engine}: the engine's failure note, #646)`, () => {
    let h: Harness;

    beforeAll(async () => {
      h = await startHarness({ ...twin.options, github: { issues: [SUMMARY] }, models: { security: "security" } });
      // The scan turn fails outright, as on a provider error; security-feedback has no checklist and posts no note of its own.
      registerScript("security", [{ text: "", stopReason: "error", errorMessage: "provider overloaded", usage: { input: 2500, output: 0 } }]);
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("the summary issue gets one short note that the run couldn't finish, pointing at the run", async () => {
      await h.deliverWebhook(
        "issue_comment",
        issueComment({ owner: h.owner, repo: h.repo }, SUMMARY, { body: "@last-light H1 is a test fixture, not a real token" }),
      );
      const run = await h.waitForRun(finished("security-feedback") as never, { label: "security-feedback to finish" });
      expect(run.status).toBe("failed");
      await h.waitForRun(
        (runs) => (h.github.commentsOn(SUMMARY.number).some((b) => b.includes("couldn't finish")) ? runs[0] : undefined),
        { label: "the failure note" },
      );
      const notes = h.github.commentsOn(SUMMARY.number).filter((b) => b.includes("couldn't finish"));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("`security-feedback` couldn't finish.");
      expect(notes[0]).toContain(`run=${run.id}`);
      await h.recordHistory();
    });
  });
}
