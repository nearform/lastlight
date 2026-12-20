/**
 * Minimal GitHub webhook payloads — the fields `GitHubWebhookConnector`
 * normalises, shaped like the real deliveries. Each builder takes the harness's
 * owner/repo so a payload can never name a repo the fake was not seeded with.
 */
import { FAKE_INSTALLATION_ID } from "lastlight-shared/test-support";

export interface RepoRef {
  owner: string;
  repo: string;
}

/**
 * GitHub stamps the subject's `updated_at` on every event, so two real events
 * never carry the same bytes. The ingress drops a repeat of a signed body, so
 * the fixtures stamp one too: each payload built here is distinct.
 */
let clock = Date.parse("2026-01-01T00:00:00Z");
const updatedAt = () => new Date((clock += 1000)).toISOString();

const user = (login: string, type: "User" | "Bot" = "User") => ({ login, type, id: login.length });

const repository = ({ owner, repo }: RepoRef) => ({
  full_name: `${owner}/${repo}`,
  name: repo,
  owner: user(owner),
  default_branch: "main",
  private: false,
});

export interface IssueFields {
  number: number;
  title: string;
  body: string;
  labels?: string[];
  author?: string;
}

const issue = (r: RepoRef, i: IssueFields) => ({
  number: i.number,
  title: i.title,
  body: i.body,
  state: "open",
  labels: (i.labels ?? []).map((name) => ({ name })),
  user: user(i.author ?? "reporter"),
  author_association: "OWNER",
  html_url: `https://github.com/${r.owner}/${r.repo}/issues/${i.number}`,
  updated_at: updatedAt(),
});

/** `issues` — `opened`. */
export function issueOpened(r: RepoRef, i: IssueFields): Record<string, unknown> {
  return {
    action: "opened",
    issue: issue(r, i),
    repository: repository(r),
    sender: user(i.author ?? "reporter"),
    installation: { id: FAKE_INSTALLATION_ID },
  };
}

/** `issues` — `labeled`, by `sender` (a maintainer by default). */
export function issueLabeled(
  r: RepoRef,
  i: IssueFields,
  label: string,
  sender = "maintainer",
): Record<string, unknown> {
  const labels = [...new Set([...(i.labels ?? []), label])];
  return {
    action: "labeled",
    issue: issue(r, { ...i, labels }),
    label: { name: label },
    repository: repository(r),
    sender: user(sender),
    installation: { id: FAKE_INSTALLATION_ID },
  };
}

export interface PullFields {
  number: number;
  title: string;
  body: string;
  headRef: string;
  headSha: string;
  baseRef?: string;
  baseSha: string;
  author?: string;
}

/** `pull_request` — `opened` / `synchronize` (with `before` for the latter). */
export function pullRequest(
  r: RepoRef,
  action: "opened" | "synchronize",
  p: PullFields,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const author = p.author ?? "contributor";
  return {
    action,
    number: p.number,
    pull_request: {
      number: p.number,
      title: p.title,
      body: p.body,
      state: "open",
      draft: false,
      user: user(author),
      author_association: "MEMBER",
      head: { ref: p.headRef, sha: p.headSha, repo: repository(r) },
      base: { ref: p.baseRef ?? "main", sha: p.baseSha, repo: repository(r) },
      html_url: `https://github.com/${r.owner}/${r.repo}/pull/${p.number}`,
      labels: [],
      updated_at: updatedAt(),
    },
    repository: repository(r),
    sender: user(author),
    installation: { id: FAKE_INSTALLATION_ID },
    ...extra,
  };
}

// ── Jira (#501) ────────────────────────────────────────────────────────────
// Admin-webhook deliveries, shaped like the live Cloud captures in
// tests/connectors/jira/fixtures.ts: a `comment_created` carries a reduced
// issue field set and a plain-text comment body (a mention is
// `[~accountid:<id>]`); a label change arrives as `jira:issue_updated` with a
// changelog.

export interface JiraActor {
  accountId: string;
  displayName?: string;
}

/** A person's comment on `key`; `commentId` is the id the fake gave it. */
export function jiraCommentCreated(key: string, comment: { id: string; body: string; author: JiraActor }) {
  return {
    timestamp: Date.now(),
    webhookEvent: "comment_created",
    comment: {
      id: comment.id,
      author: { ...comment.author, accountType: "atlassian" },
      body: comment.body,
      created: new Date().toISOString(),
    },
    issue: {
      id: "10001",
      key,
      fields: { summary: "", project: { key: key.split("-")[0] }, status: { name: "To Do" } },
    },
    eventType: "primaryAction",
  };
}

/** `user` added `label` to `key` (the trigger label, for an `answer` run). */
export function jiraLabelAdded(key: string, label: string, user: JiraActor) {
  return {
    timestamp: Date.now(),
    webhookEvent: "jira:issue_updated",
    user,
    issue: { id: "10001", key, fields: { project: { key: key.split("-")[0] } } },
    changelog: { items: [{ field: "labels", fromString: "", toString: label }] },
  };
}

/**
 * `issue_comment` — `created`, by a maintainer by default. `onPull` marks the
 * issue as a pull request (GitHub delivers PR conversation comments this way).
 */
export function issueComment(
  r: RepoRef,
  i: IssueFields,
  comment: { body: string; author?: string; association?: string; onPull?: boolean },
): Record<string, unknown> {
  const author = comment.author ?? "maintainer";
  return {
    action: "created",
    issue: {
      ...issue(r, i),
      ...(comment.onPull ? { pull_request: { url: `https://api.github.com/repos/${r.owner}/${r.repo}/pulls/${i.number}` } } : {}),
    },
    comment: {
      id: 9001,
      body: comment.body,
      user: user(author),
      author_association: comment.association ?? "OWNER",
      html_url: `https://github.com/${r.owner}/${r.repo}/issues/${i.number}#issuecomment-9001`,
    },
    repository: repository(r),
    sender: user(author),
    installation: { id: FAKE_INSTALLATION_ID },
  };
}
