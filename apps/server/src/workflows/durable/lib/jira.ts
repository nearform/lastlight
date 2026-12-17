/**
 * What a port needs to behave right on a run started from a Jira ticket
 * (#501, phase 2b): its GitHub access, and posting a result on the ticket.
 */
import type { GitAccessProfile } from "lastlight-workflow-engine";
import type { AppEffect, Json, WorkflowContext } from "lastlight-workflow-engine/durable";
import type { JiraClient } from "../../../engine/jira/client.js";
import { markdownToAdf } from "../../../engine/jira/adf.js";
import { parseJiraTrigger } from "../../../notify/run-subject.js";
import type { StateDb } from "../../../state/db.js";
import { logger } from "../../../logging/logger.js";

const log = logger("jira");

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
 * The app effects a Jira run's ports call. {@link JIRA_POST_EFFECT} posts
 * `args.markdown` as a top-level comment on the run's ticket (outside its
 * thread: a deliverable, such as an exploration's spec) and answers with a
 * link to it (`?focusedCommentId=`). Best effort, as every Jira post: a
 * failure is an answer, not a throw, so the port can say so.
 *
 * Idempotent across a retried attempt (an app effect's rule): the posted
 * comment's id is kept on the run (`scratch.jiraPosts[step]`), and a second
 * call for the same step answers with it rather than posting again.
 */
export function jiraEffects(deps: { client: JiraClient | null | undefined; db: StateDb }): Record<string, AppEffect> {
  return {
    [JIRA_POST_EFFECT]: async ({ runId, step, args }) => (await postTopLevel(deps, runId, step, args)) as unknown as Json,
  };
}

async function postTopLevel(
  deps: { client: JiraClient | null | undefined; db: StateDb },
  runId: string,
  step: string,
  args: Json,
): Promise<JiraPostResult> {
  const markdown = typeof (args as { markdown?: unknown })?.markdown === "string" ? (args as { markdown: string }).markdown : "";
  const run = await deps.db.runs.getRun(runId);
  const ticket = run ? parseJiraTrigger(run.triggerId) : undefined;
  if (!ticket || !deps.client) return { ok: false, error: "no Jira ticket or client for this run" };
  const url = (id: string) => `https://${ticket.site}/browse/${ticket.key}?focusedCommentId=${id}`;
  const earlier = (run?.scratch as { jiraPosts?: Record<string, string> } | undefined)?.jiraPosts ?? {};
  if (earlier[step]) return { ok: true, commentId: earlier[step]!, url: url(earlier[step]!) };
  if (!markdown.trim()) return { ok: false, error: "nothing to post" };
  let id: string;
  try {
    id = await deps.client.addComment(ticket.key, markdownToAdf(markdown));
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  // The comment is on the ticket now, so this answers ok whatever the record
  // does. The record only guards a retry after a crash between the post and
  // the engine recording this step; failing to write it is worth a warning,
  // not a failed publish.
  try {
    await deps.db.runs.mergeScratch(runId, { jiraPosts: { ...earlier, [step]: id } });
  } catch (err) {
    log.warn("Posted on the Jira ticket but couldn't record it on the run", { runId, step, commentId: id, err });
  }
  return { ok: true, commentId: id, url: url(id) };
}
