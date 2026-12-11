import { describe, it, expect } from "vitest";
import { formatTicketContext, toTicketComments, type TicketComment } from "#src/engine/jira/ticket-context.js";

const text = (t: string) => ({ type: "doc" as const, version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
const base = { key: "KAN-1", url: "https://acme.atlassian.net/browse/KAN-1", repo: "acme/web", title: "Login is slow", description: "It takes 9s." };
const c = (id: string, author: string, body: string, parentId?: string, fromBot = false): TicketComment => ({
  id,
  author,
  fromBot,
  body,
  ...(parentId ? { parentId } : {}),
});

describe("toTicketComments", () => {
  it("leaves out the triggering comment, keeps the latest ten, names the bot's and keeps the thread", () => {
    const raw = Array.from({ length: 12 }, (_, i) => ({
      id: String(i + 1),
      authorAccountId: i === 10 ? "bot-1" : "acc-1",
      authorName: i === 10 ? "Last Light" : "Ada",
      body: text(`comment ${i + 1}`),
      ...(i === 9 ? { parentId: "9" } : {}),
    }));
    const out = toTicketComments(raw, { botAccountId: "bot-1", excludeId: "12" });
    expect(out.map((x) => x.id)).toEqual(["2", "3", "4", "5", "6", "7", "8", "9", "10", "11"]);
    expect(out.find((x) => x.id === "10")).toEqual({ id: "10", parentId: "9", author: "Ada", fromBot: false, body: "comment 10" });
    expect(out.find((x) => x.id === "11")?.fromBot).toBe(true);
  });
});

describe("formatTicketContext", () => {
  it("is the header and description alone when there are no comments", () => {
    expect(formatTicketContext({ ...base, comments: [] })).toBe(
      "Jira ticket KAN-1: Login is slow\nhttps://acme.atlassian.net/browse/KAN-1\nRepo: acme/web\n\nIt takes 9s.",
    );
  });

  it("puts each reply under the comment that started its thread, and names the bot as you", () => {
    const out = formatTicketContext({
      ...base,
      comments: [
        c("1", "Grace", "Only on staging?"),
        c("2", "Ada", "Unrelated note."),
        c("3", "Last Light", "Looks like the session lookup.", "1", true),
        c("4", "Grace", "That would explain it.", "1"),
      ],
    });
    expect(out).toContain(
      "Earlier comments, oldest first:\n\n" +
        "Grace:\nOnly on staging?\n\n" +
        "    Reply from You (Last Light):\n    Looks like the session lookup.\n\n" +
        "    Reply from Grace:\n    That would explain it.\n\n" +
        "Ada:\nUnrelated note.",
    );
  });

  it("says so when a reply's thread started before the window", () => {
    const out = formatTicketContext({ ...base, comments: [c("9", "Ada", "Still happening.", "1")] });
    expect(out).toContain("Ada (replying in an earlier thread):\nStill happening.");
  });
});
