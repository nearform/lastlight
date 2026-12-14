/**
 * `demo` against an issue, on both engines (#435 Phase 2), dispatched from
 * `/api/run`. The e2e backend is `none`, so the `requires_sandbox: docker`
 * phase is skipped on both: no turn, a succeeded run, and the one status
 * checklist comment on the issue, edited in place to show the skip note.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { definition as demo, MESSAGES } from "#src/workflows/durable/workflows/demo.js";
import { startHarness, type Harness } from "./harness.js";
import { expectTwinHistories, twins } from "./twins.js";

const ISSUE = { number: 14, title: "Add dark-mode toggle", body: "Record a short demo of the toggle." };
/** Each engine's final checklist comment, compared once both have run. */
const checklistComment: Partial<Record<string, string>> = {};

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
      expect(comments[0]).toContain(MESSAGES.onSkippedDone!);
      // The dashboard link names the run; everything else must match.
      checklistComment[twin.engine] = comments[0]!.replace(/run=[0-9a-f-]+/, "run=<id>");
      const posts = h.github.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/issues/${ISSUE.number}/comments`));
      const edits = h.github.calls.filter((c) => c.method === "PATCH" && /\/issues\/comments\/\d+$/.test(c.path));
      expect(posts).toHaveLength(1);
      expect(edits.length).toBeGreaterThan(0);

      const history = await h.recordHistory();
      expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual([]);
    });
  });
}

describe("e2e: demo twins", () => {
  // `phase_0` is the YAML's `type: context` marker: a ledger row with no step.
  it("record the same history on both engines", () => expectTwinHistories("demo", ["phase_0"]));

  it("leave the same checklist comment on both engines", () => {
    expect(checklistComment.durable).toBeDefined();
    expect(checklistComment.durable).toBe(checklistComment.yaml);
  });
});
