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
    },
    repository: repository(r),
    sender: user(author),
    installation: { id: FAKE_INSTALLATION_ID },
    ...extra,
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
