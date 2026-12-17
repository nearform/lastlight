/**
 * Jira binding for a run's output (#501 plan §7).
 *
 * - `note()` posts a new comment on the ticket, the markdown converted to ADF:
 *   in the triggering comment's thread when a comment started the run.
 * - `publish()` is the run's checklist: one comment, posted the first time (in
 *   the same thread) and edited in place after that. Jira emails watchers about
 *   an edit, unlike GitHub, so every edit asks Jira not to (`notifyUsers:
 *   false`, falling back to a normal edit if Jira refuses).
 * - `publishFinal()` is the checklist's last edit, done or failed, with the
 *   completion line: a normal edit, so watchers get one email carrying the
 *   finished checklist. That is why there is no separate completion message
 *   (`terminalPing` is false, as for GitHub).
 *
 * The checklist comment's id is saved on the run (`scratch.notifier`), so a
 * restarted run edits the same comment rather than posting a second.
 *
 * A run with no thread (started by the trigger label) gets one: with
 * `adoptThreadRoot`, its first post (the checklist comment, normally) becomes
 * the thread root, saved on the run, and every later post replies under it.
 */
import type { JiraClient } from "../../engine/jira/client.js";
import { markdownToAdf } from "../../engine/jira/adf.js";
import type { NotifierState, NotifierTransport, ProgressModel } from "../types.js";

export interface JiraTransportDeps {
  client: JiraClient;
  /** The ticket key, e.g. `KAN-1`. */
  key: string;
  /** The thread to reply in (its root comment's id); absent ⇒ top-level comments. */
  threadRootId?: string;
  /** The checklist comment of a resumed run, if it already posted one. */
  commentId?: string;
  /** Persist the checklist comment's id the first time it's posted (so a resume re-attaches). */
  save?: (patch: Pick<NotifierState, "jiraKey" | "jiraCommentId" | "jiraThreadRootId">) => void;
  /** With no `threadRootId`, make the first post the thread root (a label-started run's checklist). */
  adoptThreadRoot?: boolean;
}

export class JiraTransport implements NotifierTransport {
  /** No completion ping: the checklist's final edit notifies instead. */
  readonly terminalPing = false;
  private commentId?: string;
  private threadRootId?: string;

  constructor(private readonly deps: JiraTransportDeps) {
    this.commentId = deps.commentId;
    this.threadRootId = deps.threadRootId;
  }

  async publish(markdown: string, _model?: ProgressModel): Promise<void> {
    await this.edit(markdown, false);
  }

  async publishFinal(markdown: string, _model?: ProgressModel): Promise<void> {
    await this.edit(markdown, true);
  }

  /** Post one comment; returns its id. */
  async note(markdown: string): Promise<string> {
    const { client, key } = this.deps;
    const id = await client.addComment(key, markdownToAdf(markdown), { parentId: this.threadRootId });
    if (this.deps.adoptThreadRoot && this.threadRootId === undefined) {
      this.threadRootId = id;
      this.deps.save?.({ jiraThreadRootId: id });
    }
    return id;
  }

  /** The checklist comment: posted the first time, then edited (notifying watchers only when asked). */
  private async edit(markdown: string, notifyUsers: boolean): Promise<void> {
    const { client, key } = this.deps;
    if (this.commentId !== undefined) {
      await client.updateComment(key, this.commentId, markdownToAdf(markdown), { notifyUsers });
      return;
    }
    const id = await this.note(markdown);
    this.commentId = id;
    this.deps.save?.({ jiraKey: key, jiraCommentId: id });
  }
}
