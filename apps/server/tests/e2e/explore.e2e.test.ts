/**
 * `explore` on both engines (#435 Phase 2), from `/api/run` on an issue with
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
 * The YAML run resumes through the dispatcher's scratch Q&A and a re-dispatch;
 * the durable run through `DurableResponder.reply` and the reply's wake. Both
 * leave one checklist comment, edited in place, and the same history.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition } from "#src/workflows/durable/workflows/explore.js";
import { startHarness, type Harness } from "./harness.js";
import { issueComment } from "./payloads.js";
import { expectTwinHistories, twins } from "./twins.js";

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
const PUBLISHED = "**Spec published:** see the comment above.";
const usage = { input: 1000, output: 50 };

const need = (prompt: string, ...wants: string[]) => {
  for (const want of wants) if (!prompt.includes(want)) throw new Error(`prompt is missing ${JSON.stringify(want)}`);
};

/** Each engine's final checklist comment and first-turn prompt, compared once both have run. */
const checklistComment: Partial<Record<string, string>> = {};
const readPrompt: Partial<Record<string, string>> = {};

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
              readPrompt[twin.engine] = ctx.prompt;
              need(ctx.prompt, ISSUE.title, TRIGGER);
              // The thread was enriched at dispatch: `issueBody` is cleared, so
              // the prompt's "Issue body" block drops out (the agent reads the
              // issue with its tools), exactly as on the YAML path.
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
        registerScript("explore-executor", [
          {
            toolCalls: [{ name: "github_add_issue_comment", args: { owner: h.owner, repo: h.repo, issue_number: ISSUE.number, body: SPEC_COMMENT } }],
            usage,
          },
          { text: PUBLISHED, usage },
        ]),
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
      // The dispatch-time enrichment, on the row of both engines: the real
      // issue body and the thread, screened once.
      const ctx = parked.context as { combinedContext?: string; durable?: { vars?: { combinedContext?: string; issueBody?: string } } };
      const combined = twin.engine === "durable" ? ctx.durable?.vars?.combinedContext : ctx.combinedContext;
      expect(combined).toContain(`# Issue body\n\n${ISSUE.body}`);
      expect(combined).toContain(`--- @carol (`);
      expect(combined).toContain(ISSUE.comments[0]!.body);
      if (twin.engine === "durable") expect(ctx.durable?.vars?.issueBody).toBe("");

      // The checklist, then the question + gate message as a note (the
      // question's `{{q}}` as written).
      const atPark = h.github.commentsOn(ISSUE.number).slice(1);
      expect(atPark).toHaveLength(2);
      expect(atPark[1]).toContain(`${QUESTION}\n\n---\n\n`);
      expect(atPark[1]).toContain("no need to @mention me");

      await h.restartServer();

      // A plain comment (no @mention, not a maintainer): the reply route.
      const res = await h.deliverWebhook(
        "issue_comment",
        issueComment({ owner: h.owner, repo: h.repo }, { number: ISSUE.number, title: ISSUE.title, body: ISSUE.body }, { body: ANSWER, author: "alice", association: "NONE" }),
      );
      expect(res.status).toBeLessThan(300);

      const done = await h.waitForRun(
        (runs) => runs.find((r) => r.id === parked.id && ["succeeded", "failed"].includes(r.status)),
        { label: "explore to finish" },
      );
      expect(done.status, JSON.stringify(done.context)).toBe("succeeded");
      for (const s of scripts) s.assertConsumed();

      const comments = h.github.commentsOn(ISSUE.number);
      // carol's seed, the checklist, the question note, the spec (the publish
      // turn's own comment). The human's answer arrived by webhook only.
      expect(comments).toHaveLength(4);
      expect(comments[3]).toBe(SPEC_COMMENT);
      const checklist = comments[1]!;
      expect(checklist).toContain(PUBLISHED);
      checklistComment[twin.engine] = checklist.replace(/run=[0-9a-f-]+/, "run=<id>");
      const checklistPosts = h.github.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/issues/${ISSUE.number}/comments`));
      const edits = h.github.calls.filter((c) => c.method === "PATCH" && /\/issues\/comments\/\d+$/.test(c.path));
      // The checklist, the note, and the publish turn's own comment.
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

describe("e2e: explore twins", () => {
  // `phase_0` is the YAML's `type: context` marker: a ledger row with no step.
  // The YAML resume re-walks `phase_0` / `read_context` and the READY round
  // appends its label twice: repeats every ledger reader folds last-wins.
  it("record the same history on both engines", () => expectTwinHistories("explore", ["phase_0"], { foldRepeatedPhases: true }));

  it("leave the same checklist steps on both engines (the YAML resume's two cosmetic losses aside)", () => {
    const yaml = checklistComment.yaml!;
    const durable = checklistComment.durable!;
    expect(durable).toBeDefined();
    const steps = (c: string) => c.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.replace(/ — .*$/, ""));
    expect(steps(durable)).toEqual(steps(yaml));
    expect(steps(durable)).toEqual(["- ✅ **Read existing context**", "- ✅ **Socratic questioning**", "- ✅ **Synthesize spec**", "- ✅ **Publish spec**"]);
    // Accepted twin differences, both YAML resume artifacts: the re-dispatch
    // after a reply carries no title, so the re-seeded checklist drops it; and
    // the re-walk re-runs `read_context`'s `on_start` before its dedup skip,
    // leaving that note as the step's detail. The durable run keeps both.
    expect(durable).toContain(`**${ISSUE.title}**`);
    expect(yaml).not.toContain(`**${ISSUE.title}**`);
    expect(durable).toContain("Read existing context** — Context doc written to");
    expect(yaml).toContain("Read existing context** — Cloning");
    const rest = (c: string) => c.replace(`**${ISSUE.title}**\n\n`, "").replace(/(Read existing context\*\*) — .*/, "$1");
    expect(rest(durable)).toBe(rest(yaml));
  });

  it("render the same first-turn prompt on both engines (enriched: the issue body cleared)", () => {
    expect(readPrompt.durable).toBeDefined();
    const norm = (p: string) => p.replace(/explore-[0-9a-f]{8}/g, "explore-<run>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>");
    expect(norm(readPrompt.durable!)).toBe(norm(readPrompt.yaml!));
  });
});
