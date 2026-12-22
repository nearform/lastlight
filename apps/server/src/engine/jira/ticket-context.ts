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
  /** The author's Jira account id: what the rendered context names them by. */
  accountId?: string;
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
      ...(c.authorAccountId ? { accountId: c.authorAccountId } : {}),
      fromBot: c.authorAccountId === opts.botAccountId,
      body: adfToMarkdown(c.body),
    }));
}

/**
 * The ticket as text: header, description, then the comments with each reply
 * under the comment that started its thread. A reply whose thread started
 * before the window says so, rather than reading as a fresh remark.
 *
 * Only the harness writes a line that starts at the margin. Each author is
 * named from the account id (`You (Last Light)` only when the id is the bot's,
 * checked in {@link toTicketComments}), never from a display name, and every
 * line of the description and of each comment body is quoted (`> `), so no
 * comment can render as the bot's own turn or as another thread's header.
 */
export function formatTicketContext(t: {
  key: string;
  url: string;
  repo: string;
  title: string;
  description: string;
  comments: TicketComment[];
  /** The ticket's fields, shown on one line when present (#501 phase 4: triage reads them). */
  issueType?: string;
  priority?: string;
  status?: string;
  labels?: readonly string[];
}): string {
  const who = (c: TicketComment) => (c.fromBot ? "You (Last Light)" : `Jira user ${accountLabel(c.accountId)}`);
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
    const thread = [`${header}\n${quote(c.body)}`];
    for (const r of replies.get(c.id) ?? []) {
      thread.push(indent(`Reply from ${who(r)}:\n${quote(r.body)}`));
    }
    blocks.push(thread.join("\n\n"));
  }
  const description = t.description.trim();
  const title = t.title.replace(/[\r\n]+/g, " ").trim();
  const fields = [
    t.issueType && `Type: ${t.issueType}`,
    t.priority && `Priority: ${t.priority}`,
    t.status && `Status: ${t.status}`,
    `Labels: ${t.labels?.length ? t.labels.join(", ") : "(none)"}`,
  ]
    .filter(Boolean)
    .join(" · ")
    .replace(/[\r\n]+/g, " ");
  return (
    `Jira ticket ${t.key}${title ? `: ${title}` : ""}\n${t.url}\nRepo: ${t.repo}\n${fields}` +
    (description ? `\n\n${quote(description)}` : "") +
    (blocks.length ? `\n\nEarlier comments, oldest first:\n\n${blocks.join("\n\n")}` : "")
  );
}

/** A Jira account id as printed: its own characters only, else `(unknown account)`. */
function accountLabel(accountId: string | undefined): string {
  return accountId && /^[A-Za-z0-9:_-]{1,128}$/.test(accountId) ? accountId : "(unknown account)";
}

/** Every line of untrusted text behind `> `, so none starts at the margin. */
function quote(text: string): string {
  return text
    .trim()
    .split(/\r?\n|\r|\u2028|\u2029/)
    .map((line) => `> ${line}`)
    .join("\n");
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `    ${line}` : line))
    .join("\n");
}
