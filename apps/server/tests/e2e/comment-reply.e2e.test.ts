/**
 * Mentions on an issue and on a PR (#435 Phase 2, #501 1c-0a), on both engines:
 * an `@last-light` comment the classifier calls CHAT runs `issue-comment` (on a
 * PR, `pr-comment`), the agent's final message is the reply, and the harness
 * posts it as exactly one comment. The durable run must record the same
 * history as the YAML one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript } from "agentic-pi/testing";
import { definition as issueComment } from "#src/workflows/durable/workflows/issue-comment.js";
import { definition as prComment } from "#src/workflows/durable/workflows/pr-comment.js";
import { defaultHelperReply, startHarness, type Harness } from "./harness.js";
import { issueComment as commentPayload } from "./payloads.js";
import { expectTwinHistories, twins } from "./twins.js";

const ISSUE = { number: 7, title: "CSV export is empty", body: "Exporting gives an empty file." };
const PULL = { number: 12, title: "Add an index on sessions", body: "Speeds up login." };
const ISSUE_REPLY = "The export reads `rows` before the query resolves — `src/export.ts:31` awaits nothing.";
const PR_REPLY = "Yes: the migration adds `sessions_user_id_idx`, and `src/auth.ts:42` now hits it.";

/** The classifier calls a question-shaped mention CHAT, which routes to the comment workflows. */
const chatClassifier = (req: { system: string }) =>
  /INJECTION:/.test(req.system) ? defaultHelperReply(req) : "INTENT: CHAT\nREPO: NONE\nISSUE: NONE\nREASON: NONE";

const CASES = [
  {
    workflow: "issue-comment",
    definition: issueComment,
    subject: ISSUE,
    onPull: false,
    reply: ISSUE_REPLY,
    comment: "@last-light why is the export empty?",
  },
  {
    workflow: "pr-comment",
    definition: prComment,
    subject: PULL,
    onPull: true,
    reply: PR_REPLY,
    comment: "@last-light does this PR use the new index?",
  },
] as const;

for (const c of CASES) {
  for (const twin of twins(c.workflow, c.definition)) {
    describe(`e2e: ${c.workflow} (${twin.engine})`, () => {
      let h: Harness;

      beforeAll(async () => {
        h = await startHarness({
          ...twin.options,
          github: c.onPull
            ? {
                pulls: [
                  {
                    number: PULL.number,
                    title: PULL.title,
                    body: PULL.body,
                    base_ref: "main",
                    head_ref: "add-index",
                    base_commit: "0".repeat(40),
                    head_commit: "1".repeat(40),
                  },
                ],
              }
            : { issues: [ISSUE] },
          models: { comment: "comment" },
          helperLlm: chatClassifier,
        });
        registerScript("comment", [{ text: c.reply, usage: { input: 900, output: 60 } }]);
      });

      afterAll(async () => {
        clearScripts();
        await h?.stop();
      });

      it("posts the agent's final message as exactly one comment", async () => {
        const res = await h.deliverWebhook(
          "issue_comment",
          commentPayload({ owner: h.owner, repo: h.repo }, c.subject, { body: c.comment, onPull: c.onPull }),
        );
        expect(res.status).toBe(202);
        const run = await h.waitForRun(
          (runs) => runs.find((r) => r.workflowName === c.workflow && ["succeeded", "failed"].includes(r.status)),
          { label: `${c.workflow} to finish` },
        );
        expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
        expect(run.engine ?? "yaml").toBe(twin.engine);
        expect(h.github.commentsOn(c.subject.number).filter((b) => b === c.reply)).toHaveLength(1);

        const history = await h.recordHistory();
        expect(history.runs.map((r) => r.workflow)).toEqual([c.workflow]);
        expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual([`${c.workflow}:respond`]);
      });
    });
  }

  describe(`e2e: ${c.workflow} twins`, () => {
    it("record the same history on both engines", () => expectTwinHistories(c.workflow));
  });
}
