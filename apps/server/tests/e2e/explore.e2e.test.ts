/**
 * `explore` on the durable engine (#435 Phase 2), from `/api/run` on an issue with
 * a comment thread:
 *
 *   dispatch (the issue thread fetched and screened once: `combinedContext`,
 *   `issueBody` cleared) → read_context → socratic round 1 asks → the reply
 *   gate parks the run (the question as a note beside the checklist) →
 *   restartServer() → the human answers with a PLAIN issue comment (no
 *   @mention: the router's reply-gate short-circuit → `explore-reply`) →
 *   round 2 sees the answer and says READY → synthesize (the Q&A in its
 *   prompt) → publish (posts the spec comment) → succeeded.
 *
 * The run resumes through `DurableResponder.reply` and the reply's wake, and
 * leaves one checklist comment, edited in place.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition } from "#workflows/explore.js";
import { startHarness, type Harness } from "./harness.js";
import { issueComment } from "./payloads.js";
import { twins } from "./twins.js";

const ISSUE = {
  number: 31,
  title: "Add outgoing webhooks",
  body: "We need outgoing webhooks for order events.",
  comments: [{ user: "carol", body: "Retries matter: our receivers flap." }],
};
const TRIGGER = "explore this";
const BASELINE = "What we know: no webhook code yet. What's unclear: retries.";
const QUESTION = "I'd add a `WebhookDispatcher` beside `EventBus`. Should deliveries retry? I'd say 3 times. {{q}}";
const ANSWER = "Yes: 3 retries with backoff.";
const SPEC = "Spec written to explore-spec.md: delivery, signing, 3 retries.";
const SPEC_COMMENT = "## Outgoing webhooks\n\nDeliver order events, retry 3 times.";
/** The harness's done note for the publish step, linking the spec it posted. */
const PUBLISHED = "**Spec published:** https://github.com/";
const usage = { input: 1000, output: 50 };

const need = (prompt: string, ...wants: string[]) => {
  for (const want of wants) if (!prompt.includes(want)) throw new Error(`prompt is missing ${JSON.stringify(want)}`);
};

for (const twin of twins("explore", definition)) {
  describe(`e2e: explore (${twin.engine})`, () => {
    let h: Harness;
    const scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        models: { explore: "explore", architect: "explore-architect", executor: "explore-executor" },
        github: { issues: [ISSUE] },
      });
      scripts.push(
        registerScript("explore", [
          {
            text: BASELINE,
            usage,
            expect: (ctx) => {
              need(ctx.prompt, ISSUE.title, TRIGGER);
              // The thread was enriched at dispatch: `issueBody` is cleared, so
              // the prompt's "Issue body" block drops out (the agent reads the
              // issue with its tools).
              if (ctx.prompt.includes("**Issue body:**")) throw new Error("issueBody was not cleared by the enrichment");
            },
          },
        ]),
        registerScript("explore", [
          {
            text: QUESTION,
            usage,
            expect: (ctx) => need(ctx.prompt, BASELINE, "This is iteration 1 of", "no questions answered yet"),
          },
        ]),
        registerScript("explore", [
          {
            text: "Got it.\nREADY",
            usage,
            expect: (ctx) => {
              need(ctx.prompt, "This is iteration 2 of", ANSWER, '"sender":"alice"', JSON.stringify(QUESTION).slice(1, -1));
              if (ctx.prompt.includes("no questions answered yet")) throw new Error("round 2 lost the Q&A");
            },
          },
        ]),
        registerScript("explore-architect", [
          { text: SPEC, usage, expect: (ctx) => need(ctx.prompt, "## Full Q&A transcript", ANSWER) },
        ]),
        // The publish turn returns the spec; the harness posts it.
        registerScript("explore-executor", [{ text: SPEC_COMMENT, usage }]),
      );
    }, 120_000);

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("asks, parks on the reply gate across a restart, takes a plain issue comment as the answer, then synthesizes and publishes", async () => {
      await h.admin.run("explore", { repo: h.fullName, issueNumber: ISSUE.number, title: ISSUE.title, commentBody: TRIGGER, sender: "maintainer" });

      // Paused (the gate row and the pause are one transaction), and the
      // note beside the checklist posted (after the gate row exists).
      const parked = await h.waitForRun(
        (runs) =>
          h.github.commentsOn(ISSUE.number).length >= 3
            ? runs.find((r) => r.workflowName === "explore" && r.status === "paused")
            : undefined,
        { label: "explore to park on its reply gate" },
      );
      expect(parked.engine ?? "yaml").toBe(twin.engine);
      // The dispatch-time enrichment, frozen into the run's vars: the real
      // issue body and the thread, screened once.
      const ctx = parked.context as { durable?: { vars?: { combinedContext?: string; issueBody?: string } } };
      const combined = ctx.durable?.vars?.combinedContext;
      expect(combined).toContain(`# Issue body\n\n${ISSUE.body}`);
      expect(combined).toContain(`--- @carol (`);
      expect(combined).toContain(ISSUE.comments[0]!.body);
      expect(ctx.durable?.vars?.issueBody).toBe("");

      // The checklist, then the question + gate message as a note (the
      // question's `{{q}}` as written).
      const atPark = h.github.commentsOn(ISSUE.number).slice(1);
      expect(atPark).toHaveLength(2);
      expect(atPark[1]).toContain(`${QUESTION}\n\n---\n\n`);
      expect(atPark[1]).toContain("no need to @mention me");

      await h.restartServer();

      // A collaborator's plain comment (no @mention): the reply route. (Only
      // the issue's author or a maintainer answers the gate.)
      const res = await h.deliverWebhook(
        "issue_comment",
        issueComment({ owner: h.owner, repo: h.repo }, { number: ISSUE.number, title: ISSUE.title, body: ISSUE.body }, { body: ANSWER, author: "alice", association: "COLLABORATOR" }),
      );
      expect(res.status).toBeLessThan(300);

      const done = await h.waitForRun(
        (runs) => runs.find((r) => r.id === parked.id && ["succeeded", "failed"].includes(r.status)),
        { label: "explore to finish" },
      );
      expect(done.status, JSON.stringify(done.context)).toBe("succeeded");
      for (const s of scripts) s.assertConsumed();

      const comments = h.github.commentsOn(ISSUE.number);
      // carol's seed, the checklist, the question note, the spec (posted by
      // the harness from the publish turn's output). The human's answer arrived by webhook only.
      expect(comments).toHaveLength(4);
      expect(comments[3]).toBe(SPEC_COMMENT);
      const checklist = comments[1]!;
      expect(checklist).toContain(PUBLISHED);
      // Every step done, the issue title kept, and `read_context`'s own done
      // note as its detail (a durable run replays; it never re-walks a step).
      const steps = checklist.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.replace(/ — .*$/, ""));
      expect(steps).toEqual(["- ✅ **Read existing context**", "- ✅ **Socratic questioning**", "- ✅ **Synthesize spec**", "- ✅ **Publish spec**"]);
      expect(checklist).toContain(`**${ISSUE.title}**`);
      expect(checklist).toContain("Read existing context** — Context doc written to");
      const checklistPosts = h.github.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/issues/${ISSUE.number}/comments`));
      const edits = h.github.calls.filter((c) => c.method === "PATCH" && /\/issues\/comments\/\d+$/.test(c.path));
      // The checklist, the note, and the spec the harness posted.
      expect(checklistPosts).toHaveLength(3);
      expect(edits.length).toBeGreaterThan(0);

      const history = await h.recordHistory();
      expect(history.runs[0]!.approvals).toEqual([{ gate: "socratic_iter_1", status: "approved" }]);
      expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual([
        "explore:read_context",
        "explore:socratic_iter_1",
        "explore:socratic_iter_2",
        "explore:synthesize",
        "explore:publish",
      ]);
    }, 240_000);
  });
}
