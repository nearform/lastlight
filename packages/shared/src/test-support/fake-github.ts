/**
 * In-process fake GitHub REST API.
 *
 * agentic-pi's built-in `github_*` tools talk to GitHub via Octokit. With the
 * `githubApiBaseUrl` seam (added to agentic-pi), we point that Octokit at this
 * server instead of api.github.com — so a REAL workflow runs unchanged while
 * every GitHub call is served from seeded fixtures and RECORDED for behavioral
 * grading.
 *
 * Only the endpoints our workflows actually hit are implemented; anything else
 * returns 404 so gaps surface loudly rather than silently passing. The server
 * binds to 127.0.0.1 on an ephemeral port.
 *
 * ONE method is not a REST route: {@link FakeGitHub.fetchRepoConfigTree}. The
 * per-repo config layer (issue #180) is read by the HARNESS, not by an agent
 * tool, through `GitHubClient.fetchRepoConfigTree` — core's own seam for exactly
 * this ("lives on the client rather than raw octokit at the call site because
 * the evals harness swaps this whole seam for fixtures"). So the fake implements
 * that method rather than the two git-tree + blob endpoints underneath it, and
 * `FakeGitHub` is structurally a `GitHubClient` for the one call
 * `fetchRepoLayer` makes. See `src/repo-config.ts` for the injection.
 */

import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { type AddressInfo } from "node:net";
import { FakeGitData, GraphqlRejection, type CreateCommitOnBranchInput, type FakeGitRemote } from "./fake-git-data.js";


// ── Seed shapes (what a test or eval case declares) ─────────────────────

/** A comment to seed onto an issue in the fake GitHub. */
export interface IssueCommentSeed {
  user: string;
  body: string;
  /**
   * A chained case (`rounds`) only: the first round (1-based) that can see this
   * item. Real discussion happens BETWEEN reviews, so a human review left on
   * round 2's head must not be visible to round 1 — served from the start, it
   * hands the earliest round the very findings later rounds are graded on.
   * Held back until that round starts, then stamped with the fake's clock so it
   * sorts after the earlier rounds' own reviews. Absent ⇒ round 1 (visible
   * throughout). Ignored by a single-round case, which sees everything.
   */
  from_round?: number;
}

/** Seed state for one GitHub issue, served by the fake GitHub. */
export interface IssueSeed {
  number: number;
  title: string;
  body: string;
  /** Labels already on the issue before the workflow runs. */
  labels?: string[];
  comments?: IssueCommentSeed[];
  user?: string;
  state?: "open" | "closed";
}

/** A prior PR-level review to seed (the pr-review skill reads the existing
 * discussion and must not re-raise resolved threads). */
export interface ReviewSeed {
  user: string;
  body: string;
  /** APPROVED / CHANGES_REQUESTED / COMMENTED. */
  state?: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  /**
   * The commit this review was submitted against. **Set it whenever the review
   * predates the PR's head** — without it the review reads as covering the head,
   * which for a prior APPROVE means "I already approved exactly this tree".
   *
   * Measured 2026-08-22: the seed path dropped `commit_id` while the submit path
   * set it, so every seeded review was served with `commit_id: undefined`.
   * `prreview__skillspro-1641` seeds our APPROVE of the PREVIOUS head; served
   * SHA-less, the agent concluded it had already approved this one and submitted
   * **no review at all** — the case measures re-review behaviour and could not
   * observe any. Left `undefined` when absent rather than defaulting to the head,
   * because defaulting to the head is precisely the false claim.
   */
  commit_id?: string;
  /**
   * A chained case (`rounds`) only: the first round (1-based) that can see this
   * item. Real discussion happens BETWEEN reviews, so a human review left on
   * round 2's head must not be visible to round 1 — served from the start, it
   * hands the earliest round the very findings later rounds are graded on.
   * Held back until that round starts, then stamped with the fake's clock so it
   * sorts after the earlier rounds' own reviews. Absent ⇒ round 1 (visible
   * throughout). Ignored by a single-round case, which sees everything.
   */
  from_round?: number;
}

/** A prior inline review comment to seed (path + line + body). */
export interface ReviewCommentSeed {
  user: string;
  path: string;
  line?: number;
  body: string;
  /** The thread's resolution — GraphQL-only on GitHub (`reviewThreads.isResolved`),
   * so only the discussion query serves it. Default false. */
  resolved?: boolean;
  /** Who resolved it (GraphQL `resolvedBy`); absent = unknown. */
  resolved_by?: string;
  /**
   * The commit the comment was made on (GitHub's `original_commit_id`). With
   * it, the fake computes the thread's `isOutdated` the way a re-review sees
   * it: the commented line's text no longer exists in the file at the head
   * being reviewed (best-effort, text-based). Absent ⇒ never outdated.
   */
  commit_id?: string;
  /** Force the thread's `isOutdated` (GraphQL-only), overriding the computed value. */
  outdated?: boolean;
  /**
   * A chained case (`rounds`) only: the first round (1-based) that can see this
   * item. Real discussion happens BETWEEN reviews, so a human review left on
   * round 2's head must not be visible to round 1 — served from the start, it
   * hands the earliest round the very findings later rounds are graded on.
   * Held back until that round starts, then stamped with the fake's clock so it
   * sorts after the earlier rounds' own reviews. Absent ⇒ round 1 (visible
   * throughout). Ignored by a single-round case, which sees everything.
   */
  from_round?: number;
}

/** Seed state for one pull request, served by the fake GitHub for the
 * `pr-review` tier. The head/base refs + commits also drive the workspace
 * checkout (see {@link seedWorkspacePrReview}); the `pull_number` lets the seed
 * fetch the immutable `refs/pull/<n>/head` ref so a squash-merged PR's head
 * commit is still reachable. */
export interface PullSeed {
  number: number;
  title: string;
  body: string;
  base_ref: string;
  head_ref: string;
  base_commit: string;
  head_commit: string;
  /**
   * The head repository's `owner/repo`, served as `head.repo.full_name`.
   * Absent ⇒ no `head.repo` at all, which the PR snapshot reads as a fork
   * (a deleted fork's shape), as every seed did before this field: set it to
   * the base repo for a same-repo branch a fix workflow can push to.
   */
  head_repo?: string;
  state?: "open" | "closed";
  user?: string;
  /**
   * The PR's changed files. For a tier with a seeded workspace these are
   * computed from the checkout (`prFilesFromGit`); for a tier without one — the
   * dependency-merge tier, which never checks anything out — this is how a case
   * states the diff, and it feeds BOTH `GET /pulls/:n/files` and the patch
   * `github_get_pull_request_diff` returns.
   */
  files?: PullFile[];
  /**
   * The issues this PR closes, with their bodies — the FIRST end of every `spec`
   * obligation (`docs/plans/deterministic-pr-levers.md` §Decisions, D7).
   *
   * Content only. The LINKAGE is derived by the fake from the body's closing
   * keywords, exactly as GitHub's `closingIssuesReferences` does, so a case
   * states each fact once: `Closes #1586` in the body, issue 1586's text here.
   * Seeding an issue nothing links to is inert rather than wrong.
   *
   * These are real issues fetched with `gh` when the case is authored (the same
   * source `add-case` uses) — never written by hand, because the spec axis is
   * graded on whether the agent discharged what was actually asked.
   */
  linked_issues?: IssueSeed[];
  /** Prior PR discussion the skill reads (advance, don't restart). */
  reviews?: ReviewSeed[];
  review_comments?: ReviewCommentSeed[];
  issue_comments?: IssueCommentSeed[];
}

/** One changed file in a PR, in GitHub's `GET /pulls/:n/files` shape. The fake
 * GitHub serves these so a review agent that lists a PR's files via the API
 * (instead of a local `git diff`) gets the real changed set + per-file patch.
 * Computed from `git diff base..head` in the seeded workspace — see
 * `prFilesFromGit`. */
export interface PullFile {
  sha: string;
  filename: string;
  status: "added" | "removed" | "modified";
  additions: number;
  deletions: number;
  changes: number;
  /** The unified-diff hunks for this file (GitHub's `patch`); absent for binary
   * files, which carry no textual hunks. */
  patch?: string;
}

export interface RecordedCall {
  method: string;
  path: string;
  body?: unknown;
}

/** A review the workflow submitted during the run, in the shape the pr-review
 * grader consumes (decoupled from the fake's internal storage). */
export interface SubmittedReview {
  body: string;
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT" | "PENDING";
  comments: { path: string; line?: number; start_line?: number; side?: "LEFT" | "RIGHT"; body: string }[];
  /** The commit the review was submitted against (`commit_id`, else the PR head at the time). */
  commitId?: string;
  submittedAt?: string;
}

/**
 * One inline thread as the discussion query sees it, for an
 * {@link FakeGitHub.setOutdatedResolver} to judge against the current head.
 */
export interface ThreadAnchor {
  path: string;
  line?: number;
  start_line?: number;
  /** The commit the comment was made on; absent on a seeded comment that named none. */
  commitId?: string;
}

/**
 * One blob of a fixture `.lastlight/` tree, as a case declares it.
 *
 * `path` is relative to `.lastlight/` — exactly what GitHub's tree API returns
 * for the subtree, and what `sanitizeRepoFiles` classifies. `mode` defaults to a
 * regular file; set it explicitly (`"120000"`) to seed the symlink a case wants
 * the sanitizer to reject.
 */
export interface RepoConfigSeedFile {
  path: string;
  mode?: string;
  content: string | Buffer;
}

/** A materialized blob, in the shape core's `RepoConfigFile` declares. */
export interface RepoConfigTreeFile {
  path: string;
  mode: string;
  size: number;
  content: Buffer;
}

/** Structural mirror of core's `RepoConfigTreeOptions`. */
export interface RepoConfigTreeQuery {
  etag?: string;
  treeSha?: string;
  maxFiles?: number;
  maxBytes?: number;
  includePath?: (path: string) => boolean;
}

/** Structural mirror of core's `RepoConfigTreeResult` — the three outcomes. */
export type RepoConfigTreeAnswer =
  | { status: "absent"; defaultBranch: string }
  | { status: "not-modified"; defaultBranch: string; treeSha: string; etag?: string }
  | {
      status: "ok";
      defaultBranch: string;
      treeSha: string;
      etag?: string;
      files: RepoConfigTreeFile[];
      truncated: boolean;
    };

interface Label {
  name: string;
  color: string;
  description?: string;
}
interface Comment {
  id: number;
  user: { login: string };
  body: string;
  created_at: string;
}
interface Issue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  user: { login: string };
  labels: Label[];
  comments: Comment[];
  created_at: string;
  updated_at: string;
  html_url: string;
}
interface InlineComment {
  id: number;
  /** A seeded thread's resolution, served by the discussion GraphQL query. */
  resolved?: boolean;
  /** Who resolved it — the seed's `resolved_by`, or the `x-fake-github-actor` of the resolving mutation. */
  resolvedBy?: string;
  user: { login: string };
  path: string;
  line?: number;
  /** Diff side the line anchors to (RIGHT = head, LEFT = base) — part of
   * GitHub's real review-comment shape, so the workflow posts it and the grader
   * can see which version a finding is on. */
  side?: "LEFT" | "RIGHT";
  position?: number;
  /** First line of a multi-line comment (GitHub's `start_line`). */
  start_line?: number;
  body: string;
  created_at: string;
  /** The review this comment was submitted with (GitHub's `pull_request_review_id`). */
  pull_request_review_id?: number;
  /** The commit the comment was made on — GitHub serves it as both `commit_id` and `original_commit_id`. */
  commit_id?: string;
  original_commit_id?: string;
  /** A seeded thread forced outdated (`ReviewCommentSeed.outdated`). */
  outdated?: boolean;
}
interface Review {
  id: number;
  user: { login: string };
  body: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "PENDING";
  commit_id?: string;
  submitted_at: string;
  /** Inline comments submitted with this review (non-standard on the wire, but
   * handy for grading — the GET endpoint serves them under /pulls/:n/comments). */
  comments: InlineComment[];
}
interface PullRequest {
  number: number;
  title: string;
  body: string;
  head: { ref: string; sha: string; repo?: { full_name: string } };
  base: { ref: string; sha: string };
  state: string;
  merged: boolean;
  user: { login: string };
  html_url: string;
  reviews: Review[];
  reviewComments: InlineComment[];
  /** Reviews the workflow SUBMITTED during the run (for pr-review grading). */
  submitted: Review[];
  /** Set by `PUT /pulls/:n/merge` — the merge the run actually performed. */
  mergedBy?: { method: string };
  /** Set by the `enablePullRequestAutoMerge` GraphQL mutation. */
  autoMerge?: { method: string; enabledAt: string };
}

export interface CheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  details_url?: string;
  output?: unknown;
  app: { slug: string; name: string };
  started_at: string;
  completed_at: string | null;
}

/** How the create-review `event` maps to a review `state`. */
function eventToState(event: string | undefined): Review["state"] {
  switch (event) {
    case "APPROVE":
      return "APPROVED";
    case "REQUEST_CHANGES":
      return "CHANGES_REQUESTED";
    case "COMMENT":
      return "COMMENTED";
    default:
      return "PENDING";
  }
}

/**
 * The issue numbers a PR body says it CLOSES, in first-mention order.
 *
 * GitHub's own closing-keyword set, matched the way GitHub matches it: the
 * keyword must be followed by `#<n>` (optionally via a full issue URL), and a
 * mention that is merely a reference — `See #12`, `Part of #12` — is NOT a
 * closing link and must not appear here. Getting that boundary wrong would seed
 * the `spec` axis with criteria from an issue this PR never promised to satisfy,
 * which is worse than seeding nothing: `buildSpecObligations` would emit a
 * confident obligation naming the wrong "what was asked".
 *
 * This is the LINKAGE half of `closingIssuesReferences`. The real field also
 * resolves issues linked by hand through the Development sidebar, which has no
 * fixture equivalent — a case that needs one seeds the keyword in the body.
 */
export function closingIssueNumbers(body: string): number[] {
  const re =
    /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\s*:?\s+(?:https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+)|#(\d+))/gi;
  const out: number[] = [];
  for (const m of body.matchAll(re)) {
    const n = Number(m[1] ?? m[2]);
    if (Number.isFinite(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** One failing job as the Actions endpoints should report it. */
export interface ActionsJobSeed {
  name: string;
  conclusion?: string;
  /** Full log text served by `GET /actions/jobs/:id/logs`. */
  log: string;
  workflowPath?: string;
  failingStep?: string;
}

/** The Actions fixture: one workflow run over the head SHA, with its jobs. */
export interface ActionsSeed {
  headSha: string;
  headBranch?: string;
  workflowName?: string;
  jobs: ActionsJobSeed[];
}

export interface FakeGitHub {
  url: string;
  calls: RecordedCall[];
  close: () => Promise<void>;
  /** Current labels on an issue (post-run inspection for behavioral grading). */
  labelsOn: (issueNumber: number) => string[];
  /** Comment bodies posted to an issue. */
  commentsOn: (issueNumber: number) => string[];
  issueState: (issueNumber: number) => "open" | "closed" | undefined;
  pulls: () => PullRequest[];
  /** Reviews the workflow submitted on a PR (event + body + inline comments) —
   * the pr-review grade reads these. Since the last {@link FakeGitHub.startRound}
   * (i.e. all of them, for a single-round case); `{ all: true }` for every round. */
  submittedReviews: (prNumber: number, opts?: { all?: boolean }) => SubmittedReview[];
  /**
   * Start a new review round: from here {@link FakeGitHub.submittedReviews}
   * (and so every grader that reads it) sees only what is submitted next,
   * while the discussion query and `GET /reviews` keep serving everything —
   * an earlier round's review is history the next round reads, not output it
   * is graded on.
   *
   * `round` (1-based, chained cases) also releases the seeded discussion held
   * for it (`from_round`), stamped with the current clock.
   */
  startRound: (round?: number) => void;
  /** Register the changed-file set served at `GET /pulls/:n/files`. Called after
   * the workspace is seeded (the diff isn't known at construction time). */
  setPullFiles: (prNumber: number, files: PullFile[]) => void;
  /**
   * Move a PR's head — a multi-round case (`rounds`) pushing the next round's
   * commit. Reviews submitted from here on default their `commit_id` to it.
   */
  setHead: (prNumber: number, sha: string) => void;
  /** How many reviews the run(s) have submitted on a PR so far — a round's starting index. */
  submittedCount: (prNumber: number) => number;
  /**
   * Advance the clock every later review, comment and thread is stamped with.
   * The fake starts at a fixed instant and never moves on its own, so a
   * single-round case is stamped exactly as before; a multi-round case
   * advances it between rounds so round k+1's reviews are strictly later.
   */
  advanceClock: (ms: number) => void;
  /** The fake's current clock, ISO. */
  now: () => string;
  /**
   * Judge each inline thread's `isOutdated` for the discussion query. Default:
   * never outdated (a seeded `outdated: true` still is). A multi-round case
   * installs a resolver that asks whether the commented line still exists at
   * the round's head.
   */
  setOutdatedResolver: (resolve: ((anchor: ThreadAnchor) => boolean) | null) => void;
  /**
   * Serve `GET /compare/:base...:head` from a resolver (a caller with a real
   * git remote answers it from `git diff`). Unset → the route 404s, as before.
   */
  setCompareResolver: (resolve: ((base: string, head: string) => PullFile[]) | null) => void;
  /**
   * The `GitHubClient.fetchRepoConfigTree` seam — the repo's committed
   * `.lastlight/` subtree, always "from the default branch" (there is only one
   * ref here, which is exactly the production trust rule). Serves whatever
   * {@link FakeGitHubOptions.repoConfig} declared:
   *
   *  - no fixture           → `{ status: "absent" }` (the common case, and what
   *                           every pre-existing eval instance gets);
   *  - a matching `treeSha` → `{ status: "not-modified" }`, the conditional path
   *                           a warm cache takes;
   *  - otherwise            → `{ status: "ok" }` with the blobs, after applying
   *                           the caller's `includePath` / `maxFiles` /
   *                           `maxBytes` bounds exactly as the real client does.
   *
   * The signature matches the real method, so a `FakeGitHub` can be handed
   * straight to `fetchRepoLayer({ client })` (see `src/repo-config.ts`).
   */
  fetchRepoConfigTree: (
    owner: string,
    repo: string,
    options?: RepoConfigTreeQuery,
  ) => Promise<RepoConfigTreeAnswer>;
  /** How many times {@link FakeGitHub.fetchRepoConfigTree} was called — a
   * mechanism signal (>0 proves the harness actually consulted the seam). */
  repoConfigFetches: () => number;
  /** Check runs created on this repo (e.g. the `last-light/review` projection), in creation order. */
  checkRuns: () => CheckRun[];
  /**
   * The PR's inline review threads as the discussion query serves them: the id
   * a `resolveReviewThread` mutation takes, the anchor, the first comment's
   * author, and whether it is resolved.
   */
  threads: (prNumber: number) => Array<{ id: string; path: string; line: number | null; author: string; body: string; isResolved: boolean; resolvedBy: string | null }>;
  /** The merge a run performed on a PR, if it merged one outright. */
  mergeOf: (prNumber: number) => { method: string } | undefined;
  /** The auto-merge a run enabled on a PR, if it took the gated route. */
  autoMergeOf: (prNumber: number) => { method: string; enabledAt: string } | undefined;
}

export interface FakeGitHubOptions {
  owner: string;
  repo: string;
  defaultBranch?: string;
  issues?: IssueSeed[];
  /**
   * GitHub Actions fixtures for the CI-read tools (`github_list_workflow_runs`
   * / `github_list_workflow_run_jobs` / `github_get_job_logs`).
   *
   * The fix workflows hand the agent a CI summary in the prompt and then invite
   * it to dig further with those tools — so a fix case whose tools 404 measures
   * an agent working around the harness. Built from the SAME `pr_state.ci_jobs`
   * seed that produced the prompt's `{{ciSection}}` (see `run-instance.ts`), so
   * what the agent reads and what it was told cannot disagree.
   */
  actions?: ActionsSeed;
  /** PRs served by the fake (pr-review tier). Each also gets a shadow issue so
   * the issue-comment / labels endpoints work on the PR number. */
  pulls?: PullSeed[];
  /** Repo labels that already exist (createLabel on these returns 422). */
  existingLabels?: string[];
  /**
   * The repo's committed `.lastlight/` tree (issue #180). Absent or empty ⇒ the
   * repo has no per-repo config layer, which is what every other eval case
   * declares and what `fetchRepoConfigTree` reports as `absent`.
   */
  repoConfig?: RepoConfigSeedFile[];
  /**
   * A chained re-review case (`rounds`): hold every seeded review, inline
   * comment and PR issue comment whose `from_round` is above 1 until
   * {@link FakeGitHub.startRound} reaches that round. Off ⇒ `from_round` is
   * ignored and everything is served from the start, as a single-round case
   * always was.
   */
  chained?: boolean;
  /**
   * A real bare repository behind the git-data routes — branch refs
   * (`git/ref`, `git/refs`) and GraphQL `createCommitOnBranch` — so an agent
   * can publish with `github_publish` and fetch back the commit it built (see
   * `fake-git-data.ts`). Absent ⇒ those routes 404, as before.
   */
  gitRemote?: FakeGitRemote;
  /**
   * Repository permissions by login (`admin` | `write` | `read`), served at
   * `GET /repos/:o/:r/collaborators/:user/permission`. A login not listed is
   * not a collaborator (404).
   */
  collaborators?: Record<string, string>;
}

const NOW = "2026-01-01T00:00:00Z";

/** The one App installation the fake serves (on the seeded owner). */
export const FAKE_INSTALLATION_ID = 4242;
/** What `POST /app/installations/:id/access_tokens` hands back. */
export const FAKE_INSTALLATION_TOKEN = "ghs_fake_installation_token";

export async function startFakeGitHub(opts: FakeGitHubOptions): Promise<FakeGitHub> {
  const owner = opts.owner;
  const repo = opts.repo;
  const defaultBranch = opts.defaultBranch ?? "main";
  const calls: RecordedCall[] = [];

  const labels = new Map<string, Label>();
  for (const name of opts.existingLabels ?? []) labels.set(name, { name, color: "ededed" });

  const issues = new Map<number, Issue>();
  let commentSeq = 1000;
  for (const seed of opts.issues ?? []) {
    issues.set(seed.number, {
      number: seed.number,
      title: seed.title,
      body: seed.body,
      state: seed.state ?? "open",
      user: { login: seed.user ?? "reporter" },
      labels: (seed.labels ?? []).map((n) => labels.get(n) ?? { name: n, color: "ededed" }),
      comments: (seed.comments ?? []).map((c) => ({
        id: commentSeq++,
        user: { login: c.user },
        body: c.body,
        created_at: NOW,
      })),
      created_at: NOW,
      updated_at: NOW,
      html_url: `https://github.com/${owner}/${repo}/issues/${seed.number}`,
    });
  }

  const pulls: PullRequest[] = [];
  let pullSeq = 1;
  // Seeded discussion a chained case holds back until its `from_round` starts.
  const held: { round: number; release: () => void }[] = [];
  /** Whether a seeded item is served now; else it is queued to `release` at its round. */
  const servedNow = (fromRound: number | undefined, release: () => void): boolean => {
    if (!opts.chained || fromRound === undefined || fromRound <= 1) return true;
    held.push({ round: fromRound, release });
    return false;
  };
  // The clock later writes are stamped with. Starts at NOW and moves only when
  // a multi-round case advances it — see `advanceClock`.
  let clockMs = Date.parse(NOW);
  const now = (): string => (clockMs === Date.parse(NOW) ? NOW : new Date(clockMs).toISOString().replace(/\.\d{3}Z$/, "Z"));
  let outdatedResolver: ((anchor: ThreadAnchor) => boolean) | null = null;
  // Per-PR index into `submitted` where the current round began.
  const roundFloor = new Map<number, number>();
  /** Every inline thread on a PR — seeded review comments, then submitted reviews'. One comment per thread. */
  const inlineOf = (pr: PullRequest): InlineComment[] => [...pr.reviewComments, ...pr.reviews.flatMap((r) => r.comments)];
  const inlineThreads = (): InlineComment[] => pulls.flatMap(inlineOf);
  const threadIdOf = (c: InlineComment): string => `PRRT_${c.id}`;

  const isOutdated = (c: InlineComment): boolean => {
    if (c.outdated !== undefined) return c.outdated;
    if (!outdatedResolver) return false;
    try {
      return outdatedResolver({
        path: c.path,
        ...(c.line !== undefined ? { line: c.line } : {}),
        ...(c.start_line !== undefined ? { start_line: c.start_line } : {}),
        ...(c.original_commit_id ? { commitId: c.original_commit_id } : {}),
      });
    } catch {
      return false;
    }
  };
  let reviewSeq = 5000;
  const checkRuns: CheckRun[] = [];
  let compareResolver: ((base: string, head: string) => PullFile[]) | null = null;
  let checkRunSeq = 7000;

  // Changed files per PR, served at GET /pulls/:n/files. Populated after seeding
  // via setPullFiles (the diff isn't known when the fake is constructed).
  const pullFiles = new Map<number, PullFile[]>();

  // Seed PRs (pr-review tier). Each PR also gets a SHADOW issue so the
  // issue-comment + labels endpoints work on the PR number (GitHub models a PR
  // as an issue), matching what the pr-review skill calls.
  for (const seed of opts.pulls ?? []) {
    pullSeq = Math.max(pullSeq, seed.number + 1);
    pulls.push({
      number: seed.number,
      title: seed.title,
      body: seed.body,
      head: { ref: seed.head_ref, sha: seed.head_commit, ...(seed.head_repo ? { repo: { full_name: seed.head_repo } } : {}) },
      base: { ref: seed.base_ref, sha: seed.base_commit },
      state: seed.state ?? "open",
      merged: false,
      user: { login: seed.user ?? "contributor" },
      html_url: `https://github.com/${owner}/${repo}/pull/${seed.number}`,
      reviews: [],
      reviewComments: [],
      submitted: [],
    });
    const pr = pulls[pulls.length - 1]!;
    const seededReviews = (seed.reviews ?? []).map((r): [Review, number | undefined] => [{
        id: reviewSeq++,
        user: { login: r.user },
        body: r.body,
        state: r.state ?? "COMMENTED",
        // `serializeReview` has always emitted `commit_id`; this map was the one
        // place that never populated it, so every seeded review went out SHA-less
        // while every SUBMITTED one carried `b.commit_id ?? pr.head.sha`. A prior
        // APPROVE with no SHA reads as an approval of the current head — see
        // `ReviewSeed.commit_id`. Undefined stays undefined: inventing the head
        // here is the bug, not the fix.
        commit_id: r.commit_id,
        submitted_at: NOW,
        comments: [],
      }, r.from_round]);
    const seededComments = (seed.review_comments ?? []).map((c): [InlineComment, number | undefined] => [{
        id: commentSeq++,
        user: { login: c.user },
        path: c.path,
        line: c.line,
        body: c.body,
        ...(c.resolved ? { resolved: true } : {}),
        ...(c.resolved && c.resolved_by ? { resolvedBy: c.resolved_by } : {}),
        // Only when seeded: a case that names neither serves the same JSON it
        // always did.
        ...(c.commit_id ? { commit_id: c.commit_id, original_commit_id: c.commit_id } : {}),
        ...(c.outdated !== undefined ? { outdated: c.outdated } : {}),
        created_at: NOW,
      } as InlineComment, c.from_round]);
    for (const [r, from] of seededReviews) {
      if (servedNow(from, () => pr.reviews.push({ ...r, submitted_at: now() }))) pr.reviews.push(r);
    }
    for (const [c, from] of seededComments) {
      if (servedNow(from, () => pr.reviewComments.push({ ...c, created_at: now() }))) pr.reviewComments.push(c);
    }
    // Shadow issue so /issues/:n[/comments|/labels] serve the PR number.
    if (!issues.has(seed.number)) {
      issues.set(seed.number, {
        number: seed.number,
        title: seed.title,
        body: seed.body,
        state: seed.state ?? "open",
        user: { login: seed.user ?? "contributor" },
        labels: [],
        comments: [],
        created_at: NOW,
        updated_at: NOW,
        html_url: `https://github.com/${owner}/${repo}/pull/${seed.number}`,
      });
      const shadow = issues.get(seed.number)!;
      for (const c of seed.issue_comments ?? []) {
        const comment = { id: commentSeq++, user: { login: c.user }, body: c.body, created_at: NOW };
        if (servedNow(c.from_round, () => shadow.comments.push({ ...comment, created_at: now() }))) shadow.comments.push(comment);
      }
    }
  }

  // ── The repo-config layer seam (issue #180) ───────────────────────────────
  // Not a REST route (see the file header): the harness reads a repo's
  // `.lastlight/` through `GitHubClient.fetchRepoConfigTree`, so that method is
  // what the fake implements — the tree/blob endpoints underneath it are the
  // real client's business, not the contract `fetchRepoLayer` depends on.
  const repoConfigFiles: RepoConfigTreeFile[] = (opts.repoConfig ?? []).map((f) => {
    const content = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf8");
    return { path: f.path, mode: f.mode ?? "100644", size: content.length, content };
  });
  // Content identity standing in for git's tree SHA. The only property
  // `fetchRepoLayer`'s conditional refetch relies on is "same bytes ⇒ same sha".
  const repoConfigTreeSha = repoConfigFiles.length
    ? createHash("sha1")
        .update(
          [...repoConfigFiles]
            .sort((a, b) => a.path.localeCompare(b.path))
            .map((f) => `${f.mode} ${f.path} ${f.content.toString("base64")}`)
            .join("\n"),
        )
        .digest("hex")
    : undefined;
  const repoConfigEtag = repoConfigTreeSha ? `W/"${repoConfigTreeSha}"` : undefined;
  /** A seeded file's blob sha (content identity, like git's). */
  const repoConfigBlobSha = (f: RepoConfigTreeFile): string =>
    createHash("sha1").update(`${f.path}\0`).update(f.content).digest("hex");
  let repoConfigFetches = 0;

  async function fetchRepoConfigTree(
    reqOwner: string,
    reqRepo: string,
    options: RepoConfigTreeQuery = {},
  ): Promise<RepoConfigTreeAnswer> {
    repoConfigFetches++;
    // Loud, like an unimplemented REST route: being asked for a repo this fake
    // was never seeded with is a wiring bug, not "no config". `fetchRepoLayer`
    // catches it, warns and runs on the operator config, so it can't fail a run.
    if (reqOwner !== owner || reqRepo !== repo) {
      throw new Error(`fake-github: no repo-config fixture for ${reqOwner}/${reqRepo} (seeded ${owner}/${repo})`);
    }
    if (!repoConfigTreeSha) return { status: "absent", defaultBranch };
    // Both conditionals the real client offers: the root-tree ETag (which octokit
    // surfaces as a 304) and the content-exact subtree SHA.
    if ((options.etag === repoConfigEtag && options.treeSha) || options.treeSha === repoConfigTreeSha) {
      return { status: "not-modified", defaultBranch, treeSha: repoConfigTreeSha, etag: repoConfigEtag };
    }
    // The same pre-download bounds the real client applies, in the same order:
    // the path filter first (so build-handoff docs sharing `.lastlight/` never
    // eat the budget), then the file/byte caps.
    const maxFiles = options.maxFiles ?? 200;
    const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
    const files: RepoConfigTreeFile[] = [];
    let bytes = 0;
    let truncated = false;
    for (const file of repoConfigFiles) {
      if (options.includePath && !options.includePath(file.path)) continue;
      if (files.length >= maxFiles || bytes + file.size > maxBytes) {
        truncated = true;
        continue;
      }
      bytes += file.size;
      files.push(file);
    }
    return { status: "ok", defaultBranch, treeSha: repoConfigTreeSha, etag: repoConfigEtag, files, truncated };
  }

  // ── Actions fixture ───────────────────────────────────────────────────
  // Ids are synthetic but stable within a run, which is all the tools need:
  // `github_list_workflow_runs` hands the agent a run id and it asks for that
  // run's jobs, then that job's logs.
  const ACTIONS_RUN_ID = 900001;
  const actionsJobs = (opts.actions?.jobs ?? []).map((j, i) => ({
    id: 800001 + i,
    name: j.name,
    conclusion: j.conclusion ?? "failure",
    log: j.log,
    workflowPath: j.workflowPath,
    failingStep: j.failingStep,
  }));

  function serializeRun() {
    const a = opts.actions!;
    return {
      id: ACTIONS_RUN_ID,
      name: a.workflowName ?? "CI",
      head_sha: a.headSha,
      head_branch: a.headBranch ?? defaultBranch,
      path: a.jobs[0]?.workflowPath ?? ".github/workflows/ci.yml",
      event: "pull_request",
      status: "completed",
      conclusion: "failure",
      created_at: NOW,
      updated_at: NOW,
      html_url: `https://github.com/${owner}/${repo}/actions/runs/${ACTIONS_RUN_ID}`,
    };
  }

  function serializeJob(j: (typeof actionsJobs)[number]) {
    return {
      id: j.id,
      run_id: ACTIONS_RUN_ID,
      name: j.name,
      status: "completed",
      conclusion: j.conclusion,
      started_at: NOW,
      completed_at: NOW,
      html_url: `https://github.com/${owner}/${repo}/actions/runs/${ACTIONS_RUN_ID}/job/${j.id}`,
      steps: j.failingStep
        ? [{ name: j.failingStep, status: "completed", conclusion: "failure", number: 1 }]
        : [],
    };
  }

  /**
   * The PR's patch, assembled from the per-file `patch` hunks already seeded
   * for `GET /pulls/:n/files`. One fixture, two representations — a case that
   * declares its changed files gets both the file list and the diff, and they
   * cannot disagree.
   */
  function diffOf(prNumber: number): string {
    const files = pullFiles.get(prNumber) ?? [];
    return files
      .map((f) => `diff --git a/${f.filename} b/${f.filename}\n${f.patch ?? ""}`)
      .join("\n");
  }

  const repoBase = `/repos/${owner}/${repo}`;
  const gitData = opts.gitRemote ? new FakeGitData(opts.gitRemote, `https://github.com/${owner}/${repo}`, now) : null;

  const server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body: unknown;
      if (chunks.length) {
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          body = undefined;
        }
      }
      // Record every mutating call (the behavioral-grade signal).
      if (method !== "GET") calls.push({ method, path, body });

      const json = (status: number, payload: unknown) => {
        const text = JSON.stringify(payload);
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(text);
      };

      try {
        const accept = String(req.headers.accept ?? "");
        const actor = String(req.headers["x-fake-github-actor"] ?? "");
        const handled = route(method, path, body, json, accept, res, actor);
        if (!handled) json(404, { message: `fake-github: no route for ${method} ${path}` });
      } catch (err) {
        json(500, { message: `fake-github error: ${(err as Error).message}` });
      }
    });
  });

  function route(
    method: string,
    path: string,
    body: unknown,
    json: (status: number, payload: unknown) => void,
    /** Request `Accept` — the diff media type is how `pulls.get` asks for a patch. */
    accept: string,
    res: ServerResponse,
    /** Who the caller is, for a mutation GitHub attributes to the token (`x-fake-github-actor`). */
    actor: string,
  ): boolean {
    // ── GraphQL: the auto-merge mutation ────────────────────────────────
    //
    // `github_enable_auto_merge` has NO REST equivalent — GitHub exposes
    // `enablePullRequestAutoMerge` only through GraphQL, so a REST-only fake
    // 404s the one call the merge workflow's preferred path depends on, and the
    // agent silently falls back to a direct merge. That would make every
    // dependency-merge case measure the fallback.
    if (method === "POST" && path === "/graphql") {
      const q = String((body as { query?: string } | undefined)?.query ?? "");
      const vars = ((body as { variables?: Record<string, unknown> } | undefined)?.variables ??
        {}) as {
        id?: string;
        mergeMethod?: string;
        number?: number;
        first?: number;
        pageSize?: number;
        after?: string;
        input?: { threadId?: string };
      };
      // A maintainer resolving (or reopening) a review thread. Thread ids are
      // `PRRT_<first comment id>`, as served by the discussion query below.
      // `unresolve` is tested first: its name contains the other's.
      const resolveOp = q.includes("unresolveReviewThread") ? "unresolveReviewThread" : q.includes("resolveReviewThread") ? "resolveReviewThread" : null;
      if (resolveOp) {
        const threadId = String(vars.input?.threadId ?? "");
        const comment = inlineThreads().find((c) => threadIdOf(c) === threadId);
        if (!comment) {
          json(200, { data: { [resolveOp]: null }, errors: [{ type: "NOT_FOUND", message: `Could not resolve to a node with the global id of '${threadId}'` }] });
          return true;
        }
        comment.resolved = resolveOp === "resolveReviewThread";
        // GitHub records the token's identity; the fake takes it from a header.
        if (comment.resolved && actor) comment.resolvedBy = actor;
        else delete comment.resolvedBy;
        json(200, { data: { [resolveOp]: { thread: { id: threadId, isResolved: comment.resolved } } } });
        return true;
      }
      if (gitData && q.includes("createCommitOnBranch")) {
        const input = (vars as { input?: CreateCommitOnBranchInput }).input ?? {};
        try {
          json(200, { data: { createCommitOnBranch: { commit: gitData.createCommitOnBranch(input) } } });
        } catch (err) {
          if (!(err instanceof GraphqlRejection)) throw err;
          json(200, {
            data: { createCommitOnBranch: null },
            errors: [{ message: err.message, ...(err.type ? { type: err.type } : {}) }],
          });
        }
        return true;
      }
      if (q.includes("enablePullRequestAutoMerge")) {
        // The node id the client resolved via REST is `PR_<number>` here (see
        // `serializePull`), so the mutation can find the PR the same way.
        const num = Number(String(vars.id ?? "").replace(/^PR_/, ""));
        const pr = pulls.find((p) => p.number === num);
        if (!pr) {
          json(200, { data: null, errors: [{ message: `Could not resolve to a node: ${vars.id}` }] });
          return true;
        }
        const method_ = String(vars.mergeMethod ?? "SQUASH").toLowerCase();
        pr.autoMerge = { method: method_, enabledAt: NOW };
        json(200, {
          data: {
            enablePullRequestAutoMerge: {
              pullRequest: { number: pr.number, autoMergeRequest: { enabledAt: NOW } },
            },
          },
        });
        return true;
      }
      // `closingIssuesReferences` — the FIRST end of every `spec` obligation
      // (`GitHubClient.listPullRequestClosingIssues`, read by core's
      // `resolveSpecContext` at the dispatch choke point).
      //
      // Served here rather than seeded on the snapshot because linkage is
      // something GitHub COMPUTES, not something a case knows: the real field
      // resolves the body's closing keywords AND issues linked by hand. A
      // harness that seeded `closes` would be carrying a second copy of that
      // resolution, free to drift; a harness that seeded neither end silenced
      // the family outright, which is what happened.
      //
      // So the fixture supplies issue CONTENT (what GitHub stores) and this
      // supplies LINKAGE (what GitHub derives) — the split the rest of the fake
      // already follows.
      if (q.includes("closingIssuesReferences")) {
        const num = Number(vars.number ?? 0);
        const pr = pulls.find((p) => p.number === num);
        const first = Math.min(Math.max(Number(vars.first ?? 5) || 5, 1), 10);
        const nodes = pr
          ? closingIssueNumbers(pr.body)
              .map((n) => issues.get(n))
              .filter((i): i is Issue => !!i)
              .slice(0, first)
              .map((i) => ({
                number: i.number,
                title: i.title,
                url: i.html_url,
                state: i.state.toUpperCase(),
                body: i.body,
              }))
          : [];
        json(200, {
          data: {
            repository: {
              pullRequest: { closingIssuesReferences: { nodes } },
            },
          },
        });
        return true;
      }
      // The PR's prior conversation (`GitHubClient.getPullRequestDiscussion`,
      // read by core's `resolveSpecContext` for `select`). Served from the
      // seeded reviews, review comments (one thread each) and the shadow
      // issue's comments — plus whatever the run itself posts, as GitHub would.
      if (q.includes("reviewThreads")) {
        const num = Number(vars.number ?? 0);
        const pr = pulls.find((p) => p.number === num);
        const author = (login: string) => ({ __typename: /\[bot\]$/.test(login) ? "Bot" : "User", login: login.replace(/\[bot\]$/, "") });
        const all = pr ? inlineOf(pr) : [];
        // Paged like the real connection: `pageSize` per page, the cursor is the
        // offset of the next thread.
        const start = Math.max(Number(vars.after ?? 0) || 0, 0);
        const size = Math.min(Math.max(Number(vars.pageSize ?? all.length) || all.length, 1), 100);
        const inline = all.slice(start, start + size);
        const hasNextPage = start + size < all.length;
        json(200, {
          data: {
            repository: {
              pullRequest: pr
                ? {
                    author: { login: pr.user.login },
                    reviews: { nodes: pr.reviews.map((r) => ({ author: author(r.user.login), state: r.state, body: r.body, submittedAt: r.submitted_at })) },
                    reviewThreads: {
                      pageInfo: { hasNextPage, endCursor: hasNextPage ? String(start + size) : null },
                      nodes: inline.map((c) => ({
                        id: threadIdOf(c),
                        path: c.path,
                        line: c.line ?? null,
                        originalLine: c.line ?? null,
                        ...(typeof c.start_line === "number" ? { startLine: c.start_line, originalStartLine: c.start_line } : {}),
                        ...(c.side ? { diffSide: c.side } : {}),
                        isResolved: c.resolved === true,
                        resolvedBy: c.resolved && c.resolvedBy ? { login: c.resolvedBy } : null,
                        isOutdated: isOutdated(c),
                        comments: { nodes: [{ author: author(c.user.login), body: c.body }] },
                      })),
                    },
                    comments: { nodes: (issues.get(num)?.comments ?? []).map((c) => ({ author: author(c.user.login), body: c.body, createdAt: c.created_at })) },
                  }
                : null,
            },
          },
        });
        return true;
      }
      json(200, { data: null, errors: [{ message: `fake-github: unsupported GraphQL operation` }] });
      return true;
    }

    // ── Actions (CI reads) ──────────────────────────────────────────────
    //
    // Served from the `actions` fixture, which is built from the same seed as
    // the prompt's CI summary — so `github_get_job_logs` corroborates
    // `{{ciSection}}` instead of contradicting it. With NO fixture these stay
    // 404, which is the loud default the rest of this file keeps.
    if (opts.actions && method === "GET" && path.startsWith(`${repoBase}/actions/`)) {
      const rest = path.slice(`${repoBase}/actions/`.length);
      if (rest === "runs" || /^workflows\/[^/]+\/runs$/.test(rest)) {
        json(200, { total_count: 1, workflow_runs: [serializeRun()] });
        return true;
      }
      const jobsOf = /^runs\/(\d+)\/jobs$/.exec(rest);
      if (jobsOf) {
        json(200, { total_count: actionsJobs.length, jobs: actionsJobs.map(serializeJob) });
        return true;
      }
      const logsOf = /^jobs\/(\d+)\/logs$/.exec(rest);
      if (logsOf) {
        const job = actionsJobs.find((j) => j.id === Number(logsOf[1]));
        if (!job) return false;
        // Real GitHub 302s to a signed blob URL and octokit follows it; a direct
        // 200 with the text is the same thing to the caller.
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(job.log);
        return true;
      }
      return false;
    }

    // ── GitHub App auth (the harness's own App path) ────────────────────
    //
    // One installation on the seeded owner. The JWT is never verified — the
    // point is that the server's App code path (installation discovery, the
    // installation-token exchange, the per-installation repo listing) runs
    // against the fake unchanged rather than being swapped for a static token.
    if (method === "GET" && path === "/app/installations") {
      json(200, [
        {
          id: FAKE_INSTALLATION_ID,
          account: { login: owner, type: "Organization" },
          repository_selection: "selected",
          suspended_at: null,
        },
      ]);
      return true;
    }
    if (method === "POST" && path === `/app/installations/${FAKE_INSTALLATION_ID}/access_tokens`) {
      json(201, {
        token: FAKE_INSTALLATION_TOKEN,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: (body as { permissions?: unknown } | undefined)?.permissions ?? {},
        repository_selection: "selected",
      });
      return true;
    }
    if (method === "GET" && path === "/installation/repositories") {
      json(200, {
        total_count: 1,
        repository_selection: "selected",
        repositories: [{ full_name: `${owner}/${repo}`, name: repo, owner: { login: owner }, default_branch: defaultBranch }],
      });
      return true;
    }

    // GET /repos/:owner/:repo
    const permissionRead = path.match(new RegExp(`^${escapeRe(repoBase)}/collaborators/([^/]+)/permission$`));
    if (method === "GET" && permissionRead) {
      const login = decodeURIComponent(permissionRead[1]!);
      const permission = opts.collaborators?.[login];
      if (!permission) json(404, { message: `${login} is not a collaborator` });
      else json(200, { permission, role_name: permission, user: { login } });
      return true;
    }
    if (method === "GET" && path === repoBase) {
      json(200, {
        full_name: `${owner}/${repo}`,
        name: repo,
        owner: { login: owner },
        default_branch: defaultBranch,
      });
      return true;
    }

    // ── Git data: branch refs, from the bare remote (`gitRemote`) ───────
    if (gitData) {
      // Octokit sends the ref URL-encoded (`git/ref/heads%2Fmain`).
      const refRead = path.match(new RegExp(`^${escapeRe(repoBase)}/git/ref/(.+)$`));
      const refName = refRead ? decodeURIComponent(refRead[1]!) : "";
      if (refRead && method === "GET" && refName.startsWith("heads/")) {
        const branch = refName.slice("heads/".length);
        const sha = gitData.tip(branch);
        if (sha === null) json(404, { message: "Not Found" });
        else json(200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
        return true;
      }
      if (method === "POST" && path === `${repoBase}/git/refs`) {
        const { ref, sha } = (body ?? {}) as { ref?: string; sha?: string };
        if (!ref?.startsWith("refs/") || !sha) {
          json(422, { message: "Invalid request" });
        } else {
          const refused = gitData.createRef(ref, sha);
          if (refused) json(422, { message: refused });
          else json(201, { ref, object: { sha, type: "commit" } });
        }
        return true;
      }
    }

    // Without git data, a seeded `.lastlight/` still needs its branch to
    // resolve: the real `fetchRepoConfigTree` reads `heads/<default>` to a
    // commit SHA and then the tree by that SHA (the generic tree route below
    // serves any SHA). Unseeded, the ref 404s, which also reads as "no layer".
    if (!gitData && repoConfigTreeSha && method === "GET") {
      const refRead = path.match(new RegExp(`^${escapeRe(repoBase)}/git/ref/(.+)$`));
      if (refRead && decodeURIComponent(refRead[1]!) === `heads/${defaultBranch}`) {
        json(200, { ref: `refs/heads/${defaultBranch}`, object: { sha: "1".repeat(40), type: "commit" } });
        return true;
      }
    }

    // The trees and blobs the REAL `GitHubClient.fetchRepoConfigTree` reads
    // (a server booted against this fake, e.g. core's e2e harness; the evals
    // inject `fetchRepoConfigTree` itself instead — see the file header). The
    // root tree names a `.lastlight/` subtree only when `repoConfig` was
    // seeded, so an unseeded fake still reads as "no repo layer"; the subtree
    // (always fetched recursively) lists the seeded files, each a blob.
    if (method === "GET" && repoConfigTreeSha && path === `${repoBase}/git/trees/${repoConfigTreeSha}`) {
      json(200, {
        sha: repoConfigTreeSha,
        tree: repoConfigFiles.map((f) => ({ path: f.path, mode: f.mode, type: "blob", size: f.size, sha: repoConfigBlobSha(f) })),
        truncated: false,
      });
      return true;
    }
    if (method === "GET" && new RegExp(`^${escapeRe(repoBase)}/git/trees/[^/]+$`).test(path)) {
      const tree = repoConfigTreeSha ? [{ path: ".lastlight", mode: "040000", type: "tree", sha: repoConfigTreeSha }] : [];
      json(200, { sha: "0".repeat(40), tree, truncated: false });
      return true;
    }
    if (method === "GET" && repoConfigTreeSha && path.startsWith(`${repoBase}/git/blobs/`)) {
      const file = repoConfigFiles.find((f) => repoConfigBlobSha(f) === path.slice(`${repoBase}/git/blobs/`.length));
      if (file) {
        json(200, { sha: repoConfigBlobSha(file), size: file.size, encoding: "base64", content: file.content.toString("base64") });
        return true;
      }
    }

    // ── Check runs + commit statuses (the `last-light/review` check) ────
    //
    // Created/updated by the harness, listed back per ref. A ref with nothing
    // recorded answers an empty, settled list — CI "green with no checks".
    if (method === "POST" && path === `${repoBase}/check-runs`) {
      const b = (body ?? {}) as Record<string, unknown>;
      const run: CheckRun = {
        id: checkRunSeq++,
        name: String(b.name ?? "check"),
        head_sha: String(b.head_sha ?? ""),
        status: String(b.status ?? "queued"),
        conclusion: (b.conclusion as string | undefined) ?? null,
        details_url: b.details_url as string | undefined,
        output: b.output,
        app: { slug: "last-light", name: "last-light" },
        started_at: now(),
        completed_at: null,
      };
      checkRuns.push(run);
      json(201, run);
      return true;
    }
    const checkRunMatch = path.match(new RegExp(`^${escapeRe(repoBase)}/check-runs/(\\d+)$`));
    if (checkRunMatch && method === "PATCH") {
      const run = checkRuns.find((r) => r.id === Number(checkRunMatch[1]));
      if (!run) {
        json(404, { message: `check run ${checkRunMatch[1]} not found` });
        return true;
      }
      const b = (body ?? {}) as Record<string, unknown>;
      if (typeof b.status === "string") run.status = b.status;
      if (typeof b.conclusion === "string") {
        run.conclusion = b.conclusion;
        run.status = "completed";
        run.completed_at = now();
      }
      if (b.output !== undefined) run.output = b.output;
      json(200, run);
      return true;
    }
    const refChecks = path.match(new RegExp(`^${escapeRe(repoBase)}/commits/([^/]+)/(check-runs|status)$`));
    if (refChecks && method === "GET") {
      const ref = decodeURIComponent(refChecks[1]!);
      if (refChecks[2] === "status") {
        json(200, { state: "success", statuses: [], sha: ref, total_count: 0 });
      } else {
        const runs = checkRuns.filter((r) => r.head_sha === ref);
        json(200, { total_count: runs.length, check_runs: runs });
      }
      return true;
    }

    // Compare two refs — only when a caller installed a resolver.
    const compareMatch = path.match(new RegExp(`^${escapeRe(repoBase)}/compare/(.+)$`));
    if (compareMatch && method === "GET" && compareResolver) {
      const [base, head] = decodeURIComponent(compareMatch[1]!).split("...") as [string, string];
      const files = compareResolver(base, head);
      json(200, { status: files.length ? "ahead" : "identical", ahead_by: files.length ? 1 : 0, behind_by: 0, total_commits: files.length ? 1 : 0, commits: [], files });
      return true;
    }

    // A single commit (the harness reads the head commit's author name).
    const commitMatch = path.match(new RegExp(`^${escapeRe(repoBase)}/commits/([^/]+)$`));
    if (commitMatch && method === "GET") {
      const sha = decodeURIComponent(commitMatch[1]!);
      const pr = pulls.find((p) => p.head.sha === sha);
      const login = pr?.user.login ?? owner;
      json(200, { sha, commit: { author: { name: login, date: now() }, message: "" }, author: { login, type: "User" } });
      return true;
    }

    // Edit an issue comment in place (the harness's status checklist).
    const editComment = path.match(new RegExp(`^${escapeRe(repoBase)}/issues/comments/(\\d+)$`));
    if (editComment && method === "PATCH") {
      const id = Number(editComment[1]);
      for (const issue of issues.values()) {
        const comment = issue.comments.find((c) => c.id === id);
        if (comment) {
          comment.body = (body as { body?: string } | undefined)?.body ?? comment.body;
          json(200, comment);
          return true;
        }
      }
      json(404, { message: `comment ${id} not found` });
      return true;
    }

    // Reactions (the harness's 👀 ack on an event it picked up). Recorded like
    // every mutation; nothing reads them back.
    if (
      method === "POST" &&
      new RegExp(`^${escapeRe(repoBase)}/issues/(\\d+|comments/\\d+)/reactions$`).test(path)
    ) {
      json(201, { id: commentSeq++, content: (body as { content?: string } | undefined)?.content ?? "eyes" });
      return true;
    }

    // Issues collection
    if (path === `${repoBase}/issues`) {
      if (method === "GET") {
        json(200, [...issues.values()].map(serializeIssue));
        return true;
      }
      // A new issue (explore's Slack publish), numbered after every issue and PR.
      if (method === "POST") {
        const b = body as { title?: string; body?: string; labels?: string[] };
        const number = Math.max(0, ...issues.keys(), ...pulls.map((p) => p.number), pullSeq - 1) + 1;
        const issue: Issue = {
          number,
          title: b.title ?? "",
          body: b.body ?? "",
          state: "open",
          user: { login: "last-light[bot]" },
          labels: (b.labels ?? []).map((n) => labels.get(n) ?? { name: n, color: "ededed" }),
          comments: [],
          created_at: now(),
          updated_at: now(),
          html_url: `https://github.com/${owner}/${repo}/issues/${number}`,
        };
        issues.set(number, issue);
        json(201, serializeIssue(issue));
        return true;
      }
    }

    // Repo labels
    if (path === `${repoBase}/labels`) {
      if (method === "GET") {
        json(200, [...labels.values()]);
        return true;
      }
      if (method === "POST") {
        const b = body as { name: string; color?: string; description?: string };
        if (labels.has(b.name)) {
          json(422, { message: "Validation Failed: label already exists" });
          return true;
        }
        const label = { name: b.name, color: b.color ?? "ededed", description: b.description };
        labels.set(b.name, label);
        json(201, label);
        return true;
      }
    }

    // Search (dedup checks) — return no matches.
    if (method === "GET" && (path === "/search/issues" || path === "/search/repositories" || path === "/search/code")) {
      json(200, { total_count: 0, incomplete_results: false, items: [] });
      return true;
    }

    // Per-issue routes: /repos/:owner/:repo/issues/:n[/comments|/labels[/:name]]
    const issueMatch = path.match(new RegExp(`^${escapeRe(repoBase)}/issues/(\\d+)(/comments|/labels(?:/(.+))?)?$`));
    if (issueMatch) {
      const num = Number(issueMatch[1]);
      const sub = issueMatch[2];
      const labelName = issueMatch[3] ? decodeURIComponent(issueMatch[3]) : undefined;
      const issue = issues.get(num);
      if (!issue) {
        json(404, { message: `issue ${num} not found` });
        return true;
      }

      // /issues/:n
      if (!sub) {
        if (method === "GET") {
          json(200, serializeIssue(issue));
          return true;
        }
        if (method === "PATCH") {
          const b = (body ?? {}) as Partial<{ state: "open" | "closed"; title: string; body: string }>;
          if (b.state) issue.state = b.state;
          if (typeof b.title === "string") issue.title = b.title;
          if (typeof b.body === "string") issue.body = b.body;
          issue.updated_at = NOW;
          json(200, serializeIssue(issue));
          return true;
        }
      }

      // /issues/:n/comments
      if (sub === "/comments") {
        if (method === "GET") {
          json(200, issue.comments);
          return true;
        }
        if (method === "POST") {
          const b = body as { body: string };
          const comment: Comment = { id: commentSeq++, user: { login: "last-light[bot]" }, body: b.body, created_at: now() };
          issue.comments.push(comment);
          json(201, comment);
          return true;
        }
      }

      // /issues/:n/labels  and  /issues/:n/labels/:name
      if (sub && sub.startsWith("/labels")) {
        if (method === "POST") {
          const b = body as { labels?: string[] };
          for (const name of b.labels ?? []) {
            const label = labels.get(name) ?? { name, color: "ededed" };
            labels.set(name, label);
            if (!issue.labels.find((l) => l.name === name)) issue.labels.push(label);
          }
          json(200, issue.labels);
          return true;
        }
        if (method === "GET") {
          json(200, issue.labels);
          return true;
        }
        if (method === "DELETE" && labelName) {
          issue.labels = issue.labels.filter((l) => l.name !== labelName);
          json(200, issue.labels);
          return true;
        }
      }
    }

    // Pulls collection: /repos/:owner/:repo/pulls
    if (path === `${repoBase}/pulls`) {
      if (method === "GET") {
        json(200, pulls.map(serializePull));
        return true;
      }
      if (method === "POST") {
        const b = body as { title: string; body?: string; head: string; base: string };
        const num = pullSeq++;
        const pr: PullRequest = {
          number: num,
          title: b.title,
          body: b.body ?? "",
          head: { ref: stripOwnerPrefix(b.head, owner), sha: "0".repeat(40) },
          base: { ref: b.base, sha: "0".repeat(40) },
          state: "open",
          merged: false,
          user: { login: "last-light[bot]" },
          html_url: `https://github.com/${owner}/${repo}/pull/${num}`,
          reviews: [],
          reviewComments: [],
          submitted: [],
        };
        pulls.push(pr);
        json(201, serializePull(pr));
        return true;
      }
    }

    // One review by id: /repos/:owner/:repo/pulls/:n/reviews/:id (`pulls.getReview`).
    const reviewByIdMatch = path.match(new RegExp(`^${escapeRe(repoBase)}/pulls/(\\d+)/reviews/(\\d+)$`));
    if (reviewByIdMatch && method === "GET") {
      const pr = pulls.find((p) => p.number === Number(reviewByIdMatch[1]));
      const review = pr?.reviews.find((r) => r.id === Number(reviewByIdMatch[2]));
      if (!review) json(404, { message: "review not found" });
      else json(200, serializeReview(review));
      return true;
    }

    // Per-PR routes: /repos/:owner/:repo/pulls/:n[/reviews|/comments|/files|/merge]
    const pullMatch = path.match(new RegExp(`^${escapeRe(repoBase)}/pulls/(\\d+)(/reviews|/comments|/files|/merge)?$`));
    if (pullMatch) {
      const num = Number(pullMatch[1]);
      const sub = pullMatch[2];
      const pr = pulls.find((p) => p.number === num);
      if (!pr) {
        json(404, { message: `pull ${num} not found` });
        return true;
      }

      // /pulls/:n — JSON, or the raw patch when the caller asked for the diff
      // media type. `github_get_pull_request_diff` is `pulls.get` with
      // `mediaType: { format: "diff" }`, so serving JSON to it would hand the
      // agent an object where it expects a patch — the impact assessment then
      // reasons about the wrong artifact entirely.
      if (!sub && method === "GET") {
        if (/vnd\.github(\.[^+\s]*)?\.diff/.test(accept) || /vnd\.github\.v3\.diff/.test(accept)) {
          // `charset=utf-8` is load-bearing: octokit decodes a response body as
          // TEXT only for `application/json`, `text/*` or a `charset=utf-8`
          // content-type, and hands anything else back as an ArrayBuffer.
          res.writeHead(200, { "content-type": "application/vnd.github.v3.diff; charset=utf-8" });
          res.end(diffOf(pr.number));
          return true;
        }
        json(200, serializePull(pr));
        return true;
      }

      // /pulls/:n/merge — the direct merge (`github_merge_pull_request`).
      if (sub === "/merge" && method === "PUT") {
        const b = (body ?? {}) as { merge_method?: string };
        if (pr.merged) {
          json(405, { message: "Pull Request is not mergeable" });
          return true;
        }
        pr.merged = true;
        pr.state = "closed";
        pr.mergedBy = { method: b.merge_method ?? "merge" };
        json(200, { sha: pr.head.sha, merged: true, message: "Pull Request successfully merged" });
        return true;
      }

      // /pulls/:n/reviews — list existing, or SUBMIT one (create_pull_request_review).
      if (sub === "/reviews") {
        if (method === "GET") {
          json(200, pr.reviews.map(serializeReview));
          return true;
        }
        if (method === "POST") {
          const b = (body ?? {}) as {
            body?: string;
            event?: string;
            commit_id?: string;
            comments?: { path: string; line?: number; start_line?: number; side?: "LEFT" | "RIGHT"; position?: number; body: string }[];
          };
          const reviewId = reviewSeq++;
          const commitId = b.commit_id ?? pr.head.sha;
          const at = now();
          const review: Review = {
            id: reviewId,
            user: { login: "last-light[bot]" },
            body: b.body ?? "",
            state: eventToState(b.event),
            commit_id: commitId,
            submitted_at: at,
            // Linked to their review and commit as GitHub links them, so a later
            // round can tell which head a thread was raised on.
            comments: (b.comments ?? []).map((c) => ({
              id: commentSeq++,
              user: { login: "last-light[bot]" },
              path: c.path,
              line: c.line,
              ...(c.start_line !== undefined ? { start_line: c.start_line } : {}),
              side: c.side,
              position: c.position,
              body: c.body,
              created_at: at,
              pull_request_review_id: reviewId,
              commit_id: commitId,
              original_commit_id: commitId,
            })),
          };
          pr.reviews.push(review);
          pr.submitted.push(review);
          pr.reviewComments.push(...review.comments);
          json(200, serializeReview(review));
          return true;
        }
      }

      // /pulls/:n/comments — inline review comments.
      if (sub === "/comments" && method === "GET") {
        json(200, pr.reviewComments);
        return true;
      }

      // /pulls/:n/files — the PR's changed files (computed from the seeded
      // workspace's git diff; empty until setPullFiles is called). Pagination
      // query params are ignored — the full set is returned in one page.
      if (sub === "/files" && method === "GET") {
        json(200, pullFiles.get(num) ?? []);
        return true;
      }
    }

    return false;
  }

  function serializePull(pr: PullRequest) {
    return {
      number: pr.number,
      // The GraphQL node id `enablePullRequestAutoMerge` is given. The real one
      // is opaque; the client only ever round-trips it from here to the
      // mutation, so a derivable form keeps the fake stateless about it.
      node_id: `PR_${pr.number}`,
      title: pr.title,
      body: pr.body,
      state: pr.state,
      merged: pr.merged,
      auto_merge: pr.autoMerge ? { enabled_by: { login: "last-light[bot]" }, merge_method: pr.autoMerge.method } : null,
      head: pr.head,
      base: pr.base,
      user: pr.user,
      draft: false,
      html_url: pr.html_url,
    };
  }

  function serializeReview(r: Review) {
    return {
      id: r.id,
      user: r.user,
      body: r.body,
      state: r.state,
      commit_id: r.commit_id,
      submitted_at: r.submitted_at,
    };
  }

  function serializeIssue(issue: Issue) {
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      user: issue.user,
      labels: issue.labels,
      comments: issue.comments.length,
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      html_url: issue.html_url,
      pull_request: undefined,
    };
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((r) => server.close(() => r())),
    labelsOn: (n) => (issues.get(n)?.labels ?? []).map((l) => l.name),
    commentsOn: (n) => (issues.get(n)?.comments ?? []).map((c) => c.body),
    issueState: (n) => issues.get(n)?.state,
    pulls: () => pulls,
    submittedReviews: (n, o) =>
      (pulls.find((p) => p.number === n)?.submitted ?? []).slice(o?.all ? 0 : roundFloor.get(n) ?? 0).map((r) => ({
        body: r.body,
        event: stateToEvent(r.state),
        comments: r.comments.map((c) => ({
          path: c.path,
          line: c.line,
          ...(c.start_line !== undefined ? { start_line: c.start_line } : {}),
          side: c.side,
          body: c.body,
        })),
        ...(r.commit_id ? { commitId: r.commit_id } : {}),
        submittedAt: r.submitted_at,
      })),
    setPullFiles: (n, files) => pullFiles.set(n, files),
    setHead: (n, sha) => {
      const pr = pulls.find((p) => p.number === n);
      if (pr) pr.head = { ...pr.head, sha };
    },
    submittedCount: (n) => pulls.find((p) => p.number === n)?.submitted.length ?? 0,
    startRound: (round) => {
      for (const p of pulls) roundFloor.set(p.number, p.submitted.length);
      if (round === undefined) return;
      for (let i = 0; i < held.length; ) {
        if (held[i]!.round <= round) held.splice(i, 1)[0]!.release();
        else i++;
      }
    },
    advanceClock: (ms) => {
      clockMs += ms;
    },
    now,
    setOutdatedResolver: (resolve) => {
      outdatedResolver = resolve;
    },
    fetchRepoConfigTree,
    repoConfigFetches: () => repoConfigFetches,
    checkRuns: () => checkRuns,
    setCompareResolver: (resolve) => {
      compareResolver = resolve;
    },
    threads: (n) => {
      const pr = pulls.find((p) => p.number === n);
      return (pr ? inlineOf(pr) : []).map((c) => ({
        id: threadIdOf(c),
        path: c.path,
        line: c.line ?? null,
        author: c.user.login,
        body: c.body,
        isResolved: c.resolved === true,
        resolvedBy: c.resolvedBy ?? null,
      }));
    },
    mergeOf: (n) => pulls.find((p) => p.number === n)?.mergedBy,
    autoMergeOf: (n) => pulls.find((p) => p.number === n)?.autoMerge,
  };
}

/** Inverse of {@link eventToState} — the grader reports the review's event. */
function stateToEvent(state: Review["state"]): SubmittedReview["event"] {
  switch (state) {
    case "APPROVED":
      return "APPROVE";
    case "CHANGES_REQUESTED":
      return "REQUEST_CHANGES";
    case "COMMENTED":
      return "COMMENT";
    default:
      return "PENDING";
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** GitHub PR `head` can be "owner:branch" for cross-repo; strip the owner. */
function stripOwnerPrefix(head: string, owner: string): string {
  return head.startsWith(`${owner}:`) ? head.slice(owner.length + 1) : head;
}
