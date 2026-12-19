/**
 * A question issue, on the durable engine (#435 Phase 2): a newly opened issue the
 * classifier calls QUESTION runs `answer`. The harness posts the start note,
 * the agent researches with a read-only token (its label call is refused: no
 * write tool is registered), and the harness posts its final message as the
 * answer and labels the issue `question`. The scripted turn checks the prompt rendered the
 * issue's title and body, which a durable run gets only through dispatch's
 * template names (`issueTitle` / `issueBody`).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition as answer, START_NOTE } from "#workflows/answer.js";
import { BOT_NAME, defaultHelperReply, startHarness, type Harness } from "./harness.js";
import { issueOpened } from "./payloads.js";
import { twins } from "./twins.js";

const ISSUE = {
  number: 9,
  title: "Question: how does routing compare to Eve?",
  body: "Curious whether routing is code or an LLM.",
};
const ANSWER = "Routing is deterministic code (`src/engine/router.ts`); only intent classification calls a model.";

const questionClassifier = (req: { system: string }) =>
  /INJECTION:/.test(req.system) ? defaultHelperReply(req) : "INTENT: QUESTION\nREPO: NONE\nISSUE: NONE\nREASON: NONE";

for (const twin of twins("answer", answer)) {
  describe(`e2e: answer (${twin.engine})`, () => {
    let h: Harness;
    let script: ScriptHandle;

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        github: { issues: [ISSUE], existingLabels: ["question"] },
        models: { answer: "answer" },
        helperLlm: questionClassifier,
      });
      script = registerScript("answer", [
        {
          // Not registered under the turn's read profile: the call fails and
          // writes nothing; the label comes from the harness.
          toolCalls: [{ name: "github_add_labels", args: { owner: h.owner, repo: h.repo, issue_number: ISSUE.number, labels: ["question"] } }],
          usage: { input: 2000, output: 40 },
          expect: (ctx) => {
            for (const want of [
              // The issue text arrives wrapped in the untrusted-content markers.
              `**Issue title:** <<<USER_CONTENT_UNTRUSTED source="var:issueTitle">>>\n${ISSUE.title}\n<<<END_USER_CONTENT_UNTRUSTED>>>`,
              ISSUE.body,
              `as a comment on issue #${ISSUE.number}`,
              // The server's own handle, for the skill's suggested commands.
              `botMention (this deployment's handle): \`@${BOT_NAME}\``,
            ]) {
              if (!ctx.prompt.includes(want)) throw new Error(`prompt is missing ${JSON.stringify(want)}`);
            }
          },
        },
        { text: ANSWER, usage: { input: 2200, output: 80 } },
      ]);
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("posts the start note, then the agent's final message as the answer, and the harness labels the issue", async () => {
      expect((await h.deliverWebhook("issues", issueOpened({ owner: h.owner, repo: h.repo }, ISSUE))).status).toBe(202);
      const run = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "answer" && ["succeeded", "failed"].includes(r.status)),
        { label: "answer to finish" },
      );
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      script.assertConsumed();
      expect(h.github.commentsOn(ISSUE.number)).toEqual([START_NOTE, ANSWER]);
      expect(h.github.labelsOn(ISSUE.number)).toContain("question");

      const history = await h.recordHistory();
      expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual(["answer:answer"]);
    });
  });
}
