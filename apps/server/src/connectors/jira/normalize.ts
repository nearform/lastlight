// Pure half of the Jira connector (issue #501): an admin-webhook payload in, an
// envelope (or the reason it was dropped) out. No IO — the connector does the
// HTTP, the dedup and the ticket read between the two stages.

import type { JiraProjectMapping } from "../../config/config.js";
import type { JiraTicketHandle } from "../types.js";
import { adfToMarkdown } from "../../engine/jira/adf.js";
import type { JiraComment, JiraIssue } from "../../engine/jira/client.js";
import { toTicketComments } from "../../engine/jira/ticket-context.js";

export interface JiraScreenContext {
  /** The bot's own accountId (from `myself`) — its events are dropped. */
  botAccountId: string;
  /** The bot handle, for a plain-text `@<handle>` mention. */
  botName: string;
  allowedAccountIds: string[];
  projects: Record<string, JiraProjectMapping>;
  triggerLabel: string;
}

/** A delivery that passed the cheap gates; the connector reads the ticket next. */
export interface JiraCandidate {
  type: "ticket.labeled" | "ticket.comment";
  key: string;
  accountId: string;
  displayName: string;
  /** Set for `ticket.comment`. */
  commentId?: string;
  /** The comment text with the bot mention normalised to `@<handle>`. */
  commentText?: string;
  /**
   * False for a comment that doesn't mention the bot: it only counts as the
   * answer to a pending reply gate on the ticket, which the connector checks
   * before reading the ticket (`hasPendingReplyGate`).
   */
  mentioned?: boolean;
  /** `jira:issue_created` only: the trigger label is checked on the fetched ticket. */
  needsTriggerLabel?: boolean;
}

export type Screened = { ok: true; candidate: JiraCandidate } | { ok: false; reason: string };

/**
 * The cheap gates, on the payload alone: event kind, own account, allowlist,
 * mapped project, then the trigger (a bot mention, or the trigger label added).
 * A comment that doesn't mention the bot passes marked `mentioned: false`: it
 * can only answer a pending reply gate, which the connector checks next.
 * An empty allowlist drops everything — identity fails closed.
 */
export function screenJiraDelivery(payload: unknown, ctx: JiraScreenContext): Screened {
  const p = (payload ?? {}) as RawDelivery;
  const event = p.webhookEvent;
  const key = p.issue?.key;
  if (typeof key !== "string" || !key) return drop(`no issue key on ${event ?? "delivery"}`);

  const actor = event === "comment_created" ? p.comment?.author : p.user;
  const accountId = actor?.accountId;
  if (typeof accountId !== "string" || !accountId) return drop(`no actor on ${event}`);
  if (accountId === ctx.botAccountId) return drop("own event");
  if (!ctx.allowedAccountIds.includes(accountId)) return drop("account not in allowedAccountIds");

  const project = p.issue?.fields?.project?.key ?? key.split("-")[0];
  if (!project || !Object.hasOwn(ctx.projects, project)) return drop(`unmapped project ${project}`);

  const displayName = actor?.displayName || accountId;
  const base = { key, accountId, displayName };

  switch (event) {
    case "comment_created": {
      const text = typeof p.comment?.body === "string" ? p.comment.body : "";
      const mentioned = normaliseMention(text, ctx);
      const commentId = String(p.comment?.id ?? "");
      return {
        ok: true,
        candidate:
          mentioned === null
            ? { ...base, type: "ticket.comment", commentId, commentText: text, mentioned: false }
            : { ...base, type: "ticket.comment", commentId, commentText: mentioned, mentioned: true },
      };
    }
    case "jira:issue_created":
      return { ok: true, candidate: { ...base, type: "ticket.labeled", needsTriggerLabel: true } };
    case "jira:issue_updated":
      if (!labelAdded(p.changelog, ctx.triggerLabel)) return drop(`trigger label not added (${describeLabelChange(p.changelog)})`);
      return { ok: true, candidate: { ...base, type: "ticket.labeled" } };
    default:
      return drop(`unhandled event ${event}`);
  }
}

/** The repo a ticket maps to: its first mapped component, else the project default. */
export function resolveJiraRepo(
  projects: Record<string, JiraProjectMapping>,
  key: string,
  components: string[],
): string | undefined {
  const mapping = projects[key.split("-")[0]];
  if (!mapping) return undefined;
  for (const c of components) {
    const repo = mapping.components?.[c];
    if (repo) return repo;
  }
  return mapping.repo;
}

export interface JiraEnvelopeFields {
  type: "ticket.labeled" | "ticket.comment";
  repo?: string;
  sender: string;
  title: string;
  body: string;
  labels: string[];
  jira: JiraTicketHandle;
}

/**
 * Second stage, on the fetched ticket and its latest comments (the comment
 * payload carries no labels or components). Returns null for an
 * `issue_created` that lacks the trigger label.
 */
export function buildJiraEnvelopeFields(
  candidate: JiraCandidate,
  issue: JiraIssue,
  recentComments: JiraComment[],
  opts: { siteUrl: string; projects: Record<string, JiraProjectMapping>; triggerLabel: string; botAccountId: string },
): JiraEnvelopeFields | null {
  if (candidate.needsTriggerLabel && !issue.labels.includes(opts.triggerLabel)) return null;
  const site = new URL(opts.siteUrl);
  const description = adfToMarkdown(issue.description);
  // The triggering comment is normally the newest, so it's among those read;
  // if it isn't, it's taken as a top-level comment of its own.
  const trigger = candidate.commentId ? recentComments.find((c) => c.id === candidate.commentId) : undefined;
  const threadRootId = candidate.commentId ? (trigger?.parentId ?? candidate.commentId) : undefined;
  const comments = toTicketComments(recentComments, {
    botAccountId: opts.botAccountId,
    excludeId: candidate.commentId,
  });
  return {
    type: candidate.type,
    repo: resolveJiraRepo(opts.projects, candidate.key, issue.components),
    sender: candidate.displayName,
    title: issue.summary,
    body: candidate.type === "ticket.comment" ? candidate.commentText ?? "" : description,
    labels: issue.labels,
    jira: {
      site: site.host,
      key: candidate.key,
      url: `${site.origin}/browse/${candidate.key}`,
      accountId: candidate.accountId,
      ...(candidate.commentId ? { commentId: candidate.commentId } : {}),
      ...(threadRootId ? { threadRootId } : {}),
      description,
      comments,
      ...(issue.status ? { status: issue.status } : {}),
      ...(issue.issueType ? { issueType: issue.issueType } : {}),
      ...(issue.priority ? { priority: issue.priority } : {}),
    },
  };
}

/**
 * The comment text with the bot mention rewritten to `@<handle>` (so the router
 * sees the same shape as a GitHub comment), or null when the bot isn't
 * mentioned. A delivered comment body is plain text, where a real Jira mention
 * reads `[~accountid:<id>]`; a typed `@<handle>` counts too.
 */
function normaliseMention(text: string, ctx: JiraScreenContext): string | null {
  const token = `[~accountid:${ctx.botAccountId}]`;
  if (text.includes(token)) return text.split(token).join(`@${ctx.botName}`);
  const typed = new RegExp(`@${ctx.botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  return typed.test(text) ? text : null;
}

/** The labels' change as the delivery gave it, for a drop reason: an Automation flow's body is hand-written. */
function describeLabelChange(changelog: RawDelivery["changelog"]): string {
  const items = (changelog?.items ?? []).filter((i) => i.field === "labels");
  if (items.length === 0) return "no labels change in the changelog";
  const show = (v: unknown) => (typeof v === "string" ? JSON.stringify(v.slice(0, 200)) : String(v));
  return items.map((i) => `labels ${show(i.fromString)} → ${show(Object.hasOwn(i, "toString") ? i.toString : undefined)}`).join("; ");
}

/** True when the changelog adds `label` (present after, absent before). Removal does nothing. */
function labelAdded(changelog: RawDelivery["changelog"], label: string): boolean {
  for (const item of changelog?.items ?? []) {
    if (item.field !== "labels") continue;
    // `toString` is a real changelog field — read it as an own string, or a
    // missing one would resolve to Object.prototype.toString.
    const before = words(item.fromString);
    const after = words(Object.hasOwn(item, "toString") ? item.toString : undefined);
    if (after.includes(label) && !before.includes(label)) return true;
  }
  return false;
}

/**
 * A labels changelog value as a list. The admin webhook sends the labels
 * space-separated (`bug lastlight`); an Automation flow's
 * `{{fieldChange.toString}}` renders them as displayed, `[bug, lastlight]`
 * (#501 phase 6), joined by ", ". A label can't contain a space, so each form
 * splits on what separates its labels, and a comma inside a label (`foo,bar`)
 * survives either way.
 *
 * Labels can contain brackets too, so brackets around the value don't make it
 * the displayed form on their own: `[P1] lastlight [x]` is three space-separated
 * labels. It's the displayed form only when no piece between its ", " has a
 * space in it. (A single label written with brackets, alone, reads as the
 * displayed form: the two can't be told apart.)
 */
function words(v: unknown): string[] {
  if (typeof v !== "string") return [];
  const s = v.trim();
  const inner = /^\[(.*)\]$/s.exec(s)?.[1];
  const displayed = inner?.split(/,\s+/);
  const pieces = displayed && displayed.every((l) => !/\s/.test(l.trim())) ? displayed : s.split(/\s+/);
  return pieces.map((l) => l.trim()).filter(Boolean);
}

function drop(reason: string): Screened {
  return { ok: false, reason };
}

interface RawActor {
  accountId?: string;
  displayName?: string;
}

interface RawDelivery {
  webhookEvent?: string;
  user?: RawActor;
  issue?: { key?: string; fields?: { project?: { key?: string } } };
  comment?: { id?: string | number; body?: string; author?: RawActor };
  changelog?: { items?: Array<{ field?: string; fromString?: string | null; toString?: string | null }> };
}
