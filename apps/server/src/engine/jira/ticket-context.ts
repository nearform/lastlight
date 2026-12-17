/**
 * A Jira ticket as a run reads it (#501, phase 1c): its summary, description
 * and latest comments, as text. The run gets no Jira tools, so this is all it
 * knows of the ticket. Built when the connector reads the ticket for an event;
 * the router passes it as the run's `body`, frozen at dispatch, so a queued,
 * parked or retried run reads the same text.
 */
import { adfToMarkdown } from "./adf.js";
import type { JiraComment } from "./client.js";

/** How many of the ticket's latest comments a run sees. */
export const JIRA_CONTEXT_COMMENTS = 10;

export interface TicketComment {
  id: string;
  /** The thread's first comment, when this is a reply. */
  parentId?: string;
  author: string;
  fromBot: boolean;
  body: string;
}

/**
 * The comments a run sees: oldest first, the triggering comment left out (it
 * travels as the run's `commentBody`), the latest `JIRA_CONTEXT_COMMENTS`.
 */
export function toTicketComments(
  raw: JiraComment[],
  opts: { botAccountId: string; excludeId?: string },
): TicketComment[] {
  return raw
    .filter((c) => c.id !== opts.excludeId)
    .slice(-JIRA_CONTEXT_COMMENTS)
    .map((c) => ({
      id: c.id,
      ...(c.parentId ? { parentId: c.parentId } : {}),
      author: c.authorName || c.authorAccountId || "unknown",
      fromBot: c.authorAccountId === opts.botAccountId,
      body: adfToMarkdown(c.body),
    }));
}

/**
 * The ticket as text: header, description, then the comments with each reply
 * under the comment that started its thread. A reply whose thread started
 * before the window says so, rather than reading as a fresh remark.
 */
export function formatTicketContext(t: {
  key: string;
  url: string;
  repo: string;
  title: string;
  description: string;
  comments: TicketComment[];
}): string {
  const who = (c: TicketComment) => (c.fromBot ? "You (Last Light)" : c.author);
  const inWindow = new Set(t.comments.map((c) => c.id));
  const replies = new Map<string, TicketComment[]>();
  for (const c of t.comments) {
    if (c.parentId && inWindow.has(c.parentId)) {
      replies.set(c.parentId, [...(replies.get(c.parentId) ?? []), c]);
    }
  }
  const blocks: string[] = [];
  for (const c of t.comments) {
    if (c.parentId && inWindow.has(c.parentId)) continue; // rendered under its thread
    const header = c.parentId ? `${who(c)} (replying in an earlier thread):` : `${who(c)}:`;
    const thread = [`${header}\n${c.body.trim()}`];
    for (const r of replies.get(c.id) ?? []) {
      thread.push(indent(`Reply from ${who(r)}:\n${r.body.trim()}`));
    }
    blocks.push(thread.join("\n\n"));
  }
  const description = t.description.trim();
  return (
    `Jira ticket ${t.key}${t.title ? `: ${t.title}` : ""}\n${t.url}\nRepo: ${t.repo}` +
    (description ? `\n\n${description}` : "") +
    (blocks.length ? `\n\nEarlier comments, oldest first:\n\n${blocks.join("\n\n")}` : "")
  );
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `    ${line}` : line))
    .join("\n");
}
