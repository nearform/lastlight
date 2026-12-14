/**
 * A message a run posted and may later edit or remove: the "queued" notice,
 * which admission deletes when the run starts and rewrites when it expires
 * (issue #244). It records the surface it was posted on, because it is acted
 * on through that surface's client whatever the run's poster is by then.
 */
import type { GitHubClient } from "../engine/github/github.js";
import type { JiraClient } from "../engine/jira/client.js";
import { markdownToAdf } from "../engine/jira/adf.js";

export type StoredNotice =
  | { surface: "github"; commentId: number }
  | { surface: "jira"; key: string; commentId: string };

/**
 * The notice stored on a run (`scratch.queuedAck`), if any. A bare
 * `{ commentId: number }` is a GitHub comment: the shape stored before notices
 * recorded their surface.
 */
export function readStoredNotice(raw: unknown): StoredNotice | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.surface === "jira") {
    return typeof r.key === "string" && typeof r.commentId === "string"
      ? { surface: "jira", key: r.key, commentId: r.commentId }
      : undefined;
  }
  if ((r.surface === "github" || r.surface === undefined) && typeof r.commentId === "number") {
    return { surface: "github", commentId: r.commentId };
  }
  return undefined;
}

/**
 * Edit or remove a stored notice through its surface's client. Undefined when
 * that client isn't configured (or, for GitHub, the run has no owner/repo).
 */
export function noticeActions(
  notice: StoredNotice,
  where: { owner?: string; repo?: string },
  clients: { github: GitHubClient | null; jiraClient?: JiraClient | null },
): { edit(markdown: string): Promise<void>; remove(): Promise<void> } | undefined {
  if (notice.surface === "jira") {
    const jira = clients.jiraClient;
    if (!jira) return undefined;
    return {
      edit: (markdown) => jira.updateComment(notice.key, notice.commentId, markdownToAdf(markdown)),
      remove: () => jira.deleteComment(notice.key, notice.commentId),
    };
  }
  const { github } = clients;
  const { owner, repo } = where;
  if (!github || !owner || !repo) return undefined;
  return {
    edit: (markdown) => github.updateComment(owner, repo, notice.commentId, markdown),
    remove: () => github.deleteComment(owner, repo, notice.commentId),
  };
}
