/**
 * Jira (#501, phase 1c) — the inbound path end to end, against a FakeJira:
 *
 *  - a mention that asks a question → router (classifier: QUESTION) →
 *    `issue-comment` (read-only on GitHub) → one scripted agent turn whose final message the harness
 *    posts back on the ticket, in the mention's thread — and a mention inside
 *    that thread gets its reply in the same thread;
 *  - the trigger label → `answer`, unclassified → its "Researching…" start
 *    message and the answer, both on the ticket;
 *  - a mention asking for something Jira can't start yet (review) → a short
 *    "isn't available from Jira yet" note and no run;
 *  - a delivery with the wrong signature → 401, counted on the admin
 *    dashboard's Jira health endpoint (plan §11).
 *
 * The agent and the classifier are scripted; what's under test is the piping —
 * signature, screening, ticket read, routing, the run's Jira subject, and
 * delivery to the ticket.
 *
 * The two that start a run run on the durable `issue-comment` and `answer`
 * ports; their recorded histories include the ticket's comments and threads.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript } from "agentic-pi/testing";
import { definition as issueTriage } from "#workflows/issue-triage.js";
import { definition as issueComment } from "#workflows/issue-comment.js";
import { JIRA_BOT_ACCOUNT_ID, startHarness, type Harness, type HelperLlmResponder } from "./harness.js";
import { jiraCommentCreated, jiraLabelAdded, type JiraActor } from "./payloads.js";
import { twins } from "./twins.js";
import { COMMENT_FLOW_BODY, LABEL_FLOW_BODY } from "#src/engine/jira/automation-flows.js";
import { fillSmartValues } from "../helpers/automation.js";

const ALICE: JiraActor = { accountId: "acct-alice", displayName: "Alice Example" };
const MENTION = `[~accountid:${JIRA_BOT_ACCOUNT_ID}]`;

const ASKED = { key: "KAN-1", summary: "Login is slow", description: "Logging in takes ~8s on staging." };
const LABELLED = {
  key: "KAN-2",
  summary: "Export fails on large reports",
  description: "Exporting a report with more than ~10k rows fails.",
  labels: ["lastlight"],
  issueType: "Bug",
  priority: "High",
};
const REVIEW_ASK = { key: "KAN-3", summary: "Dark mode PR", description: "The dark mode PR is up." };

const REPLY = "The slow step is the session lookup: it scans every session row. An index on `user_id` would fix it.";
const FOLLOW_UP = "The `sessions` table.";
/** A triage turn's final message: its comment, the label block, and the sign-off. */
const verdict = (comment: string, ...actions: string[]) =>
  [comment, "", "```issue-actions", ...actions, "```", "TRIAGE_COMPLETE: repo=acme/widgets triaged=1 labelled=1 commented=1"].join("\n");
const NEEDS_INFO = "Which export format, and what error do you see? With that, someone can take it.";
const READY = "That's enough to go on: the CSV export times out past 10k rows.";

/** The screener says clean; a review ask classifies REVIEW, a triage ask TRIAGE, anything else QUESTION. */
const helperLlm: HelperLlmResponder = ({ system, user }) => {
  if (/INJECTION:/.test(system)) return "INJECTION: NO\nREASON: NONE";
  const intent = /review/i.test(user) ? "REVIEW" : /triage/i.test(user) ? "TRIAGE" : "QUESTION";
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

for (const twin of twins("jira-issue-comment", issueComment)) {
  describe(`e2e: jira mention → issue-comment (${twin.engine})`, () => {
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

    it("replies to a mention on the ticket through issue-comment", async () => {
      const jira = h.jira!;
      const turn = registerScript("comment", [{ text: REPLY, usage: { input: 900, output: 60 } }]);
      const asked = jira.addHumanComment(ASKED.key, ALICE.accountId, `${MENTION} why is login slow?`);

      const res = await h.deliverJiraWebhook(
        jiraCommentCreated(ASKED.key, { id: asked.id, body: `${MENTION} why is login slow?`, author: ALICE }),
      );
      expect(res.status).toBe(200);

      const run = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "issue-comment" && ["succeeded", "failed"].includes(r.status)),
        { label: "issue-comment to finish" },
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
        { label: "the second issue-comment to finish" },
      );
      expect(run.status).toBe("succeeded");
      turn.assertConsumed();
      // The ticket as read for this mention: the earlier exchange, the bot's own reply in its thread.
      // (A script key's `calls` span every session on it, so this run's turn is the last.)
      const prompt = turn.calls.at(-1)!.prompt;
      expect(prompt).toContain("Earlier comments, oldest first:");
      expect(prompt).toContain(`Reply from You (Last Light):\n    > ${REPLY}`);
      expect(prompt).toContain("which table?");
      await eventually(
        () => expect(jira.botRepliesOn(ASKED.key).at(-1)).toEqual({ markdown: FOLLOW_UP, parentId: root }),
        "the follow-up in the same thread",
      );

      // A person's mention is a real mention node on the ticket, read back as `@<account>`.
      const history = await h.recordHistory();
      expect(history.runs.map((r) => r.workflow)).toEqual(["issue-comment", "issue-comment"]);
      expect(history.jira).toEqual([
        {
          key: ASKED.key,
          comments: [
            { from: ALICE.accountId, markdown: `@${JIRA_BOT_ACCOUNT_ID} why is login slow?` },
            { from: "bot", markdown: REPLY, inThread: 0 },
            { from: ALICE.accountId, markdown: `@${JIRA_BOT_ACCOUNT_ID} which table?`, inThread: 0 },
            { from: "bot", markdown: FOLLOW_UP, inThread: 0 },
          ],
        },
      ]);
    });

    it("names the bot by its Jira account when it suggests a command (#639)", async () => {
      const jira = h.jira!;
      // What the agent writes when it follows the skill: the command with the prompt's botMention.
      // A token for anyone else (an injected ticket could ask for one) must not notify them.
      const suggest = `To start one, comment \`${MENTION} build\` on this ticket. cc [~accountid:${ALICE.accountId}]`;
      const turn = registerScript("comment", [{ text: suggest, usage: { input: 900, output: 30 } }]);
      const asked = jira.addHumanComment(ASKED.key, ALICE.accountId, `${MENTION} how do I get you to fix it?`);
      const earlier = new Set((await h.runs()).map((r) => r.id));

      await h.deliverJiraWebhook(
        jiraCommentCreated(ASKED.key, { id: asked.id, body: `${MENTION} how do I get you to fix it?`, author: ALICE }),
      );
      const run = await h.waitForRun(
        (runs) => runs.find((r) => !earlier.has(r.id) && ["succeeded", "failed"].includes(r.status)),
        { label: "the third issue-comment to finish" },
      );
      expect(run.status).toBe("succeeded");
      turn.assertConsumed();
      // On a Jira run the bot's handle is its Jira account, as a mention token…
      expect(turn.calls.at(-1)!.prompt).toContain(`botMention: ${MENTION}`);
      // …which the ticket gets as a real mention beside the command, not the token as text.
      await eventually(() => {
        const reply = jira.botRepliesOn(ASKED.key).at(-1)!.markdown;
        expect(reply).toBe(
          `To start one, comment @${JIRA_BOT_ACCOUNT_ID} \`build\` on this ticket. cc [~accountid:${ALICE.accountId}]`,
        );
      }, "the reply naming the bot");
    });
  });
}

for (const twin of twins("jira-triage", issueTriage)) {
  describe(`e2e: jira trigger label → triage (${twin.engine})`, () => {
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

    it("triages a ticket given the trigger label: the state label and a comment, applied by the harness (#501 phase 4)", async () => {
      const jira = h.jira!;
      const turn = registerScript("triage", [{ text: verdict(NEEDS_INFO, "add-label: needs-info"), usage: { input: 1500, output: 80 } }]);

      const res = await h.deliverJiraWebhook(jiraLabelAdded(LABELLED.key, "lastlight", ALICE));
      expect(res.status).toBe(200);

      const run = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "issue-triage" && ["succeeded", "failed"].includes(r.status)),
        { label: "issue-triage to finish" },
      );
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      turn.assertConsumed();
      expect(run.triggerActorType).toBe("jira");
      // The turn reads the ticket, its type, priority and labels included.
      expect(turn.calls[0]!.prompt).toContain(LABELLED.description);
      expect(turn.calls[0]!.prompt).toContain("Type: Bug · Priority: High · Status: To Do · Labels: lastlight");

      // No comment started it, so the comment is top-level; the label is on the ticket.
      await eventually(() => expect(jira.botRepliesOn(LABELLED.key)).toEqual([{ markdown: NEEDS_INFO }]), "the triage comment");
      expect(jira.labelsOf(LABELLED.key)).toEqual(["lastlight", "needs-info"]);
    });

    it("triages again when the reporter answers in its thread, keeping the mention Jira adds", async () => {
      const jira = h.jira!;
      const turn = registerScript("triage", [
        { text: verdict(READY, "add-label: ready-for-agent", "remove-label: needs-info"), usage: { input: 1500, output: 80 } },
      ]);
      // The reply to triage's question: no "triage" in it, so only its thread makes it an answer.
      const root = jira.botComments(LABELLED.key)[0]!.id;
      const answer = `${MENTION} It's the CSV export, and it fails with a 500.`;
      const asked = jira.addHumanComment(LABELLED.key, ALICE.accountId, answer, root);
      const earlier = new Set((await h.runs()).map((r) => r.id));

      await h.deliverJiraWebhook(jiraCommentCreated(LABELLED.key, { id: asked.id, body: answer, author: ALICE }));
      const run = await h.waitForRun(
        (runs) => runs.find((r) => !earlier.has(r.id) && ["succeeded", "failed"].includes(r.status)),
        { label: "the re-triage to finish" },
      );
      expect(run.workflowName).toBe("issue-triage");
      expect(run.status).toBe("succeeded");
      turn.assertConsumed();
      // The ticket as it now stands, and the reporter's answer.
      expect(turn.calls.at(-1)!.prompt).toContain("Labels: lastlight, needs-info");
      expect(turn.calls.at(-1)!.prompt).toContain("It's the CSV export");

      await eventually(
        () => expect(jira.botRepliesOn(LABELLED.key).at(-1)).toEqual({ markdown: READY, parentId: root }),
        "the re-triage, in triage's thread",
      );
      expect(jira.labelsOf(LABELLED.key)).toEqual(["lastlight", "ready-for-agent"]);
    });

    it("triages again when a mention asks for it, replying in that mention's thread", async () => {
      const jira = h.jira!;
      const STILL_READY = "Still ready: nothing has changed since the last triage.";
      const turn = registerScript("triage", [{ text: verdict(STILL_READY), usage: { input: 1500, output: 40 } }]);
      const asked = jira.addHumanComment(LABELLED.key, ALICE.accountId, `${MENTION} please triage this again`);
      const earlier = new Set((await h.runs()).map((r) => r.id));

      await h.deliverJiraWebhook(
        jiraCommentCreated(LABELLED.key, { id: asked.id, body: `${MENTION} please triage this again`, author: ALICE }),
      );
      const run = await h.waitForRun(
        (runs) => runs.find((r) => !earlier.has(r.id) && ["succeeded", "failed"].includes(r.status)),
        { label: "the requested triage to finish" },
      );
      expect(run.workflowName).toBe("issue-triage");
      expect(run.status).toBe("succeeded");
      turn.assertConsumed();
      await eventually(
        () => expect(jira.botRepliesOn(LABELLED.key).at(-1)).toEqual({ markdown: STILL_READY, parentId: asked.id }),
        "the requested triage, in the mention's thread",
      );
      expect(jira.labelsOf(LABELLED.key)).toEqual(["lastlight", "ready-for-agent"]);

      const history = await h.recordHistory();
      expect(history.runs.map((r) => r.workflow)).toEqual(["issue-triage", "issue-triage", "issue-triage"]);
    });
  });
}

describe("e2e: jira (no run)", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness({
      scenario: "jira",
      jira: { tickets: [ASKED, LABELLED, REVIEW_ASK], allowedAccountIds: [ALICE.accountId] },
      helperLlm,
    });
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("tells the ticket a review isn't available from Jira yet, and starts no run", async () => {
    const jira = h.jira!;
    const before = (await h.runs()).length;
    const asked = jira.addHumanComment(REVIEW_ASK.key, ALICE.accountId, `${MENTION} please review the dark mode PR`);

    await h.deliverJiraWebhook(
      jiraCommentCreated(REVIEW_ASK.key, { id: asked.id, body: `${MENTION} please review the dark mode PR`, author: ALICE }),
    );

    await eventually(() => {
      const posted = jira.botRepliesOn(REVIEW_ASK.key);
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

/**
 * The Automation fallback (#501 phase 6): the flows `lastlight jira automation`
 * prints, their bodies rendered as Jira renders them, sent with the secret in
 * `X-Lastlight-Secret` instead of a signature. Past the route, they're the same
 * events as the admin webhook's.
 */
describe("e2e: jira through Automation flows (no webhook)", () => {
  const FLOWED = { key: "KAN-7", summary: "Export fails on large reports", description: "Exporting more than ~10k rows fails.", labels: ["lastlight"] };
  const ticket = { "issue.id": "10070", "issue.key": FLOWED.key, "issue.project.key": "KAN", "issue.updated": "2026-12-22T17:16:11.6+0000" };
  const by = { "initiator.accountId": ALICE.accountId, "initiator.displayName": ALICE.displayName ?? "" };
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness({ scenario: "jira-automation", jira: { tickets: [FLOWED], allowedAccountIds: [ALICE.accountId] }, helperLlm });
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("replies to a mention the comment flow sends, in the mention's thread", async () => {
    const jira = h.jira!;
    const reply = "The export streams every row into memory; paging it would fix this.";
    const turn = registerScript("comment", [{ text: reply, usage: { input: 900, output: 40 } }]);
    const asked = jira.addHumanComment(FLOWED.key, ALICE.accountId, `${MENTION} why does the export fail?`);
    const body = fillSmartValues(COMMENT_FLOW_BODY, {
      ...ticket,
      "comment.id": asked.id,
      "comment.body": `${MENTION} why does the export fail?`,
      "comment.created": "2026-12-22T17:41:33.5+0000",
      "comment.author.accountId": ALICE.accountId,
      "comment.author.displayName": ALICE.displayName ?? "",
    });

    expect((await h.deliverJiraWebhook(body, { via: "automation" })).status).toBe(200);
    const run = await h.waitForRun((runs) => runs.find((r) => r.workflowName === "issue-comment" && ["succeeded", "failed"].includes(r.status)), {
      label: "issue-comment from the comment flow",
    });
    expect(run.status).toBe("succeeded");
    turn.assertConsumed();
    await eventually(() => expect(jira.botRepliesOn(FLOWED.key).at(-1)).toEqual({ markdown: reply, parentId: asked.id }), "the reply in the mention's thread");
  });

  it("triages a ticket the label flow sends, labels as Jira displays them on create ([lastlight])", async () => {
    const jira = h.jira!;
    const turn = registerScript("triage", [{ text: verdict(NEEDS_INFO, "add-label: needs-info"), usage: { input: 1500, output: 60 } }]);
    const body = fillSmartValues(LABEL_FLOW_BODY, { ...ticket, ...by, "fieldChange.fromString": "", "fieldChange.toString": "[lastlight]" });

    expect((await h.deliverJiraWebhook(body, { via: "automation" })).status).toBe(200);
    const run = await h.waitForRun((runs) => runs.find((r) => r.workflowName === "issue-triage" && ["succeeded", "failed"].includes(r.status)), {
      label: "issue-triage from the label flow",
    });
    expect(run.status).toBe("succeeded");
    turn.assertConsumed();
    await eventually(() => expect(jira.botRepliesOn(FLOWED.key).map((c) => c.markdown)).toContain(NEEDS_INFO), "the triage on the ticket");
    expect(jira.labelsOf(FLOWED.key)).toEqual(["lastlight", "needs-info"]);

    const history = await h.recordHistory();
    expect(history.runs.map((r) => r.workflow)).toEqual(["issue-comment", "issue-triage"]);
  });

  it("refuses a flow's delivery with the wrong secret, and counts it", async () => {
    const body = fillSmartValues(LABEL_FLOW_BODY, { ...ticket, ...by, "fieldChange.toString": "[lastlight]" });
    expect((await h.deliverJiraWebhook(body, { via: "automation", secret: "not-the-webhook-secret" })).status).toBe(401);
    const health = (await h.admin.get("/jira/health")) as { signatureRejected: { count: number } };
    expect(health.signatureRejected.count).toBe(1);
  });
});
