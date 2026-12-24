/**
 * `explore` from a Jira ticket (#501, phase 2b), against a FakeJira:
 *
 *   a mention classified EXPLORE → explore, its checklist one comment in the
 *   mention's thread → round 1's question in the same thread, the run parked
 *   on its reply gate → restartServer() → an unrelated top-level comment is
 *   no answer (dropped) → a second request is pointed at the first → a reply
 *   in the thread without the mention is no answer either (leaving it out is
 *   deliberate) → a reply in the thread with it answers → READY → synthesize →
 *   publish:
 *   the spec posted top-level, a closing note in the thread linking to it.
 *
 * The checklist is edited in place without emailing watchers, except its
 * last edit, which carries the completion line. Nothing is written to
 * GitHub: a Jira exploration runs read-only there.
 *
 * A label-started exploration has no comment to thread under: its checklist
 * roots its thread. The built-ins send the trigger label to `issue-triage`; an
 * operator sends it to `explore` with a fork of each (explore's `on:` gains
 * the label, issue-triage's loses it), as this scenario does.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition } from "#workflows/explore.js";
import { definition as issueTriage } from "#workflows/issue-triage.js";
import { oneExplorationPerTicket } from "#src/workflows/triggers/index.js";
import { adfToMarkdown, markdownToAdf } from "#src/engine/jira/adf.js";
import { JIRA_BOT_ACCOUNT_ID, startHarness, type Harness, type HelperLlmResponder } from "./harness.js";
import { jiraCommentCreated, jiraLabelAdded, type JiraActor } from "./payloads.js";
import { twins, type Twin } from "./twins.js";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";

const ALICE: JiraActor = { accountId: "acct-alice", displayName: "Alice Example" };
const MENTION = `[~accountid:${JIRA_BOT_ACCOUNT_ID}]`;
const TICKET = { key: "KAN-7", summary: "Single sign-on for the admin app", description: "Admins want to log in with the company IdP." };

const BASELINE = "What we know: the admin app has password login only.";
const QUESTION = "Which IdP should we start with: Okta or Azure AD?";
const ANSWER = "Okta first, please";
const SYNTH = "Spec written to explore-spec.md: OIDC with Okta.";
const SPEC = "## SSO for the admin app\n\nLog in with Okta over OIDC; keep password login as a fallback.";
const usage = { input: 1000, output: 50 };

/** The screener says clean; anything asking to explore classifies EXPLORE. */
const helperLlm: HelperLlmResponder = ({ system, user }) => {
  if (/INJECTION:/.test(system)) return "INJECTION: NO\nREASON: NONE";
  const intent = /explore/i.test(user) ? "EXPLORE" : "QUESTION";
  return `INTENT: ${intent}\nREPO: NONE\nISSUE: NONE\nREASON: NONE`;
};

const need = (prompt: string, ...wants: string[]) => {
  for (const want of wants) if (!prompt.includes(want)) throw new Error(`prompt is missing ${JSON.stringify(want)}`);
};

/** Poll until `check` stops throwing, or fail with its last error. */
async function eventually(check: () => void, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/** The four agent turns of a one-question exploration, then publish returning the spec. */
function exploreScripts(): ScriptHandle[] {
  return [
    registerScript("explore", [
      { text: BASELINE, usage, expect: (ctx) => need(ctx.prompt, TICKET.summary, TICKET.description) },
    ]),
    registerScript("explore", [{ text: QUESTION, usage, expect: (ctx) => need(ctx.prompt, BASELINE, "no questions answered yet") }]),
    registerScript("explore", [{ text: "Got it.\nREADY", usage, expect: (ctx) => need(ctx.prompt, ANSWER) }]),
    registerScript("explore-architect", [{ text: SYNTH, usage, expect: (ctx) => need(ctx.prompt, ANSWER) }]),
    // On a Jira run the publish turn returns the spec; the harness posts it.
    registerScript("explore-executor", [{ text: SPEC, usage }]),
  ];
}

const harnessOptions = (twin: Twin, durableWorkflows?: WorkflowDefinition[]) => ({
  ...twin.options,
  models: { explore: "explore", architect: "explore-architect", executor: "explore-executor" },
  jira: { tickets: [TICKET], allowedAccountIds: [ALICE.accountId] },
  helperLlm,
  ...(durableWorkflows ? { durableWorkflows } : {}),
});

/** The operator's forks that send the trigger label to explore rather than issue-triage. */
const labelToExplore: WorkflowDefinition[] = [
  { ...definition, on: [...(definition.on ?? []), { event: "ticket.labeled", guard: oneExplorationPerTicket }] },
  // The label's built-in owner (issue-triage, #501 phase 4) gives it up, or both would run.
  { ...issueTriage, on: (issueTriage.on ?? []).filter((m) => !("event" in m && m.event === "ticket.labeled")) },
];

/** The checklist's edits: every one silent but the last, which carries the outcome. */
function expectSilentEditsThenOneLoud(edits: Array<{ markdown: string; notifyUsers: boolean }>) {
  expect(edits.length).toBeGreaterThan(1);
  expect(edits.slice(0, -1).every((e) => !e.notifyUsers)).toBe(true);
  expect(edits.at(-1)).toMatchObject({ notifyUsers: true });
  expect(edits.at(-1)!.markdown).toContain("explore complete");
}

for (const twin of twins("jira-explore", definition)) {
  describe(`e2e: explore from a Jira mention (${twin.engine})`, () => {
    let h: Harness;
    let scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      h = await startHarness(harnessOptions(twin));
      scripts = exploreScripts();
    }, 120_000);

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("asks in the mention's thread, takes a mentioned reply there as the answer, and posts the spec top-level", async () => {
      const jira = h.jira!;
      const deliver = (id: string, body: string) =>
        h.deliverJiraWebhook(jiraCommentCreated(TICKET.key, { id, body, author: ALICE }));
      const asked = jira.addHumanComment(TICKET.key, ALICE.accountId, `${MENTION} explore how we'd add SSO`);
      expect((await deliver(asked.id, `${MENTION} explore how we'd add SSO`)).status).toBe(200);

      // The checklist and the question, both in the mention's thread; the run parked.
      const parked = await h.waitForRun(
        (runs) => (jira.botComments(TICKET.key).length >= 2 ? runs.find((r) => r.workflowName === "explore" && r.status === "paused") : undefined),
        { label: "explore to park on its question", timeoutMs: 120_000 },
      );
      expect(parked.triggerId).toBe(`jira:${new URL(jira.url).host}:${TICKET.key}`);
      const [checklist, question] = jira.botComments(TICKET.key);
      expect(checklist).toMatchObject({ parentId: asked.id });
      expect(checklist!.markdown).toContain(`explore for ${TICKET.key}`);
      expect(question).toMatchObject({ parentId: asked.id });
      expect(question!.markdown).toContain(QUESTION);
      // On Jira the answer keeps the mention, and the question says so.
      expect(question!.markdown).toContain("keeping the mention Jira adds");
      expect(question!.markdown).not.toContain("no need to @mention me");

      await h.restartServer();
      const outcomes = () => h.dispatches.filter((d) => d.source === "jira");
      const before = outcomes().length;

      // An unrelated top-level comment, no mention: dropped by the connector, never dispatched.
      const aside = jira.addHumanComment(TICKET.key, ALICE.accountId, "Unrelated: the logo is the wrong blue");
      await deliver(aside.id, "Unrelated: the logo is the wrong blue");

      // A second exploration while this one waits: pointed at it.
      const again = jira.addHumanComment(TICKET.key, ALICE.accountId, `${MENTION} explore audit logging too`);
      await deliver(again.id, `${MENTION} explore audit logging too`);
      await eventually(
        () => expect(jira.botRepliesOn(TICKET.key).some((c) => c.markdown.includes("already in progress"))).toBe(true),
        "the already-in-progress reply",
      );
      const pointer = jira.botRepliesOn(TICKET.key).find((c) => c.markdown.includes("already in progress"))!;
      expect(pointer.markdown).toContain(`focusedCommentId=${asked.id}`);
      expect((await h.runs()).filter((r) => r.workflowName === "explore")).toHaveLength(1);
      // Only the request reached dispatch: the aside never did.
      expect(outcomes().length).toBe(before + 1);

      // A reply in the exploration's thread with the mention removed: deliberate, so no answer.
      const aside2 = jira.addHumanComment(TICKET.key, ALICE.accountId, "(not for the bot) Okta is cheaper, I think", asked.id);
      await deliver(aside2.id, "(not for the bot) Okta is cheaper, I think");

      // The answer: a reply in the exploration's thread, keeping the mention Jira adds.
      const answer = jira.addHumanComment(TICKET.key, ALICE.accountId, `${MENTION} ${ANSWER}`, asked.id);
      await deliver(answer.id, `${MENTION} ${ANSWER}`);
      const done = await h.waitForRun(
        (runs) => runs.find((r) => r.id === parked.id && ["succeeded", "failed"].includes(r.status)),
        { label: "explore to finish", timeoutMs: 120_000 },
      );
      expect(done.status, JSON.stringify(done.context)).toBe("succeeded");
      for (const s of scripts) s.assertConsumed();

      // The spec top-level; the closing note in the thread linking to it.
      const bot = jira.botComments(TICKET.key);
      const spec = bot.find((c) => c.parentId === undefined && c.markdown === adfToMarkdown(markdownToAdf(SPEC)));
      expect(spec, JSON.stringify(bot, null, 2)).toBeDefined();
      const closing = bot.at(-1)!;
      expect(closing.parentId).toBe(asked.id);
      expect(closing.markdown).toContain(`focusedCommentId=${spec!.id}`);

      // One checklist comment, edited in place: silent, then one loud edit with the outcome.
      expectSilentEditsThenOneLoud(jira.botComments(TICKET.key)[0]!.edits);

      // Read-only on GitHub: nothing written there.
      expect(h.github.calls.filter((c) => c.method !== "GET" && !c.path.startsWith("/app/"))).toEqual([]);

      const history = await h.recordHistory();
      expect(history.runs.map((r) => r.workflow)).toEqual(["explore"]);
      expect(history.runs[0]!.approvals).toEqual([{ gate: "socratic_iter_1", status: "approved" }]);
    }, 300_000);
  });
}

for (const twin of twins("jira-explore-label", definition)) {
  describe(`e2e: explore from the Jira trigger label (${twin.engine})`, () => {
    let h: Harness;
    let scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      h = await startHarness(harnessOptions(twin, labelToExplore));
      scripts = exploreScripts();
    }, 120_000);

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("roots its thread at its checklist, asks there, and takes a mentioned reply there as the answer", async () => {
      const jira = h.jira!;
      expect((await h.deliverJiraWebhook(jiraLabelAdded(TICKET.key, "lastlight", ALICE))).status).toBe(200);

      const parked = await h.waitForRun(
        (runs) => (jira.botComments(TICKET.key).length >= 2 ? runs.find((r) => r.workflowName === "explore" && r.status === "paused") : undefined),
        { label: "explore to park on its question", timeoutMs: 120_000 },
      );
      const [checklist, question] = jira.botComments(TICKET.key);
      // No comment started it: the checklist is top-level and roots the thread.
      expect(checklist!.parentId).toBeUndefined();
      expect(question).toMatchObject({ parentId: checklist!.id });

      const answer = jira.addHumanComment(TICKET.key, ALICE.accountId, `${MENTION} ${ANSWER}`, checklist!.id);
      await h.deliverJiraWebhook(jiraCommentCreated(TICKET.key, { id: answer.id, body: `${MENTION} ${ANSWER}`, author: ALICE }));
      const done = await h.waitForRun(
        (runs) => runs.find((r) => r.id === parked.id && ["succeeded", "failed"].includes(r.status)),
        { label: "explore to finish", timeoutMs: 120_000 },
      );
      expect(done.status, JSON.stringify(done.context)).toBe("succeeded");
      for (const s of scripts) s.assertConsumed();

      const bot = jira.botComments(TICKET.key);
      expect(bot.at(-1)).toMatchObject({ parentId: checklist!.id });
      expect(bot.at(-1)!.markdown).toContain("focusedCommentId=");
      expectSilentEditsThenOneLoud(bot[0]!.edits);

      // Only the exploration: the label's built-in owner gave it up.
      const history = await h.recordHistory();
      expect(history.runs.map((r) => r.workflow)).toEqual(["explore"]);
    }, 300_000);
  });
}

for (const twin of twins("jira-explore-undelivered", definition)) {
  describe(`e2e: explore whose question Jira refuses (${twin.engine}, #635)`, () => {
    let h: Harness;
    let scripts: ScriptHandle[] = [];

    beforeAll(async () => {
      h = await startHarness(harnessOptions(twin));
      scripts = exploreScripts();
    }, 120_000);

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("retries, posts a short note pointing at the run instead, flags the gate, and still takes the answer", async () => {
      const jira = h.jira!;
      jira.refuseCommentsContaining(QUESTION);
      const asked = jira.addHumanComment(TICKET.key, ALICE.accountId, `${MENTION} explore how we'd add SSO`);
      await h.deliverJiraWebhook(jiraCommentCreated(TICKET.key, { id: asked.id, body: `${MENTION} explore how we'd add SSO`, author: ALICE }));

      const parked = await h.waitForRun((runs) => runs.find((r) => r.workflowName === "explore" && r.status === "paused"), {
        label: "explore to park on its question",
        timeoutMs: 120_000,
      });
      // Three refused attempts (about ten seconds apart in all), then the note.
      await eventually(() => expect(jira.botComments(TICKET.key)).toHaveLength(2), "the fallback note", 60_000);
      const [checklist, note] = jira.botComments(TICKET.key);
      expect(checklist!.markdown).toContain(`explore for ${TICKET.key}`);
      expect(note).toMatchObject({ parentId: asked.id });
      expect(note!.markdown).not.toContain(QUESTION);
      expect(note!.markdown).toContain("couldn't post my question here");
      expect(note!.markdown).toContain(`run=${parked.id}`);
      // The checklist, three attempts (each a threaded reply, then the client's
      // top-level copy of a refused reply), then the note.
      expect(jira.calls.filter((c) => c.method === "POST" && c.path.endsWith("/comment")).length).toBe(1 + 3 * 2 + 1);

      // The gate says nobody was asked, and why; the run still waits.
      const [gate] = await h.db.approvals.listForWorkflow(parked.id);
      expect(gate).toMatchObject({ status: "pending", kind: "reply" });
      expect(gate!.messageError).toBe(
        `The message couldn't be posted: Jira POST /rest/api/3/issue/${TICKET.key}/comment failed: 400 (a short note pointing here was posted instead)`,
      );

      // Answered in the thread anyway (read from the run's page), it carries on.
      jira.refuseCommentsContaining(undefined);
      const answer = jira.addHumanComment(TICKET.key, ALICE.accountId, `${MENTION} ${ANSWER}`, asked.id);
      await h.deliverJiraWebhook(jiraCommentCreated(TICKET.key, { id: answer.id, body: `${MENTION} ${ANSWER}`, author: ALICE }));
      const done = await h.waitForRun(
        (runs) => runs.find((r) => r.id === parked.id && ["succeeded", "failed"].includes(r.status)),
        { label: "explore to finish", timeoutMs: 120_000 },
      );
      expect(done.status, JSON.stringify(done.context)).toBe("succeeded");
      for (const s of scripts) s.assertConsumed();
      await h.recordHistory();
    }, 300_000);
  });
}
