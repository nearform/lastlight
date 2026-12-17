/**
 * `demo` against an issue, on the durable engine (#435 Phase 2), dispatched from
 * `/api/run`. The e2e backend is `none`, so the `requires_sandbox: docker`
 * phase is skipped on both: no turn, a succeeded run, and the one status
 * checklist comment on the issue, edited in place to show the skip note.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { definition as demo, MESSAGES } from "#workflows/demo.js";
import { startHarness, type Harness } from "./harness.js";
import { twins } from "./twins.js";

const ISSUE = { number: 14, title: "Add dark-mode toggle", body: "Record a short demo of the toggle." };

for (const twin of twins("demo", demo)) {
  describe(`e2e: demo (${twin.engine})`, () => {
    let h: Harness;

    beforeAll(async () => {
      h = await startHarness({ ...twin.options, github: { issues: [ISSUE] } });
    });

    afterAll(async () => {
      await h?.stop();
    });

    it("skips the demo on a non-docker host: one checklist comment, edited in place, and a succeeded run", async () => {
      await h.admin.run("demo", { repo: h.fullName, issueNumber: ISSUE.number });
      const run = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "demo" && ["succeeded", "failed"].includes(r.status)),
        { label: "demo to finish" },
      );
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);

      const comments = h.github.commentsOn(ISSUE.number);
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain("demo for #14");
      // The skip line names the reason (#509).
      expect(comments[0]).toContain(MESSAGES.onSkippedDone!.replace("{{skipReason}}", "needs the docker sandbox; this host runs none"));
      const posts = h.github.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/issues/${ISSUE.number}/comments`));
      const edits = h.github.calls.filter((c) => c.method === "PATCH" && /\/issues\/comments\/\d+$/.test(c.path));
      expect(posts).toHaveLength(1);
      expect(edits.length).toBeGreaterThan(0);

      const history = await h.recordHistory();
      expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual([]);
    });
  });
}
