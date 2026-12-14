/**
 * Jira (#501, phase 1c) — the inbound path end to end, against a FakeJira:
 *
 *  - a mention that asks a question → router (classifier: QUESTION) →
 *    `ticket-comment` → one scripted agent turn whose final message the harness
 *    posts back on the ticket, in the mention's thread — and a mention inside
 *    that thread gets its reply in the same thread;
 *  - the trigger label → `answer`, unclassified → its "Researching…" start
 *    message and the answer, both on the ticket;
 *  - a mention asking for something Jira can't start yet (build) → a short
 *    "isn't available from Jira yet" note and no run;
 *  - a delivery with the wrong signature → 401, counted on the admin
 *    dashboard's Jira health endpoint (plan §11).
 *
 * The agent and the classifier are scripted; what's under test is the piping —
 * signature, screening, ticket read, routing, the run's Jira subject, and
 * delivery to the ticket.
 *
 * The two that start a run are twins (#435 Phase 2): each runs once on the YAML
 * engine and once on the durable one (`ticket-comment` and `answer` ports), and
 * the two recorded histories — the ticket's comments and their threads
 * included — must match. The other two start no run and stay single.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript } from "agentic-pi/testing";
import { definition as answer } from "#src/workflows/durable/workflows/answer.js";
import { definition as ticketComment } from "#src/workflows/durable/workflows/ticket-comment.js";
import { JIRA_BOT_ACCOUNT_ID, startHarness, type Harness, type HelperLlmResponder } from "./harness.js";
import { jiraCommentCreated, jiraLabelAdded, type JiraActor } from "./payloads.js";
import { expectTwinHistories, twins } from "./twins.js";

const ALICE: JiraActor = { accountId: "acct-alice", displayName: "Alice Example" };
const MENTION = `[~accountid:${JIRA_BOT_ACCOUNT_ID}]`;

const ASKED = { key: "KAN-1", summary: "Login is slow", description: "Logging in takes ~8s on staging." };
const LABELLED = {
  key: "KAN-2",
  summary: "Which OAuth library do we use?",
  description: "Before we upgrade, which OAuth library does the login service depend on?",
  labels: ["lastlight"],
};
const BUILD_ASK = { key: "KAN-3", summary: "Add a dark mode", description: "Users keep asking for it." };

const REPLY = "The slow step is the session lookup: it scans every session row. An index on `user_id` would fix it.";
const FOLLOW_UP = "The `sessions` table.";
const ANSWER = "The login service depends on `openid-client` (see `package.json`).";

/** The screener says clean; a build ask classifies BUILD, anything else QUESTION. */
const helperLlm: HelperLlmResponder = ({ system, user }) => {
  if (/INJECTION:/.test(system)) return "INJECTION: NO\nREASON: NONE";
  const intent = /dark mode|build/i.test(user) ? "BUILD" : "QUESTION";
  return `INTENT: ${intent}\nREPO: NONE\nISSUE: NONE\nREASON: NONE`;
};

/** Poll until `check` stops throwing, or fail with its last error. */
async function eventually(check: () => void, label: string, timeoutMs = 30_000): Promise<void> {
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

for (const twin of twins("jira-ticket-comment", ticketComment)) {
  describe(`e2e: jira mention → ticket-comment (${twin.engine})`, () => {
    let h: Harness;

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        jira: { tickets: [ASKED], allowedAccountIds: [ALICE.accountId] },
        helperLlm,
      });
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("replies to a mention on the ticket through ticket-comment", async () => {
      const jira = h.jira!;
      const turn = registerScript("comment", [{ text: REPLY, usage: { input: 900, output: 60 } }]);
      const asked = jira.addHumanComment(ASKED.key, ALICE.accountId, `${MENTION} why is login slow?`);

      const res = await h.deliverJiraWebhook(
        jiraCommentCreated(ASKED.key, { id: asked.id, body: `${MENTION} why is login slow?`, author: ALICE }),
      );
      expect(res.status).toBe(200);

      const run = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "ticket-comment" && ["succeeded", "failed"].includes(r.status)),
        { label: "ticket-comment to finish" },
      );
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      turn.assertConsumed();
      expect(run.triggerId).toMatch(new RegExp(`^jira:.+:${ASKED.key}$`));
      expect(run.triggerActorType).toBe("jira");
      expect(run.triggeredBy).toBe(ALICE.displayName);
      // The turn reads the ticket the router formatted (no Jira tools) and the mention.
      const prompt = turn.calls[0]!.prompt;
      expect(prompt).toContain(`Jira ticket ${ASKED.key}: ${ASKED.summary}`);
      expect(prompt).toContain(ASKED.description);
      expect(prompt).toContain("why is login slow?");

      // A top-level mention roots its own thread; the reply goes in it.
      await eventually(
        () => expect(jira.botRepliesOn(ASKED.key)).toEqual([{ markdown: REPLY, parentId: asked.id }]),
        "the reply in the mention's thread",
      );
      // Read-only on GitHub, and nothing posted there.
      expect(h.github.calls.filter((c) => c.method !== "GET" && !c.path.startsWith("/app/"))).toEqual([]);
    });

    it("replies to a mention made inside a thread in that same thread", async () => {
      const jira = h.jira!;
      const turn = registerScript("comment", [{ text: FOLLOW_UP, usage: { input: 900, output: 30 } }]);
      const root = jira.botRepliesOn(ASKED.key)[0]!.parentId!;
      const asked = jira.addHumanComment(ASKED.key, ALICE.accountId, `${MENTION} which table?`, root);
      const earlier = new Set((await h.runs()).map((r) => r.id));

      await h.deliverJiraWebhook(
        jiraCommentCreated(ASKED.key, { id: asked.id, body: `${MENTION} which table?`, author: ALICE }),
      );
      const run = await h.waitForRun(
        (runs) => runs.find((r) => !earlier.has(r.id) && ["succeeded", "failed"].includes(r.status)),
        { label: "the second ticket-comment to finish" },
      );
      expect(run.status).toBe("succeeded");
      turn.assertConsumed();
      // The ticket as read for this mention: the earlier exchange, the bot's own reply in its thread.
      // (A script key's `calls` span every session on it, so this run's turn is the last.)
      const prompt = turn.calls.at(-1)!.prompt;
      expect(prompt).toContain("Earlier comments, oldest first:");
      expect(prompt).toContain(`Reply from You (Last Light):\n    ${REPLY}`);
      expect(prompt).toContain("which table?");
      await eventually(
        () => expect(jira.botRepliesOn(ASKED.key).at(-1)).toEqual({ markdown: FOLLOW_UP, parentId: root }),
        "the follow-up in the same thread",
      );

      const history = await h.recordHistory();
      expect(history.runs.map((r) => r.workflow)).toEqual(["ticket-comment", "ticket-comment"]);
      expect(history.jira).toEqual([
        {
          key: ASKED.key,
          comments: [
            { from: ALICE.accountId, markdown: `${MENTION} why is login slow?` },
            { from: "bot", markdown: REPLY, inThread: 0 },
            { from: ALICE.accountId, markdown: `${MENTION} which table?`, inThread: 0 },
            { from: "bot", markdown: FOLLOW_UP, inThread: 0 },
          ],
        },
      ]);
    });
  });
}

describe("e2e: jira mention → ticket-comment twins", () => {
  it("record the same history (the ticket's comments and threads included) on both engines", () =>
    expectTwinHistories("jira-ticket-comment"));
});

for (const twin of twins("jira-answer", answer)) {
  describe(`e2e: jira trigger label → answer (${twin.engine})`, () => {
    let h: Harness;

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        jira: { tickets: [LABELLED], allowedAccountIds: [ALICE.accountId] },
        helperLlm,
      });
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("answers a ticket given the trigger label, with its start message", async () => {
      const jira = h.jira!;
      const turn = registerScript("answer", [{ text: ANSWER, usage: { input: 1500, output: 80 } }]);

      const res = await h.deliverJiraWebhook(jiraLabelAdded(LABELLED.key, "lastlight", ALICE));
      expect(res.status).toBe(200);

      const run = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "answer" && ["succeeded", "failed"].includes(r.status)),
        { label: "answer to finish" },
      );
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      turn.assertConsumed();
      expect(run.triggerActorType).toBe("jira");
      // The question is the ticket's summary and description.
      expect(turn.calls[0]!.prompt).toContain(LABELLED.description);

      // No comment started it, so no thread: both are top-level.
      await eventually(
        () =>
          expect(jira.botRepliesOn(LABELLED.key)).toEqual([
            { markdown: "Researching and drafting an answer..." },
            { markdown: ANSWER },
          ]),
        "the start message and the answer on the ticket",
      );

      const history = await h.recordHistory();
      expect(history.runs.map((r) => r.workflow)).toEqual(["answer"]);
    });
  });
}

describe("e2e: jira trigger label → answer twins", () => {
  // `phase_0` is answer's `type: context` marker: a YAML ledger row with no durable step.
  it("record the same history (the ticket's comments included) on both engines", () =>
    expectTwinHistories("jira-answer", ["phase_0"]));
});

describe("e2e: jira (no run)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness({
      scenario: "jira",
      jira: { tickets: [ASKED, LABELLED, BUILD_ASK], allowedAccountIds: [ALICE.accountId] },
      helperLlm,
    });
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("tells the ticket a build isn't available from Jira yet, and starts no run", async () => {
    const jira = h.jira!;
    const before = (await h.runs()).length;
    const asked = jira.addHumanComment(BUILD_ASK.key, ALICE.accountId, `${MENTION} please build dark mode`);

    await h.deliverJiraWebhook(
      jiraCommentCreated(BUILD_ASK.key, { id: asked.id, body: `${MENTION} please build dark mode`, author: ALICE }),
    );

    await eventually(() => {
      const posted = jira.botRepliesOn(BUILD_ASK.key);
      expect(posted).toHaveLength(1);
      expect(posted[0]!.markdown).toMatch(/isn't available from Jira yet/);
      expect(posted[0]!.parentId).toBe(asked.id);
    }, "the not-available note, in the ask's thread");
    expect((await h.runs()).length).toBe(before);
  });

  it("rejects a delivery signed with the wrong secret and counts it", async () => {
    const res = await h.deliverJiraWebhook(
      jiraLabelAdded(LABELLED.key, "lastlight", ALICE),
      { secret: "not-the-webhook-secret" },
    );
    expect(res.status).toBe(401);

    const health = (await h.admin.get("/jira/health")) as {
      enabled: boolean;
      signatureRejected: { count: number };
      tokenRejected: { count: number };
    };
    expect(health.enabled).toBe(true);
    expect(health.signatureRejected.count).toBe(1);
    expect(health.tokenRejected.count).toBe(0);
  });
});
