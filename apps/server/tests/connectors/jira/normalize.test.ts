import { describe, it, expect } from "vitest";
import {
  buildJiraEnvelopeFields,
  resolveJiraRepo,
  screenJiraDelivery,
  type JiraCandidate,
  type JiraScreenContext,
} from "#src/connectors/jira/normalize.js";
import type { JiraComment, JiraIssue } from "#src/engine/jira/client.js";
import { ALICE, BOT, MALLORY, commentCreated, issueCreated, issueUpdated } from "./fixtures.js";

const ctx: JiraScreenContext = {
  botAccountId: BOT,
  botName: "last-light",
  allowedAccountIds: [ALICE],
  projects: { KAN: { repo: "acme/api", components: { Web: "acme/web" } } },
  triggerLabel: "lastlight",
};

function reason(payload: unknown, c = ctx): string {
  const r = screenJiraDelivery(payload, c);
  if (r.ok) throw new Error("expected a drop");
  return r.reason;
}

describe("screenJiraDelivery — comments", () => {
  it("takes a real mention and rewrites it to @<handle>", () => {
    const r = screenJiraDelivery(commentCreated({ body: `[~accountid:${BOT}] what does auth do?` }), ctx);
    expect(r).toEqual({
      ok: true,
      candidate: {
        type: "ticket.comment",
        key: "KAN-1",
        accountId: ALICE,
        displayName: "Alice Example",
        commentId: "10100",
        commentText: "@last-light what does auth do?",
        mentioned: true,
      },
    });
  });

  it("takes a typed @<handle>, case-insensitively", () => {
    const r = screenJiraDelivery(commentCreated({ body: "@Last-Light explain this" }), ctx);
    expect(r.ok && r.candidate.commentText).toBe("@Last-Light explain this");
  });

  it("passes a comment that doesn't mention the bot on, marked, as it may answer a waiting question", () => {
    for (const body of ["looks good to me", "@last-lightning hi"]) {
      const r = screenJiraDelivery(commentCreated({ body }), ctx);
      expect(r).toMatchObject({ ok: true, candidate: { type: "ticket.comment", commentText: body, mentioned: false } });
    }
  });

  it("drops the bot's own comment before anything else", () => {
    expect(reason(commentCreated({ body: "@last-light hi", author: BOT }))).toBe("own event");
  });

  it("drops a non-allowlisted author, and everyone when the allowlist is empty", () => {
    expect(reason(commentCreated({ body: "@last-light hi", author: MALLORY }))).toMatch(/allowedAccountIds/);
    expect(reason(commentCreated({ body: "@last-light hi" }), { ...ctx, allowedAccountIds: [] })).toMatch(
      /allowedAccountIds/,
    );
  });

  it("drops an unmapped project", () => {
    expect(reason(commentCreated({ body: "@last-light hi", key: "SEC-1" }))).toBe("unmapped project SEC");
  });
});

describe("screenJiraDelivery — the trigger label", () => {
  it("fires when the changelog adds the label", () => {
    const r = screenJiraDelivery(issueUpdated({ from: "bug", to: "bug lastlight" }), ctx);
    expect(r.ok && r.candidate.type).toBe("ticket.labeled");
  });

  it("ignores removing it, keeping it, and other fields", () => {
    expect(reason(issueUpdated({ from: "lastlight", to: "" }))).toMatch(/not added/);
    expect(reason(issueUpdated({ from: "lastlight", to: "lastlight bug" }))).toMatch(/not added/);
    expect(reason(issueUpdated({ from: "a", to: "lastlight", field: "summary" }))).toMatch(/not added/);
  });

  it("reads an Automation flow's labels as displayed, `[a, b]` (#501 phase 6)", () => {
    // As KAN-14's flow sent them: created with the label.
    expect(screenJiraDelivery(issueUpdated({ from: "", to: "[lastlight]" }), ctx).ok).toBe(true);
    expect(screenJiraDelivery(issueUpdated({ from: "[bug]", to: "[bug, lastlight]" }), ctx).ok).toBe(true);
    expect(reason(issueUpdated({ from: "[lastlight]", to: "[lastlight, bug]" }))).toMatch(/not added/);
    // A near-miss isn't the label.
    expect(reason(issueUpdated({ from: "", to: "[lastlight-ish]" }))).toMatch(/not added/);
  });

  it("reads space-separated labels that start and end with bracketed ones as space-separated", () => {
    // The admin webhook's form, labels with brackets at both ends: not the displayed [a, b] list.
    expect(screenJiraDelivery(issueUpdated({ from: "[P1] [x]", to: "[P1] lastlight [x]" }), ctx).ok).toBe(true);
    expect(reason(issueUpdated({ from: "[P1] lastlight [x]", to: "[P1] lastlight [x] bug" }))).toMatch(/not added/);
    // And the displayed forms still read as lists.
    expect(screenJiraDelivery(issueUpdated({ from: "[bug]", to: "[bug, lastlight]" }), ctx).ok).toBe(true);
    expect(screenJiraDelivery(issueUpdated({ from: "", to: "[lastlight]" }), ctx).ok).toBe(true);
  });

  it("keeps a comma inside a label in either form: only the displayed form's ', ' separates", () => {
    const comma = { ...ctx, triggerLabel: "foo,bar" };
    expect(screenJiraDelivery(issueUpdated({ from: "", to: "bug foo,bar" }), comma).ok).toBe(true);
    expect(screenJiraDelivery(issueUpdated({ from: "", to: "[bug, foo,bar]" }), comma).ok).toBe(true);
    expect(screenJiraDelivery(issueUpdated({ from: "", to: "[foo, bar]" }), comma).ok).toBe(false);
  });

  it("says what labels change it saw when it drops one", () => {
    expect(reason(issueUpdated({ from: "", to: "[other]" }))).toBe('trigger label not added (labels "" → "[other]")');
    expect(reason(issueUpdated({ from: "a", to: "b", field: "summary" }))).toBe("trigger label not added (no labels change in the changelog)");
  });

  it("doesn't mistake a missing toString for Object.prototype.toString", () => {
    const p = issueUpdated({ from: "", to: "" });
    Reflect.deleteProperty((p.changelog as { items: object[] }).items[0], "toString");
    expect(reason(p)).toMatch(/not added/);
  });

  it("defers an issue_created's label check to the fetched ticket", () => {
    const r = screenJiraDelivery(issueCreated(), ctx);
    expect(r.ok && r.candidate.needsTriggerLabel).toBe(true);
  });

  it("gates label events on the actor, too", () => {
    expect(reason(issueUpdated({ from: "", to: "lastlight", user: MALLORY }))).toMatch(/allowedAccountIds/);
  });

  it("drops other events", () => {
    expect(reason({ webhookEvent: "jira:issue_deleted", user: { accountId: ALICE }, issue: { key: "KAN-1" } })).toMatch(
      /unhandled event/,
    );
  });
});

describe("resolveJiraRepo", () => {
  it("prefers a mapped component, else the project default", () => {
    expect(resolveJiraRepo(ctx.projects, "KAN-1", ["Other", "Web"])).toBe("acme/web");
    expect(resolveJiraRepo(ctx.projects, "KAN-1", ["Other"])).toBe("acme/api");
    expect(resolveJiraRepo(ctx.projects, "SEC-1", [])).toBeUndefined();
  });
});

describe("buildJiraEnvelopeFields", () => {
  const issue: JiraIssue = {
    key: "KAN-1",
    summary: "Login is slow",
    description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "It takes 9s." }] }] },
    labels: ["lastlight"],
    components: ["Web"],
    status: "To Do",
    issueType: "Bug",
    priority: "High",
  };
  const opts = { siteUrl: "https://acme.atlassian.net", projects: ctx.projects, triggerLabel: "lastlight", botAccountId: "bot-1" };
  const labeled: JiraCandidate = { type: "ticket.labeled", key: "KAN-1", accountId: ALICE, displayName: "Alice" };

  it("builds a labeled ticket from the description, with the ticket handle", () => {
    expect(buildJiraEnvelopeFields(labeled, issue, [], opts)).toEqual({
      type: "ticket.labeled",
      repo: "acme/web",
      sender: "Alice",
      title: "Login is slow",
      body: "It takes 9s.",
      labels: ["lastlight"],
      jira: {
        site: "acme.atlassian.net",
        key: "KAN-1",
        url: "https://acme.atlassian.net/browse/KAN-1",
        accountId: ALICE,
        description: "It takes 9s.",
        comments: [],
        status: "To Do",
        issueType: "Bug",
        priority: "High",
      },
    });
  });

  it("uses the comment text for a comment", () => {
    const c: JiraCandidate = { ...labeled, type: "ticket.comment", commentId: "7", commentText: "@last-light hi" };
    const f = buildJiraEnvelopeFields(c, issue, [], opts)!;
    expect(f.body).toBe("@last-light hi");
    expect(f.jira.commentId).toBe("7");
    // The ticket's own text still travels, for a reply that needs it.
    expect(f.jira.description).toBe("It takes 9s.");
  });

  it("carries the latest comments, oldest first, without the triggering one, marking the bot's", () => {
    const text = (t: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
    const comments = Array.from({ length: 12 }, (_, i) => ({
      id: String(i + 1),
      authorAccountId: i === 10 ? "bot-1" : ALICE,
      authorName: i === 10 ? "Last Light" : "Alice",
      body: text(`comment ${i + 1}`),
    })) as JiraComment[];
    const c: JiraCandidate = { ...labeled, type: "ticket.comment", commentId: "12", commentText: "@last-light hi" };
    const f = buildJiraEnvelopeFields(c, issue, comments, opts)!;
    expect(f.jira.comments.map((x) => x.body)).toEqual(
      Array.from({ length: 10 }, (_, i) => `comment ${i + 2}`),
    );
    expect(f.jira.comments.at(-1)).toEqual({ id: "11", author: "Last Light", accountId: "bot-1", fromBot: true, body: "comment 11" });
    expect(f.jira.comments[0]).toEqual({ id: "2", author: "Alice", accountId: ALICE, fromBot: false, body: "comment 2" });
  });

  it("puts a reply in the triggering comment's thread: its own for a top-level comment, its root's for a reply", () => {
    const text = (t: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
    const c: JiraCandidate = { ...labeled, type: "ticket.comment", commentId: "12", commentText: "@last-light hi" };
    const topLevel = [{ id: "12", authorAccountId: ALICE, body: text("hi") }] as JiraComment[];
    expect(buildJiraEnvelopeFields(c, issue, topLevel, opts)!.jira.threadRootId).toBe("12");
    const inThread = [
      { id: "10", authorAccountId: "bot-1", body: text("earlier reply") },
      { id: "12", parentId: "10", authorAccountId: ALICE, body: text("hi") },
    ] as JiraComment[];
    expect(buildJiraEnvelopeFields(c, issue, inThread, opts)!.jira.threadRootId).toBe("10");
    // Not among those read: taken as top-level.
    expect(buildJiraEnvelopeFields(c, issue, [], opts)!.jira.threadRootId).toBe("12");
    // A label has no comment, so no thread.
    expect(buildJiraEnvelopeFields(labeled, issue, [], opts)!.jira.threadRootId).toBeUndefined();
  });

  it("drops an issue created without the trigger label", () => {
    const c = { ...labeled, needsTriggerLabel: true };
    expect(buildJiraEnvelopeFields(c, issue, [], opts)).not.toBeNull();
    expect(buildJiraEnvelopeFields(c, { ...issue, labels: [] }, [], opts)).toBeNull();
  });
});
