/**
 * What a port needs to behave right on a run started from a Jira ticket
 * (#501, phase 2b): its GitHub access, and posting a result on the ticket.
 */
import type { GitAccessProfile } from "lastlight-workflow-engine";
import type { AppEffect, Json, WorkflowContext } from "lastlight-workflow-engine/durable";
import type { JiraClient } from "../../../engine/jira/client.js";
import { adfToMarkdown, markdownToAdf, restrictMentions, type AdfDoc } from "../../../engine/jira/adf.js";
import { parseJiraTrigger } from "../../../notify/run-subject.js";
import { notifierHandleSaver } from "../../../notify/transport-for.js";
import type { StateDb } from "../../../state/db.js";
import { logger } from "../../../logging/logger.js";

const log = logger("jira");

/** How far back the post looks for its own earlier copy: a duplicate is only possible straight after one. */
const RECENT_COMMENTS = 20;

/** Whether the run was started from a Jira ticket (its frozen `triggerId`). */
export function isJiraRun(vars: Record<string, Json>): boolean {
  return typeof vars.triggerId === "string" && vars.triggerId.startsWith("jira:");
}

/**
 * A step's GitHub access: what it needs on GitHub (`write`), but only `read`
 * on a Jira run, whose results go to the ticket through the harness, so its
 * agent can't write to GitHub at all. A step's access can only lower the
 * workflow's policy, so `write` is at most that.
 */
export function githubAccess(ctx: Pick<WorkflowContext, "vars">, write: GitAccessProfile): GitAccessProfile {
  return isJiraRun(ctx.vars) ? "read" : write;
}

/** The app effect that posts a result on the run's ticket, top-level. */
export const JIRA_POST_EFFECT = "jira:post-top-level";

/** What {@link JIRA_POST_EFFECT} answers: where the comment landed, or why it didn't. */
export type JiraPostResult = { ok: true; commentId: string; url: string } | { ok: false; error: string };

/**
 * The app effect that applies a triage verdict to the run's ticket (#501
 * phase 4): labels added and removed, then one comment, in the thread of the
 * mention that started the run, else top-level. The Jira counterpart of
 * `ISSUE_ACTIONS_EFFECT`, without closing (a Jira close is a per-project
 * workflow transition).
 */
export const JIRA_TICKET_ACTIONS_EFFECT = "jira:ticket-actions";

/**
 * The labels a turn may add to or remove from a ticket: the canonical triage
 * state labels, and no others. Not the trigger label (adding it would run
 * triage again) and no category labels (the ticket's issue type is its
 * category). Jira labels drive nothing else in Last Light, so there is no
 * stage or hold label to protect beyond that.
 */
export const JIRA_TRIAGE_LABELS: readonly string[] = ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human", "wontfix", "duplicate"];

/** What {@link JIRA_TICKET_ACTIONS_EFFECT} answers: what it applied (and refused), or why it stopped. */
export type JiraTicketActionsResult =
  | { ok: true; applied: string[]; refused?: string[] }
  | { ok: false; error: string; applied: string[]; refused?: string[] };

/**
 * The app effects a Jira run's ports call. {@link JIRA_POST_EFFECT} posts
 * `args.markdown` as a top-level comment on the run's ticket (outside its
 * thread: a deliverable, such as an exploration's spec) and answers with a
 * link to it (`?focusedCommentId=`). Best effort, as every Jira post: a
 * failure is an answer, not a throw, so the port can say so.
 *
 * Idempotent (an app effect's rule), as pr-review's `publishReviewPost` is:
 * before posting it reads the ticket's latest comments and adopts the bot's
 * own top-level comment with the same text posted since this run started (as
 * the review publish is keyed to its run's head), so a retry after a crash
 * that landed the post doesn't post it twice, while an earlier exploration's
 * identical spec is never taken for this run's; and a post that errors is checked
 * the same way before it counts as failed (an error is not proof nothing
 * landed). One read per post; the bot's account is looked up only when a
 * matching comment turns up.
 */
export function jiraEffects(deps: { client: JiraClient | null | undefined; db: StateDb }): Record<string, AppEffect> {
  return {
    [JIRA_POST_EFFECT]: async ({ runId, args }) => {
      const markdown = typeof (args as { markdown?: unknown })?.markdown === "string" ? (args as { markdown: string }).markdown : "";
      return (await postOnTicket(deps, runId, markdown)) as unknown as Json;
    },
    [JIRA_TICKET_ACTIONS_EFFECT]: async ({ runId, input, args }) => {
      const result = await applyTicketActions(deps, runId, input.vars, args);
      if (!result.ok) log.warn("Could not apply the turn's actions to the Jira ticket", { runId, error: result.error, applied: result.applied });
      return result as unknown as Json;
    },
  };
}

async function applyTicketActions(
  deps: { client: JiraClient | null | undefined; db: StateDb },
  runId: string,
  vars: Record<string, Json>,
  args: Json,
): Promise<JiraTicketActionsResult> {
  const applied: string[] = [];
  const a = (args ?? {}) as { addLabels?: unknown; removeLabels?: unknown; comment?: unknown };
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((l): l is string => typeof l === "string") : []);
  const allowed = (l: string) => JIRA_TRIAGE_LABELS.includes(l.toLowerCase());
  const add = list(a.addLabels).filter(allowed).map((l) => l.toLowerCase());
  const remove = list(a.removeLabels).filter(allowed).map((l) => l.toLowerCase()).filter((l) => !add.includes(l));
  const refused = [...list(a.addLabels).filter((l) => !allowed(l)).map((l) => `+${l}`), ...list(a.removeLabels).filter((l) => !allowed(l)).map((l) => `-${l}`)];
  if (refused.length) log.warn("Refused labels a turn asked for on a Jira ticket", { runId, refused });
  const withRefused = refused.length ? { refused } : {};
  const run = await deps.db.runs.getRun(runId);
  const ticket = run ? parseJiraTrigger(run.triggerId) : undefined;
  if (!ticket || !deps.client) return { ok: false, error: "no Jira ticket or client for this run", applied, ...withRefused };
  try {
    if (add.length || remove.length) {
      await deps.client.editLabels(ticket.key, { add, remove });
      applied.push(...add.map((l) => `+${l}`), ...remove.map((l) => `-${l}`));
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), applied, ...withRefused };
  }
  const comment = typeof a.comment === "string" ? a.comment : "";
  if (comment.trim()) {
    const jira = vars.jira as { threadRootId?: unknown } | undefined;
    const thread = typeof jira?.threadRootId === "string" ? jira.threadRootId : undefined;
    const posted = await postOnTicket(deps, runId, comment, thread);
    if (!posted.ok) return { ok: false, error: posted.error, applied, ...withRefused };
    applied.push("comment");
    // A top-level comment roots the run's thread, as a label-started run's
    // first post does (`jiraThreadRootOf`): a reply there is an answer to it.
    if (!thread) await notifierHandleSaver(deps.db, runId, log).save({ jiraThreadRootId: posted.commentId });
  }
  return { ok: true, applied, ...withRefused };
}

/**
 * Post `markdown` on the run's ticket, in the thread `parentId` roots or else
 * top-level, once: a copy this run already landed is adopted, not posted again.
 */
async function postOnTicket(
  deps: { client: JiraClient | null | undefined; db: StateDb },
  runId: string,
  markdown: string,
  parentId?: string,
): Promise<JiraPostResult> {
  const run = await deps.db.runs.getRun(runId);
  const ticket = run ? parseJiraTrigger(run.triggerId) : undefined;
  const client = deps.client;
  if (!ticket || !client) return { ok: false, error: "no Jira ticket or client for this run" };
  if (!markdown.trim()) return { ok: false, error: "nothing to post" };
  const posted = (id: string): JiraPostResult => ({
    ok: true,
    commentId: id,
    url: `https://${ticket.site}/browse/${ticket.key}?focusedCommentId=${id}`,
  });
  const body = markdownToAdf(markdown);

  // This run's own earlier attempt can only have posted since the run started.
  const since = Date.parse(run!.startedAt);
  const landed = await alreadyPosted(client, ticket.key, body, since, parentId).catch((err: unknown) => {
    // Can't tell, so post: a rare duplicate beats a spec that never lands.
    log.warn("Couldn't check the ticket for an earlier post; posting", { runId, key: ticket.key, err });
    return undefined;
  });
  if (landed) {
    log.info("Not posting on the Jira ticket — this text is already there", { runId, key: ticket.key, commentId: landed });
    return posted(landed);
  }
  try {
    return posted(await (parentId ? client.addComment(ticket.key, body, { parentId }) : client.addComment(ticket.key, body)));
  } catch (err) {
    const after = await alreadyPosted(client, ticket.key, body, since, parentId).catch(() => undefined);
    if (after) {
      log.warn("Jira post errored but the comment landed", { runId, key: ticket.key, commentId: after, err });
      return posted(after);
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * A comment as markdown, with every mention as its `[~accountid:…]` token. What
 * Jira stores differs from what was sent in exactly that (#639): it fills in a
 * mention's name, and the client sends any mention but the bot's own as the
 * token in text. Both forms read the same here.
 */
function comparable(doc: AdfDoc): string {
  return adfToMarkdown(restrictMentions(doc, NO_MENTIONS));
}
const NO_MENTIONS: ReadonlySet<string> = new Set();

/**
 * The id of the bot's own comment with this text, in the thread `parentId`
 * roots (top-level when there's none), posted at or after `since` (the run's
 * start), among the ticket's latest, if there is one. A post aimed at a
 * thread may also have landed top-level: `addComment` posts there when Jira
 * refuses the thread, so a top-level copy counts too.
 * Compared as markdown, since Jira may hand back the document reshaped; the
 * bot's account is fetched only for a match.
 */
async function alreadyPosted(client: JiraClient, key: string, body: AdfDoc, since: number, parentId?: string): Promise<string | undefined> {
  const text = comparable(body);
  const same = (await client.getRecentComments(key, RECENT_COMMENTS)).filter(
    (c) =>
      (c.parentId === parentId || (parentId !== undefined && c.parentId === undefined)) &&
      c.created !== undefined &&
      Date.parse(c.created) >= since &&
      comparable(c.body) === text,
  );
  if (same.length === 0) return undefined;
  const bot = (await client.myself()).accountId;
  return same.reverse().find((c) => c.authorAccountId === bot)?.id;
}
