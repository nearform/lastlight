import { createHash } from "crypto";
import type { Octokit } from "octokit";
import { stripReviewIntentMarker } from "./review-intent-marker.js";
import { githubAppClient, githubTokenClient } from "./github-app-client.js";
import { getInstallationDirectory } from "./installations.js";
import type { InlineComment, ReviewEvent } from "./review-poster.js";
import { logger } from "../../logging/logger.js";

const log = logger("github");

/** GitHub reaction emoji values accepted by the reactions API. */
export type ReactionContent =
  | "+1"
  | "-1"
  | "laugh"
  | "confused"
  | "heart"
  | "hooray"
  | "rocket"
  | "eyes";

/**
 * One file fetched out of a repo's `.lastlight/` subtree.
 *
 * `path` is relative to `.lastlight/` itself (`lastlight.yml`,
 * `workflows/prompts/plan.md`, …) so the result drops straight onto disk in the
 * same shape as a deployment overlay. `mode` is the raw git filemode from the
 * tree entry — kept verbatim so the consumer can reject symlinks (`120000`)
 * without a second round-trip.
 */
export interface RepoConfigFile {
  path: string;
  mode: string;
  size: number;
  content: Buffer;
}

/**
 * Result of {@link GitHubClient.fetchRepoConfigTree}. Three outcomes, none of
 * them exceptional:
 *  - `absent`       — the repo has no `.lastlight/` (the common case; cheap).
 *  - `not-modified` — the caller's `etag`/`treeSha` still matches, so nothing
 *                     was downloaded and the caller's cached copy stands.
 *  - `ok`           — the subtree, fully materialized.
 *
 * `defaultBranch` is always reported because it IS the trust boundary: the
 * subtree only ever comes from there.
 */
export type RepoConfigTreeResult =
  | { status: "absent"; defaultBranch: string }
  | { status: "not-modified"; defaultBranch: string; treeSha: string; etag?: string }
  | {
      status: "ok";
      defaultBranch: string;
      treeSha: string;
      etag?: string;
      files: RepoConfigFile[];
      /** GitHub truncated the subtree listing — treat the result as incomplete. */
      truncated: boolean;
    };

/** Options for {@link GitHubClient.fetchRepoConfigTree}. */
export interface RepoConfigTreeOptions {
  /** ETag of the root-tree read from the previous fetch — enables a 304. */
  etag?: string;
  /** `.lastlight/` tree SHA from the previous fetch — a content-exact conditional. */
  treeSha?: string;
  /** Hard cap on files materialized (default 200). Extra entries are skipped. */
  maxFiles?: number;
  /** Hard cap on total bytes downloaded (default 2 MiB). Oversized entries are skipped. */
  maxBytes?: number;
  /**
   * Blob filter applied BEFORE downloading, on the path relative to
   * `.lastlight/`. Matters because `.lastlight/` is shared real estate: in
   * `buildAssets.location: repo` mode the build workflow commits its handoff
   * docs to `.lastlight/<issueKey>/*.md` there too. Without a filter those docs
   * would eat the byte budget and crowd out the config layer.
   */
  includePath?: (path: string) => boolean;
}

const REPO_CONFIG_DIR = ".lastlight";
const REPO_CONFIG_DEFAULT_MAX_FILES = 200;
const REPO_CONFIG_DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * One failed check run, resolved as far as the App's permissions allow.
 *
 * The optional fields are exactly the ones that need `Actions: read`. They are
 * the difference between "CI is red" and "CI is red *here*, in *this* step of
 * *this* workflow file" — `workflowPath` is what lets a fix agent open the CI
 * definition in its checkout and compare CI's toolchain against the sandbox's.
 */
export interface CiJobFailure {
  /** Check-run name, e.g. `CI / build (22)`. */
  name: string;
  /** `failure` | `timed_out` — the conclusions {@link GitHubClient.getChecksConclusion} calls red. */
  conclusion: string;
  /** e.g. `.github/workflows/ci.yml`. Undefined for non-Actions checks or when Actions is unreadable. */
  workflowPath?: string;
  /** Name of the step that failed, from the job's `steps[]`. Same availability as `workflowPath`. */
  failingStep?: string;
  /** {@link extractErrorExcerpt} over the real job log, or the annotation fallback. */
  logExcerpt: string;
  /** The check run's `details_url` — where an agent can dig further via `github_get_job_logs`. */
  jobUrl?: string;
  /** True only when `logExcerpt` came from the REAL Actions job log. */
  logsAvailable: boolean;
  /**
   * WHY the real log is missing, when it is. Set only for an Actions job we
   * actually tried to read — see {@link CiLogUnavailableCause}.
   */
  logUnavailableCause?: CiLogUnavailableCause;
}

/**
 * Why an Actions job log could not be used as evidence.
 *
 * Every one of these used to collapse into a single `.catch(() => null)`, and
 * the banner then asserted the one cause we had never checked ("the App lacks
 * `Actions: read`"). Telling an operator to grant a permission they already
 * granted is a smaller version of exactly the damage issue #251's Finding 1 was
 * about: a degradation that reads as normal operation. So the cause is
 * CLASSIFIED at the point of failure and rendered verbatim.
 *
 *  - `forbidden`   — HTTP 403. The genuine missing-permission case, and the
 *                    only one where "grant Actions: read" is the fix. App-wide,
 *                    so one job saying it settles it for the whole report.
 *  - `expired`     — HTTP 410 Gone. Actions retains logs for a bounded window;
 *                    on an older PR this is the COMMON case, and there is
 *                    nothing to grant.
 *  - `unavailable` — anything else: 429/secondary rate limit, 5xx, the report
 *                    deadline firing, or a body we could not decode. Transient.
 *  - `empty`       — the download succeeded and carried nothing usable. Not a
 *                    fetch problem at all.
 */
export type CiLogUnavailableCause = "forbidden" | "expired" | "unavailable" | "empty";

/** Structured result of {@link GitHubClient.getCiFailureReport}. */
export interface CiFailureReport {
  jobs: CiJobFailure[];
  /** False when NO job could supply a real log — everything below is annotations. */
  logsAvailable: boolean;
  /**
   * The cause the banner speaks with when `logsAvailable` is false — the most
   * actionable one across the jobs (see {@link dominantLogUnavailableCause}).
   * Undefined when logs were available or when no Actions job was even tried.
   */
  logUnavailableCause?: CiLogUnavailableCause;
}

/**
 * One issue or pull request as the repo-digest sees it — a dated item, not a
 * count. See {@link GitHubClient.listRepoActivitySince} for why the window
 * arithmetic is deliberately left to the caller.
 */
export interface RepoActivityItem {
  number: number;
  title: string;
  /** True when this "issue" is really a pull request. */
  isPr: boolean;
  /** Non-null only for a PR that was actually merged (vs closed unmerged). */
  mergedAt: string | null;
  createdAt: string;
  closedAt: string | null;
  draft: boolean;
  authorLogin: string;
  labels: string[];
  htmlUrl: string;
}

/**
 * A pull request that will close a board issue — GitHub's closing reference,
 * which our PR template writes as `Closes #N` and a human can add by hand.
 */
export interface BoardLinkedPr {
  number: number;
  url: string;
  title: string;
  /** `OPEN` | `CLOSED` | `MERGED`. */
  state: string;
  draft: boolean;
}

/**
 * One open ISSUE as the BOARD reads it (`src/admin/board.ts`). The pipeline
 * builds issues, so pull requests are never board items — a PR appears only as
 * a {@link BoardLinkedPr} on the issue it closes.
 *
 * Deliberately not {@link RepoActivityItem}: the board is a projection of
 * LABELS onto columns, so it needs each label's `color` and `description` (a
 * chip has to render) where the digest needed only names, and it needs nothing
 * about closure or merges because every item it sees is open.
 */
export interface BoardItem {
  /** Qualified `owner/repo` — the board spans repos, so the bare name is ambiguous. */
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  labels: Array<{ name: string; color: string; description?: string }>;
  /**
   * Pull requests that close this issue, open or merged or closed. Empty on the
   * throttled REST fallback, which does not read closing references.
   */
  linkedPrs: BoardLinkedPr[];
  /**
   * GitHub's `bodyText` — the markdown already flattened to prose, so an
   * excerpt reads as a sentence rather than a slice of `<details>` scaffolding.
   * Same field {@link DigestItemDetail} uses, for the same reason.
   *
   * TRUNCATED HERE, not by the reader. A board spans twenty repos at fifty
   * items each, and a handful of essay-length issue bodies would dominate a
   * payload whose whole design is a small response served from cache. The card
   * shows two lines; 280 characters is comfortably more than that.
   */
  body: string;
}

/**
 * One repo's slice of a {@link GitHubClient.listOpenBoardItems} answer.
 *
 * A failed repo is a VALUE here, never a throw: the board renders twenty repos
 * and one of them 404ing (or the App losing its installation on that owner)
 * must degrade that column's contents, not the request. The caller reports
 * `error` as a `degraded` entry and keeps serving the rest.
 *
 * `fallback` says the items came from the REST path rather than the GraphQL
 * search — fewer fields (a label has no colour there) and a bounded window —
 * so the caller marks the repo degraded even though it has data.
 * `throttled` says GitHub refused for rate-limit reasons, which is the signal
 * the board cache backs off on.
 */
export interface BoardRepoItems {
  items: BoardItem[];
  error?: string;
  fallback?: boolean;
  throttled?: boolean;
}

/**
 * One issue or pull request with its text — the unit
 * {@link GitHubClient.listRepoDigestDetail} lists.
 *
 * `body` is GitHub's `bodyText`: the markdown already flattened to prose, so an
 * excerpt of it is readable rather than a slice of `<details>` scaffolding.
 * It is returned in full; how much of it to keep is the reader's budget to set.
 */
export interface DigestItemDetail {
  number: number;
  title: string;
  /** GitHub's own URL for the item — never reconstructed from the number. */
  url: string;
  authorLogin: string;
  /** The author is a Bot (Dependabot, Renovate, us) rather than a person. */
  authorIsBot: boolean;
  labels: string[];
  body: string;
}

/** An issue a merged pull request is LINKED to. Whether the merge closed it is the caller's call. */
export interface ClosingIssueRef {
  number: number;
  title: string;
  url: string;
  closedAt: string | null;
  /** `owner/repo` — a closing reference may point at another repository. */
  repo: string;
}

export interface MergedPrDetail extends DigestItemDetail {
  mergedAt: string;
  closes: ClosingIssueRef[];
}

export interface OpenedIssueDetail extends DigestItemDetail {
  createdAt: string;
}

export interface ClosedIssueDetail extends DigestItemDetail {
  closedAt: string;
  /** `COMPLETED` | `NOT_PLANNED` | `DUPLICATE` | `REOPENED` | null. */
  stateReason: string | null;
}

/**
 * An issue an OPEN pull request declares it will close, WITH its body — what
 * was asked for, as opposed to {@link ClosingIssueRef}, which is the digest's
 * "what did this merge close" question and carries no prose.
 *
 * The body is bounded at the read (see
 * {@link GitHubClient.listPullRequestClosingIssues}) because it is arbitrary
 * user text that ends up on a persisted snapshot and in a prompt.
 */
export interface LinkedIssueRead {
  number: number;
  title: string;
  url: string;
  /** `OPEN` | `CLOSED`. */
  state: string;
  body: string;
}

/**
 * The PR's prior conversation, as {@link GitHubClient.getPullRequestDiscussion}
 * reads it: the review verdicts, the inline review threads (with whether each
 * was resolved) and the top-level comments. Bodies are bounded at read time.
 */
export interface PrDiscussionRead {
  reviews: { author: string; isBot: boolean; state: string; body: string; submittedAt: string | null }[];
  threads: {
    path: string;
    line: number | null;
    originalLine?: number | null;
    startLine?: number | null;
    originalStartLine?: number | null;
    diffSide?: string | null;
    isResolved: boolean;
    isOutdated: boolean;
    /** Who resolved the thread (GraphQL `resolvedBy`); null when unresolved or unknown. */
    resolvedBy?: string | null;
    comments: { author: string; isBot: boolean; body: string; diffHunk?: string | null }[];
  }[];
  /** The PR's author's login; absent when GitHub did not say (a deleted account). */
  prAuthor?: string;
  /**
   * The PR has more review threads than this read holds (the page cap ran
   * out). A caller asking "is anything still open?" must treat the unseen rest
   * as unknown, not as none.
   */
  threadsTruncated: boolean;
  comments: { author: string; isBot: boolean; body: string; createdAt: string | null }[];
}

/** Review threads per GraphQL page in {@link GitHubClient.getPullRequestDiscussion} (GitHub's max is 100). */
export const DISCUSSION_THREADS_PAGE = 100;
/** Pages followed at most — 300 threads at the default page size. A bound on request count, not a policy. */
export const DISCUSSION_THREADS_MAX_PAGES = 3;

/** What {@link GitHubClient.listRepoDigestDetail} returns — the week's content, in one request. */
export interface RepoDigestDetail {
  merged: MergedPrDetail[];
  opened: OpenedIssueDetail[];
  closed: ClosedIssueDetail[];
}

/** Options shared by the three settle-aware check queries. */
export interface ChecksQueryOptions {
  /**
   * Drop check runs produced by this GitHub App slug — in practice always our
   * own `botName`.
   *
   * **This is the self-gating deadlock fix** (07-review-triggers.md §7.2). The
   * aggregate is computed over *every* check run on the head SHA, ours
   * included, so a `last-light/review` check sitting `queued` (waiting for CI,
   * under `review.trigger: after-checks`) or `in_progress` (a review actually
   * running) makes the aggregate permanently `pending`. The settle event then
   * never fires, the review never runs, the check never concludes — and if the
   * repo made it a *required* check, the PR is unmergeable forever. The same
   * loop reaches `pr.checks_passed` on a Dependabot PR whose review check is
   * still open, so the rule is uniform: **exclude our own checks from every
   * TRIGGER-side settle computation**, and let GitHub's required-check gate do
   * the real merge gating.
   *
   * It is deliberately opt-in rather than always-on: a caller reporting check
   * state to a *human* (or to the merge prompt) should show what GitHub shows.
   */
  excludeApp?: string;
}

/** One `search` node as {@link GitHubClient.listOpenBoardItems} selects it. */
interface GraphQlBoardNode {
  __typename?: string;
  number: number;
  title?: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
  bodyText?: string | null;
  author?: { login?: string } | null;
  labels?: { nodes?: ({ name: string; color?: string; description?: string | null } | null)[] } | null;
  closedByPullRequestsReferences?: {
    nodes?: ({ number: number; url?: string; title?: string; state?: string; isDraft?: boolean } | null)[];
  } | null;
}

/** How much of an item's body the board carries. Two rendered lines, with room. */
const BOARD_EXCERPT_CHARS = 280;

/**
 * One item's body, flattened and clipped to {@link BOARD_EXCERPT_CHARS}.
 *
 * Clipped on the SERVER rather than by the card, because the cost being
 * controlled is the payload: twenty repos x fifty items x an essay-length issue
 * body is a response whose whole design is "small enough to serve from cache
 * every twenty seconds". Whitespace is collapsed first so the clip lands on
 * prose rather than in the middle of a blank line, and a clipped string gets an
 * ellipsis so the card never has to guess whether it is seeing all of it.
 */
export function boardExcerpt(bodyText: string | null | undefined): string {
  const flat = (bodyText ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= BOARD_EXCERPT_CHARS) return flat;
  return `${flat.slice(0, BOARD_EXCERPT_CHARS).trimEnd()}…`;
}

/**
 * Did GitHub refuse this for rate-limit reasons?
 *
 * Secondary limits are the hazard the board has to survive, and they do NOT
 * arrive as a documented point exhaustion: they surface as a 403 or 429 whose
 * prose names abuse detection or a secondary limit. Both codes and the prose
 * are checked, because the shape has changed before and a missed throttle costs
 * the fallback that keeps the board readable.
 */
function isThrottleError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  if (status === 429 || status === 403) return true;
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /secondary rate limit|abuse detection|rate limit|too many requests/i.test(message);
}

/** octokit surfaces HTTP failures as errors carrying the numeric `status`. */
function httpStatus(err: unknown): number | undefined {
  const status = (err as { status?: unknown })?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * Apply {@link ChecksQueryOptions.excludeApp} to a check-run list.
 *
 * One helper rather than the same `filter` inline at each query, because
 * "which reads drop our own checks" is a correctness property (07 §7.2) that
 * should be greppable — `getCiFailureReport` was the one settle-path read that
 * silently didn't, and our own `CHANGES_REQUESTED` review check concludes
 * `failure` (../review-check.ts), so the fix agent was handed its own
 * reviewer's verdict as CI evidence to fix.
 *
 * Only check runs carry an `app`; commit statuses do not, and we never post
 * one, so there is nothing to exclude on that side.
 */
function excludingApp<T extends { app?: { slug?: string | null } | null }>(
  runs: T[],
  opts: ChecksQueryOptions,
): T[] {
  return opts.excludeApp ? runs.filter((r) => r.app?.slug !== opts.excludeApp) : runs;
}

/** Page size and page cap for {@link listAllCheckRuns}: up to 1000 runs. */
const CHECK_RUNS_PER_PAGE = 100;
const MAX_CHECK_RUN_PAGES = 10;

type CheckRunsPage = Awaited<ReturnType<Octokit["rest"]["checks"]["listForRef"]>>["data"];

/**
 * Every check run on `ref` (`filter: "latest"`), read page by page.
 *
 * `checks.listForRef` serves 30 runs by default, and a head with a large
 * matrix carries more, so a single call can miss a red or still-running job.
 * `complete` is false when the pages read fall short of the `total_count`
 * GitHub reported (the page cap was hit, or a page came back short), so a
 * caller deciding a merge can treat the unread remainder as unknown.
 */
async function listAllCheckRuns(
  kit: Octokit,
  owner: string,
  repo: string,
  ref: string,
): Promise<{ runs: CheckRunsPage["check_runs"]; complete: boolean }> {
  const runs: CheckRunsPage["check_runs"] = [];
  let total = 0;
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page++) {
    const { data } = await kit.rest.checks.listForRef({
      owner,
      repo,
      ref,
      filter: "latest",
      per_page: CHECK_RUNS_PER_PAGE,
      page,
    });
    const batch = data.check_runs ?? [];
    runs.push(...batch);
    total = typeof data.total_count === "number" ? data.total_count : runs.length;
    if (runs.length >= total || batch.length < CHECK_RUNS_PER_PAGE) break;
  }
  return { runs, complete: runs.length >= total };
}

/** A check run, as much of it as the de-dupe below needs. */
type IdentifiableRun = {
  name?: string | null;
  app?: { slug?: string | null } | null;
  started_at?: string | null;
  id?: number | bigint;
};

/**
 * Narrow a GitHub REST id to a `number`.
 *
 * Octokit parses response bodies with `json-with-bigint`, which hands back a
 * `bigint` for any integer past `Number.MAX_SAFE_INTEGER` — and since
 * `@octokit/openapi-types` 29 the id fields are typed `number | bigint` to say
 * so. Real ids are nowhere near 2^53, and everything downstream (the state
 * layer, URL building, later API calls) carries them as `number`, so a bigint
 * here means an id we cannot represent: throw rather than round it into a
 * DIFFERENT, valid-looking id.
 */
function toSafeId(id: number | bigint): number {
  if (typeof id === "number") return id;
  throw new RangeError(`GitHub id ${id} exceeds Number.MAX_SAFE_INTEGER`);
}

/**
 * Keep only the MOST RECENT run of each check, discarding the ones a re-run has
 * superseded.
 *
 * `checks.listForRef?filter=latest` does NOT mean "one run per check name" —
 * it de-dupes per check SUITE. Re-running a failed workflow from the Actions UI
 * (or re-triggering it, as a `pull_request_target` workflow does when the PR
 * body is edited) creates a NEW suite, so its green result arrives ALONGSIDE
 * the old red one and both come back from the API forever:
 *
 *     Check linked issues  failure  suite 84337326378  10:11:39
 *     Check linked issues  success  suite 84339674693  10:23:51   ← the re-run
 *
 * Without this, `some(conclusion === "failure")` pins the aggregate at
 * `failing` for the life of the SHA and nothing a re-run does can clear it —
 * nearform/skillspro#1646, where the review deferred on `after-checks` and its
 * `queued` check never concluded, because the settle event fires only on a
 * state the aggregate could no longer reach.
 *
 * Latest-wins is also what actually gates the merge: branch protection
 * satisfies a required check from its most recent run. Reading the SHA any
 * other way puts us at odds with the gate we exist to feed.
 *
 * Keyed on `app.slug` + `name`, never `name` alone: two apps may legitimately
 * post the same check name, and collapsing those would let one app's green
 * hide another's red. Ordered by `started_at` (ISO-8601 UTC, so lexicographic
 * IS chronological) with the check-run id as a tiebreak.
 *
 * A run with NO name is passed through untouched rather than sharing an empty
 * key with every other nameless run. De-duping is an identity claim — "these
 * two are the same check, so the later one replaces the earlier" — and without
 * a name there is no identity to claim. Keeping both is the fail-safe answer:
 * it can only ever report a SHA redder than it is.
 */
function latestPerCheck<T extends IdentifiableRun>(runs: T[]): T[] {
  const newest = new Map<string, T>();
  const unidentified: T[] = [];
  for (const run of runs) {
    if (!run.name) {
      unidentified.push(run);
      continue;
    }
    // A check NAME may contain anything, spaces included; a NUL separator
    // cannot occur in either half, so the composite key is unambiguous.
    const key = `${run.app?.slug ?? ""}\u0000${run.name}`;
    const seen = newest.get(key);
    if (!seen || supersedes(run, seen)) newest.set(key, run);
  }
  return [...newest.values(), ...unidentified];
}

/** Is `a` the later run of the two? See {@link latestPerCheck}. */
function supersedes(a: IdentifiableRun, b: IdentifiableRun): boolean {
  const at = a.started_at ?? "";
  const bt = b.started_at ?? "";
  if (at !== bt) return at > bt;
  return (a.id ?? 0) > (b.id ?? 0);
}

/**
 * Raised when a harness-side call targets an account the GitHub App is not
 * installed on. Distinct from a 404 so callers can say the actionable thing
 * ("install the App on `<owner>`") rather than GitHub's opaque wording.
 */
export class NoInstallationError extends Error {
  constructor(readonly owner: string) {
    super(
      `The GitHub App is not installed on "${owner}". Install it on that ` +
        `account (or remove ${owner}/* from managedRepos).`,
    );
    this.name = "NoInstallationError";
  }
}

/** App creds a {@link GitHubClient} mints from — no installation id: see `kit()`. */
export interface GitHubClientAppConfig {
  appId: string;
  privateKeyPath: string;
  baseUrl?: string;
}

/** GitHub rejects an issue/PR comment body longer than this (a 422). */
export const GITHUB_COMMENT_MAX = 65_536;

/**
 * A comment body that fits GitHub's limit: an over-long one is cut and marked,
 * so it posts truncated rather than being rejected. The harness posts a reply
 * after the agent has finished, so nobody would see — or shorten — a rejection.
 * Counted in UTF-16 units, which is never fewer than GitHub's characters.
 */
export function fitCommentBody(body: string): string {
  if (body.length <= GITHUB_COMMENT_MAX) return body;
  const marker =
    `\n\n… (truncated: the full text was ${body.length.toLocaleString("en-US")} characters, ` +
    `over GitHub's 65,536-character comment limit)`;
  let cut = body.slice(0, GITHUB_COMMENT_MAX - marker.length);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1); // don't split a surrogate pair
  return cut + marker;
}

/**
 * GitHub client for the harness — uses GitHub App auth.
 * Used by the orchestrator to post comments, not by agent sessions.
 *
 * **Owner-aware.** A GitHub App installed on N accounts has N installation ids,
 * and an Octokit is bound to exactly one of them. Every method here already
 * takes `owner` first, so the client resolves (and memoizes) one Octokit *per
 * installation* through {@link InstallationDirectory} rather than binding a
 * single configured installation id at construction — which is what made every
 * harness-side call against a second org 404 (see `installations.ts`). Callers
 * are unaffected: signatures are unchanged.
 *
 * In token mode ({@link GitHubClient.withToken}) there is no installation to
 * resolve, so one static Octokit serves every owner.
 */
export class GitHubClient {
  private appConfig?: GitHubClientAppConfig;
  private staticOctokit?: Octokit;
  /** installation id → Octokit. Built lazily, reused for the process's life. */
  private byInstallation = new Map<string, Octokit>();

  constructor(config: GitHubClientAppConfig) {
    this.appConfig = config;
  }

  /**
   * Build a client authed with a raw bearer token (a pre-minted installation
   * token) instead of App JWT auth. Used by the harness-side `post-review`
   * action: prod passes the run's scoped review-write token; evals pass the
   * mock's token + `baseUrl`. Avoids the App installation-token minting
   * round-trip (which hard-codes api.github.com and the evals mock doesn't
   * serve).
   */
  static withToken(token: string, baseUrl?: string): GitHubClient {
    const client = Object.create(GitHubClient.prototype) as GitHubClient;
    client.byInstallation = new Map();
    client.staticOctokit = githubTokenClient(token, baseUrl);
    return client;
  }

  /**
   * The Octokit authorized for `owner`'s installation of the App.
   *
   * Throws {@link NoInstallationError} when the App isn't installed there —
   * a hard, legible failure, because every alternative (falling back to some
   * other installation's token) produces a 404 or, worse, acts on a
   * same-named repo in the wrong account.
   */
  private async kit(owner: string): Promise<Octokit> {
    if (this.staticOctokit) return this.staticOctokit;
    const installationId = await getInstallationDirectory()?.resolve(owner);
    if (!installationId) throw new NoInstallationError(owner);
    return this.octokitForInstallation(installationId);
  }

  /**
   * Drop the memoized Octokit for an installation — called when the App is
   * uninstalled from an account so a later re-install doesn't reuse a client
   * bound to a dead installation.
   */
  forgetInstallation(installationId: string): void {
    this.byInstallation.delete(installationId);
  }

  /**
   * Create a new comment on an issue/PR. Returns the new comment id so callers
   * that want to edit it later (the in-place status checklist — see
   * `src/notify/transports/github.ts`) can hold onto a handle. Callers that
   * just post a one-off comment can ignore the return.
   */
  async postComment(owner: string, repo: string, issueNumber: number, body: string): Promise<number> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.issues.createComment({
      owner,
      repo,
      issue_number: issueNumber,
      body: fitCommentBody(body),
    });
    return toSafeId(data.id);
  }

  /**
   * Add labels to an issue/PR, leaving existing labels alone.
   *
   * One of exactly TWO harness-side label WRITEs — {@link removeLabel} is the
   * other, and it arrived with the software-factory stage pipeline. Every other
   * label mutation in the system happens INSIDE the sandbox, through
   * agentic-pi's `github_*` tools driven from a prompt — which is the right
   * place for a label whose value is an agent's judgement
   * (`dependency-trivial`, the triage vocabulary). These two are different in
   * kind, and different for the same reason: both fire at a moment when there
   * is no sandbox and no agent to ask. The dispatch-time escalation
   * (`../pr-escalation.ts`) fires precisely when we have decided NOT to
   * provision a sandbox; the stage advance (`../stage-advance.ts`) fires at the
   * dispatch choke point itself, BEFORE one has been provisioned.
   *
   * GitHub's own endpoint creates a label that does not exist yet (with an
   * arbitrary colour), so there is no `ensureLabels` companion to write.
   * Idempotent by construction — re-adding a present label is a no-op — but
   * that is NOT what makes the escalation post one comment; see
   * `../pr-escalation.ts` for the record that does.
   */
  async addLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    labels: string[],
  ): Promise<void> {
    const kit = await this.kit(owner);
    if (labels.length === 0) return;
    await kit.rest.issues.addLabels({
      owner,
      repo,
      issue_number: issueNumber,
      labels,
    });
  }

  /**
   * Remove ONE label from an issue/PR, leaving every other label alone.
   *
   * The second of the two harness-side label writes (see {@link addLabels}),
   * and the load-bearing half of the software-factory stage pipeline: the
   * stage label IS the source of truth for where an issue has got to, and the
   * ENTRY label (`ready-for-agent`) must come off BEFORE the run it triggered
   * starts. That ordering is not cosmetic. The backstop cron sweep finds work
   * by querying `label:ready-for-agent`; if the label is still there while the
   * run is in flight, the sweep is structurally able to re-pick an issue that
   * was already dispatched, and re-pick it again on the next tick. This repo
   * has a recorded production incident of exactly that shape — a cron gated on
   * a signal the work never wrote, every run reporting `succeeded` while it
   * burned roughly $1.30/hour. Removing the entry label at dispatch is what
   * makes the re-pick impossible rather than merely unlikely.
   *
   * **A missing label is a 404, and a 404 here is success.** GitHub answers
   * `404` when the label is not on the issue (and also when the label does not
   * exist in the repo at all). Either way the desired end state — "this label
   * is not on this issue" — already holds, so removing an absent label is a
   * no-op and we swallow that ONE status. Everything else (403 from a
   * downscoped token, 5xx, a network failure) propagates: a blanket catch here
   * would turn "we could not take the entry label off" into silence, which is
   * precisely the re-dispatch loop above.
   */
  async removeLabel(
    owner: string,
    repo: string,
    issueNumber: number,
    label: string,
  ): Promise<void> {
    if (!label) return;
    const kit = await this.kit(owner);
    try {
      await kit.rest.issues.removeLabel({
        owner,
        repo,
        issue_number: issueNumber,
        name: label,
      });
    } catch (err) {
      // The one status that means "already in the desired state".
      if (httpStatus(err) === 404) return;
      throw err;
    }
  }

  /**
   * Create a label with a colour, leaving an existing one as it is (GitHub's
   * 422 `already_exists` is success). Used by the harness's issue actions
   * (`workflows/durable/lib/issue-actions.ts`) so a canonical triage label
   * lands with its colour rather than GitHub's arbitrary one.
   */
  async ensureLabel(owner: string, repo: string, name: string, color: string): Promise<void> {
    const kit = await this.kit(owner);
    try {
      await kit.rest.issues.createLabel({ owner, repo, name, color });
    } catch (err) {
      if (httpStatus(err) === 422) return;
      throw err;
    }
  }

  /** Close or reopen an issue (`stateReason` only applies to a close). */
  async setIssueState(
    owner: string,
    repo: string,
    issueNumber: number,
    state: "open" | "closed",
    stateReason?: "completed" | "not_planned",
  ): Promise<void> {
    const kit = await this.kit(owner);
    await kit.rest.issues.update({
      owner,
      repo,
      issue_number: issueNumber,
      state,
      ...(state === "closed" && stateReason ? { state_reason: stateReason } : {}),
    });
  }

  /** Open a new issue; answers its number and URL. */
  async createIssue(owner: string, repo: string, title: string, body: string): Promise<{ number: number; url: string }> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.issues.create({ owner, repo, title, body: fitCommentBody(body) });
    return { number: data.number, url: data.html_url };
  }

  /**
   * Issues (not PRs) `creator` opened since `since`, newest first, at most
   * 100: what an idempotent create reads before it opens another.
   */
  async listIssuesCreatedSince(
    owner: string,
    repo: string,
    creator: string,
    since: string,
  ): Promise<Array<{ number: number; title: string; url: string; createdAt: string }>> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.issues.listForRepo({ owner, repo, creator, since, state: "all", sort: "created", direction: "desc", per_page: 100 });
    return data
      .filter((i) => !i.pull_request && i.created_at >= since)
      .map((i) => ({ number: i.number, title: i.title, url: i.html_url, createdAt: i.created_at }));
  }

  /**
   * Issues (not PRs, open or closed) carrying `label` that `creator` opened,
   * newest first, at most 30: GitHub filters by label and creator, and each
   * item carries its own author so the caller can check it again.
   */
  async listIssuesByLabel(
    owner: string,
    repo: string,
    label: string,
    opts: { creator: string },
  ): Promise<Array<{ number: number; author: string; createdAt: string; body: string }>> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.issues.listForRepo({
      owner,
      repo,
      labels: label,
      creator: opts.creator,
      state: "all",
      sort: "created",
      direction: "desc",
      per_page: 30,
    });
    return data
      .filter((i) => !i.pull_request)
      .map((i) => ({ number: i.number, author: i.user?.login ?? "", createdAt: i.created_at, body: i.body ?? "" }));
  }

  /**
   * List every repository ONE installation can access, as `owner/repo` full
   * names. Paginated — handles installs with hundreds of repos.
   *
   * Takes the installation id explicitly (rather than relying on the auth
   * strategy's bound installation, as it used to) because the App may be
   * installed on several accounts and each grant is separate.
   */
  async listInstallationRepos(installationId: string): Promise<Array<{ name: string; id: number }>> {
    const kit = this.staticOctokit ?? this.octokitForInstallation(installationId);
    const repos = await kit.paginate(kit.rest.apps.listReposAccessibleToInstallation, {
      per_page: 100,
    });
    // The repository id rides along: approved names are pinned to it
    // (`managed-repos.ts`, `repoIdConflict`).
    return repos.map((r) => ({ name: r.full_name, id: Number(r.id) }));
  }

  /**
   * The App's full repo grant, one entry per installation. Used at boot to seed
   * the managed-repo list (see `src/managed-repos.ts`), which keys its sets by
   * installation id so an install/uninstall on one account can't disturb
   * another's. Best-effort per installation: one account failing (suspended,
   * rate-limited) still yields the others.
   */
  async listAllInstallationRepos(): Promise<
    Array<{ installationId: string; account: string; repos: Array<{ name: string; id: number }>; error?: string }>
  > {
    const directory = getInstallationDirectory();
    if (!directory) return [];
    const installations = await directory.refresh();
    const out: Array<{ installationId: string; account: string; repos: Array<{ name: string; id: number }>; error?: string }> = [];
    for (const installation of installations) {
      try {
        out.push({
          installationId: installation.id,
          account: installation.account,
          repos: await this.listInstallationRepos(installation.id),
        });
      } catch (err: unknown) {
        out.push({
          installationId: installation.id,
          account: installation.account,
          repos: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  /**
   * Is this the "that login isn't an organization" GraphQL error?
   *
   * `organization(login:)` against a personal account answers
   * `{ data: { organization: null }, errors: [{ type: "NOT_FOUND", path: ["organization"] }] }`,
   * and Octokit throws on any `errors` array. Distinguishing it from a real
   * failure (permission, rate limit, network) is what keeps a personal-account
   * owner in `managedRepos` from being treated as a broken resolution.
   */
  private static isOrganizationNotFoundError(err: unknown): boolean {
    const errors = (err as { errors?: Array<{ type?: string; path?: unknown[] }> })?.errors;
    if (!Array.isArray(errors) || errors.length === 0) return false;
    return errors.every((e) => e?.type === "NOT_FOUND" && e?.path?.[0] === "organization");
  }

  /**
   * Whether `login` is a member of `org`, asked with the App's installation
   * token for that org (`GET /orgs/{org}/members/{username}`) — the check an
   * admin-token refresh re-runs for a GitHub session, since the user's own
   * OAuth token is never kept. 204 is a member, 404 is not; anything else
   * (no installation, no Members: read permission, network) throws, so the
   * caller fails closed.
   */
  async isOrgMember(org: string, login: string): Promise<boolean> {
    const kit = await this.kit(org);
    try {
      const res = await kit.request("GET /orgs/{org}/members/{username}", { org, username: login });
      return (res.status as number) === 204;
    } catch (err: unknown) {
      if ((err as { status?: number })?.status === 404) return false;
      throw err;
    }
  }

  /**
   * The teams in `org` that `login` belongs to (issue #169).
   *
   * GraphQL rather than REST, for one reason: `Organization.teams` takes a
   * `userLogins` filter, so GitHub does the membership intersection server-side
   * and we pay one request for a person in four teams. The REST shapes
   * available to an App — enumerate every team, then a membership probe per
   * team — cost O(teams in the org), which is hundreds of requests per login in
   * exactly the orgs this feature is for.
   *
   * Requires the App's org **Members: read** permission. A missing permission
   * surfaces as a thrown GraphQL error, which the caller turns into a fail-open
   * `error` status rather than an empty (and therefore filtering) answer.
   */
  async listUserTeams(
    org: string,
    login: string,
    opts: { maxPages?: number } = {},
  ): Promise<{ teams: Array<{ slug: string; name: string | null }>; requests: number }> {
    const kit = await this.kit(org);
    const maxPages = opts.maxPages ?? 5;
    const teams: Array<{ slug: string; name: string | null }> = [];
    let after: string | null = null;
    let requests = 0;
    for (let page = 0; page < maxPages; page++) {
      let res: {
        organization: {
          teams: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: Array<{ slug: string; name: string | null } | null> | null;
          };
        } | null;
      };
      try {
        res = await kit.graphql(
          `query($org: String!, $login: String!, $after: String) {
             organization(login: $org) {
               teams(first: 100, userLogins: [$login], after: $after) {
                 pageInfo { hasNextPage endCursor }
                 nodes { slug name }
               }
             }
           }`,
          { org, login, after },
        );
      } catch (err: unknown) {
        // A PERSONAL account owner is not an error, it is an answer: "no teams
        // here". GraphQL reports it as `organization: null` PLUS a NOT_FOUND
        // entry in `errors`, and Octokit throws whenever `errors` is present —
        // so this cannot be detected by checking for a null organization, which
        // is never reached. Left to the caller it would log a warning per
        // personal-account owner on every single resolution, and (worse) mark
        // the whole pass as failed.
        if (GitHubClient.isOrganizationNotFoundError(err)) {
          return { teams: [], requests: requests + 1 };
        }
        throw err;
      }
      requests++;
      const connection = res.organization?.teams;
      if (!connection) break;
      for (const node of connection.nodes ?? []) {
        if (node?.slug) teams.push({ slug: node.slug, name: node.name ?? null });
      }
      if (!connection.pageInfo.hasNextPage) break;
      after = connection.pageInfo.endCursor;
      if (!after) break;
    }
    return { teams, requests };
  }

  /**
   * The repositories a team can reach, as `owner/repo` full names.
   *
   * **Bounded by construction.** A team in a large org can be granted thousands
   * of repos, so this stops at `maxPages` and reports `truncated: true` rather
   * than paging until the rate limit runs out. `isDone` is the cheap early
   * exit the caller uses to stop the moment it has seen every repo it cares
   * about (the managed set), which is the common case.
   */
  async listTeamRepos(
    org: string,
    slug: string,
    opts: { maxPages?: number; isDone?: (repos: string[]) => boolean } = {},
  ): Promise<{ repos: string[]; truncated: boolean; requests: number }> {
    const kit = await this.kit(org);
    const maxPages = opts.maxPages ?? 20;
    const repos: string[] = [];
    let after: string | null = null;
    let requests = 0;
    for (let page = 0; page < maxPages; page++) {
      const res: {
        organization: {
          team: {
            repositories: {
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
              nodes: Array<{ nameWithOwner: string } | null> | null;
            };
          } | null;
        } | null;
      } = await kit.graphql(
        `query($org: String!, $slug: String!, $after: String) {
           organization(login: $org) {
             team(slug: $slug) {
               repositories(first: 100, after: $after) {
                 pageInfo { hasNextPage endCursor }
                 nodes { nameWithOwner }
               }
             }
           }
         }`,
        { org, slug, after },
      );
      requests++;
      const connection = res.organization?.team?.repositories;
      if (!connection) break;
      for (const node of connection.nodes ?? []) {
        if (node?.nameWithOwner) repos.push(node.nameWithOwner);
      }
      if (opts.isDone?.(repos)) return { repos, truncated: false, requests };
      if (!connection.pageInfo.hasNextPage) return { repos, truncated: false, requests };
      after = connection.pageInfo.endCursor;
      if (!after) return { repos, truncated: false, requests };
    }
    // Fell out of the loop with more pages waiting — the grant is partial.
    return { repos, truncated: after !== null, requests };
  }

  /** Memoized App-authed Octokit for a known installation id. */
  private octokitForInstallation(installationId: string): Octokit {
    const config = this.appConfig;
    if (!config) throw new Error("GitHubClient has no auth configured");
    const cached = this.byInstallation.get(installationId);
    if (cached) return cached;
    const kit = githubAppClient({ ...config, installationId });
    this.byInstallation.set(installationId, kit);
    return kit;
  }

  /**
   * Edit an existing issue/PR comment in place. Paired with `postComment` to
   * maintain a single status comment that updates as a workflow progresses,
   * rather than posting a new comment per phase. GitHub does NOT notify
   * watchers on edits, which is exactly why this keeps the thread quiet.
   */
  async updateComment(owner: string, repo: string, commentId: number, body: string): Promise<void> {
    const kit = await this.kit(owner);
    await kit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: commentId,
      body: fitCommentBody(body),
    });
  }

  /**
   * Delete an issue/PR comment the bot posted earlier. Used to retract a
   * *transient* status comment once it stops being true — currently the
   * concurrency-cap enqueue ack, which promises "it'll start automatically when
   * a slot frees" and is meaningless (issue #244) the moment the run is
   * admitted. Only ever call this on a comment id this harness created.
   */
  async deleteComment(owner: string, repo: string, commentId: number): Promise<void> {
    const kit = await this.kit(owner);
    await kit.rest.issues.deleteComment({
      owner,
      repo,
      comment_id: commentId,
    });
  }

  /**
   * Add an emoji reaction to a specific issue comment. Used as an immediate
   * (silent) acknowledgment that the agent has accepted a request, before
   * any actual work — and any chatty bot comments — start.
   *
   * Reaction `content` values: "+1" | "-1" | "laugh" | "confused" | "heart"
   * | "hooray" | "rocket" | "eyes".
   */
  async reactToComment(
    owner: string,
    repo: string,
    commentId: number,
    content: ReactionContent = "rocket",
  ): Promise<void> {
    const kit = await this.kit(owner);
    await kit.rest.reactions.createForIssueComment({
      owner,
      repo,
      comment_id: commentId,
      content,
    });
  }

  /**
   * Add an emoji reaction to an issue or PR itself (not a comment) — used to
   * ack events that aren't comments, e.g. a freshly opened issue/PR. PRs are
   * issues for the reactions API, so this works for both.
   */
  async reactToIssue(
    owner: string,
    repo: string,
    issueNumber: number,
    content: ReactionContent = "eyes",
  ): Promise<void> {
    const kit = await this.kit(owner);
    await kit.rest.reactions.createForIssue({
      owner,
      repo,
      issue_number: issueNumber,
      content,
    });
  }

  /**
   * Add an emoji reaction to a pull-request review comment (inline diff
   * comment). Distinct endpoint from issue comments — review comments live on
   * the pulls API.
   */
  async reactToReviewComment(
    owner: string,
    repo: string,
    commentId: number,
    content: ReactionContent = "eyes",
  ): Promise<void> {
    const kit = await this.kit(owner);
    await kit.rest.reactions.createForPullRequestReviewComment({
      owner,
      repo,
      comment_id: commentId,
      content,
    });
  }

  async getIssue(owner: string, repo: string, issueNumber: number) {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.issues.get({
      owner,
      repo,
      issue_number: issueNumber,
    });
    return data;
  }

  /**
   * What `branch` holds beyond `base`: the commits only it has and who wrote
   * them (author login, else the commit's author name). `null` when the branch
   * does not exist. Read by `stale-build-branch.ts` before a build reuses the
   * branch name.
   */
  async compareBranch(
    owner: string,
    repo: string,
    base: string,
    branch: string,
  ): Promise<{ aheadBy: number; authors: string[] } | null> {
    const kit = await this.kit(owner);
    try {
      const { data } = await kit.rest.repos.compareCommitsWithBasehead({
        owner,
        repo,
        basehead: `${base}...${branch}`,
        per_page: 100,
      });
      return {
        aheadBy: data.ahead_by,
        authors: data.commits.map((c) => c.author?.login ?? c.commit.author?.name ?? ""),
      };
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      throw err;
    }
  }

  /** Open pull requests whose head is `branch` in this repo. */
  async listOpenPullRequestsForHead(owner: string, repo: string, branch: string): Promise<number[]> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.pulls.list({ owner, repo, state: "open", head: `${owner}:${branch}`, per_page: 10 });
    return data.map((p) => p.number);
  }

  /** Delete `refs/heads/<branch>`. */
  async deleteBranch(owner: string, repo: string, branch: string): Promise<void> {
    const kit = await this.kit(owner);
    await kit.rest.git.deleteRef({ owner, repo, ref: `heads/${branch}` });
  }

  /**
   * The latest time `label` was applied to an issue, and by whom — from the
   * issue's event log (`labeled` events). `null` when it was never applied, as
   * far as the log shows. The autonomy sweep uses it to tell a human re-label
   * from the label an earlier build already consumed (`build-gate.ts`).
   */
  async latestLabelEvent(
    owner: string,
    repo: string,
    issueNumber: number,
    label: string,
  ): Promise<{ actor: string | null; createdAt: string } | null> {
    const kit = await this.kit(owner);
    const events = await kit.paginate(kit.rest.issues.listEvents, {
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100,
    });
    let latest: { actor: string | null; createdAt: string } | null = null;
    for (const e of events as Array<{ event?: string; label?: { name?: string }; actor?: { login?: string } | null; created_at?: string }>) {
      if (e.event !== "labeled" || e.label?.name !== label || !e.created_at) continue;
      if (!latest || e.created_at >= latest.createdAt) latest = { actor: e.actor?.login ?? null, createdAt: e.created_at };
    }
    return latest;
  }

  /**
   * Fetch the issue body. Used by the dispatch path so build/explore/pr-fix
   * workflows always see the real issue body, even when triggered from a
   * comment (where the EventEnvelope.body field is the comment, not the
   * issue body).
   */
  async getIssueBody(owner: string, repo: string, issueNumber: number): Promise<string> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.issues.get({
      owner,
      repo,
      issue_number: issueNumber,
    });
    return data.body || "";
  }

  /**
   * List all comments on an issue/PR, oldest first. Used by the dispatch path
   * to inject the full conversation thread into the architect's context — the
   * spec the bot writes during an `explore` run lives here, and the build
   * cycle needs to see it to implement the agreed design. `maxPages` stops
   * after that many pages of 100, for a caller that can live with the oldest.
   */
  async listIssueComments(
    owner: string,
    repo: string,
    issueNumber: number,
    opts: { maxPages?: number; since?: string } = {},
  ): Promise<Array<{ user: string; body: string; createdAt: string; id: number }>> {
    const kit = await this.kit(owner);
    let pages = 0;
    const data = await kit.paginate(
      kit.rest.issues.listComments,
      { owner, repo, issue_number: issueNumber, per_page: 100, ...(opts.since ? { since: opts.since } : {}) },
      (response, done) => {
        if (opts.maxPages !== undefined && ++pages >= opts.maxPages) done();
        return response.data;
      },
    );
    return data.map((c) => ({
      user: c.user?.login || "unknown",
      body: c.body || "",
      createdAt: c.created_at,
      id: toSafeId(c.id),
    }));
  }

  /**
   * Turn on GitHub auto-merge for a pull request, pinned to the head the
   * caller judged (`expectedHeadOid`: GitHub refuses when the head has moved).
   * A refusal (auto-merge off for the repo, the PR already clean, a moved head)
   * comes back as `{ ok: false, reason }` rather than a throw.
   */
  async enablePullRequestAutoMerge(
    owner: string,
    repo: string,
    pullNumber: number,
    opts: { mergeMethod: "merge" | "squash" | "rebase"; expectedHeadOid: string },
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const kit = await this.kit(owner);
    const { data: pr } = await kit.rest.pulls.get({ owner, repo, pull_number: pullNumber });
    try {
      // `@octokit/graphql` reserves `method` as a request option, hence `$mergeMethod`.
      await kit.graphql(
        `mutation($id: ID!, $mergeMethod: PullRequestMergeMethod!, $head: GitObjectID!) {
          enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $mergeMethod, expectedHeadOid: $head }) {
            pullRequest { number }
          }
        }`,
        { id: pr.node_id, mergeMethod: opts.mergeMethod.toUpperCase(), head: opts.expectedHeadOid },
      );
      return { ok: true };
    } catch (err) {
      const e = err as { message?: string; errors?: Array<{ message?: string }> };
      const reason = e.errors?.map((x) => x.message).filter(Boolean).join("; ") || e.message || "unknown error";
      return { ok: false, reason };
    }
  }

  /** Merge a pull request at exactly `sha` (GitHub refuses when the head has moved). */
  async mergePullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
    opts: { mergeMethod: "merge" | "squash" | "rebase"; sha: string },
  ): Promise<{ merged: boolean; sha?: string }> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.pulls.merge({
      owner,
      repo,
      pull_number: pullNumber,
      merge_method: opts.mergeMethod,
      sha: opts.sha,
    });
    return { merged: data.merged, sha: data.sha };
  }

  async getPullRequest(owner: string, repo: string, pullNumber: number) {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.pulls.get({
      owner,
      repo,
      pull_number: pullNumber,
    });
    return data;
  }

  /**
   * The OPEN pull request whose HEAD is this commit — the fork-PR answer to a
   * question `check_suite` / `check_run` payloads cannot answer themselves.
   *
   * GitHub populates `pull_requests[]` on those payloads only for a **same-repo**
   * PR. A PR opened from a fork carries an empty array, so every route keyed on
   * it drops the delivery: under `review.trigger: after-checks` the review
   * defers on `pr.opened` (a `pull_request` event, which DOES carry the PR),
   * posts its `queued` placeholder, and then no settle event can ever fire —
   * the check sits queued for the life of the PR. That is a regression of the
   * trigger change, not a property of forks: under `eager` the review fired
   * from `pr.opened` and forks were never involved in the check path at all.
   *
   * `listPullRequestsAssociatedWithCommit` answers it from the BASE repo, which
   * is the repo the App is installed on — no access to the fork required.
   *
   * Two filters make it a safe substitute for the payload's own array:
   *
   * - **`head.sha === sha`.** The endpoint returns every PR the commit is
   *   associated with, including ones that merely CONTAIN it. Acting on those
   *   would review a PR whose head is somewhere else entirely.
   * - **open only.** A settled check on a commit that also sits in a closed PR
   *   is not a reason to do anything to the closed PR.
   *
   * Returns the numbers, ascending, so a caller taking `[0]` gets the oldest —
   * a stable choice on the rare commit that heads two open PRs, rather than
   * whichever order GitHub happened to answer in.
   */
  async listOpenPrNumbersForHeadSha(
    owner: string,
    repo: string,
    sha: string,
  ): Promise<number[]> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.repos.listPullRequestsAssociatedWithCommit({
      owner,
      repo,
      commit_sha: sha,
      per_page: 100,
    });
    return data
      .filter((pr) => pr.state === "open" && pr.head?.sha === sha)
      .map((pr) => pr.number)
      .sort((a, b) => a - b);
  }

  /**
   * List a repo's open pull requests as light records (number / title / draft /
   * author login / labels / head ref + sha). Deterministic discovery for the
   * dependency-merge and dependency-ci-fix crons: they filter these by author +
   * green/red status in code and fan out one bounded single-PR run per candidate
   * — no agent sweep, so a repo with many open bumps can't overflow a single
   * scan's context. `labels` drives the `requires-human` skip; `headRef` lets the
   * red sweep pre-clone the PR head for ci-fix; `headSha` pins the exact commit
   * the check-conclusion query reads. All fields ride the same paginated
   * `pulls.list` response — no extra API call.
   */
  async listOpenPullRequests(
    owner: string,
    repo: string,
  ): Promise<
    Array<{
      number: number;
      title: string;
      draft: boolean;
      authorLogin: string;
      labels: string[];
      headRef: string;
      headSha: string;
      createdAt: string;
    }>
  > {
    const kit = await this.kit(owner);
    const prs = await kit.paginate(kit.rest.pulls.list, {
      owner,
      repo,
      state: "open",
      per_page: 100,
    });
    return prs.map((p) => ({
      number: p.number,
      title: p.title ?? "",
      draft: !!p.draft,
      authorLogin: p.user?.login ?? "",
      labels: (p.labels ?? [])
        .map((l) => (typeof l === "string" ? l : l.name ?? ""))
        .filter(Boolean),
      headRef: p.head?.ref ?? "",
      headSha: p.head?.sha ?? "",
      createdAt: p.created_at ?? "",
    }));
  }

  /**
   * The repo's OPEN ISSUES carrying `label`, as light records (number / title /
   * labels / created-at).
   *
   * The autonomy backstop sweep's one GitHub read (`cron/issue-discovery.ts`):
   * it asks GitHub to do the filtering — `state: "open"` + `labels:` are both
   * server-side — so a repo with thousands of issues costs one page, not a walk.
   * `labels` rides the same response, which is what lets the discoverer exclude
   * a partially-advanced issue (one carrying the stage's `running` label as well
   * as its `enter` label) without a second call, and what lets the dispatch gate
   * read the hold label off the candidate it was handed.
   *
   * **A PULL REQUEST IS NEVER RETURNED.** `GET /repos/{o}/{r}/issues` returns
   * pull requests alongside issues — a PR *is* an issue to this API, and it
   * carries the same labels — so an unfiltered response would offer PRs to a
   * pipeline that dispatches `build` runs against an ISSUE number. That would
   * not fail loudly; it would clone the repo and set an agent to work on a
   * "feature request" that is somebody's open pull request. `item.pull_request`
   * is present on exactly those items and absent on real issues, so it is the
   * discriminator (the same one `listRepoActivitySince` uses to set `isPr`).
   *
   * Page-bounded to `maxPages` (3 × 100 = 300 items) for the same reason
   * `listRepoActivitySince` is: an unbounded paginate here runs per repo on
   * every tick, which is a rate-limit hazard, and a repo with 300 open issues
   * sitting at one stage label has a queue problem rather than a paging one.
   * Oldest first, so the caller's per-repo cap is stable across ticks rather
   * than starving the same tail.
   */
  async listOpenIssuesByLabel(
    owner: string,
    repo: string,
    label: string,
    opts: { maxPages?: number } = {},
  ): Promise<Array<{ number: number; title: string; labels: string[]; createdAt: string }>> {
    const kit = await this.kit(owner);
    const maxPages = opts.maxPages ?? 3;
    const items: Array<{ number: number; title: string; labels: string[]; createdAt: string }> = [];

    for (let page = 1; page <= maxPages; page++) {
      const { data } = await kit.rest.issues.listForRepo({
        owner,
        repo,
        state: "open",
        labels: label,
        sort: "created",
        direction: "asc",
        per_page: 100,
        page,
      });
      for (const item of data) {
        // See the header: this endpoint returns PRs as issues, and a pull
        // request reaching the build pipeline would be badly wrong.
        if (item.pull_request) continue;
        items.push({
          number: item.number,
          title: item.title ?? "",
          labels: (item.labels ?? [])
            .map((l) => (typeof l === "string" ? l : l.name ?? ""))
            .filter(Boolean),
          createdAt: item.created_at,
        });
      }
      if (data.length < 100) break;
    }
    return items;
  }

  /**
   * Every OPEN issue across `repos`, for the board, each with the pull requests
   * that close it. Pull requests are excluded at the query (`is:issue`): the
   * pipeline builds issues, and a PR shows only as a link on its issue.
   *
   * ## The rate-limit budget is what decides this method's shape
   *
   * The obvious implementation — `issues.listForRepo` per repo, per poll — does
   * not survive contact with the numbers. A dashboard polling at 15 s over 20
   * repos is ~4,800 requests an hour, and each open tab multiplies it; the
   * installation's 5,000/hr budget is the SAME budget the harness spends
   * reviewing pull requests and fixing CI, so a board left open would starve the
   * work it exists to display. That version must not ship.
   *
   * So: ONE GraphQL document per batch of up to ten repos, each an aliased
   * `search(type: ISSUE, query: "repo:o/r is:open is:issue")` block. That is the idiom
   * {@link listRepoDigestDetail} already uses for its three aliased searches —
   * aliases ride one request and one rate-limit point between them. Twenty
   * repos therefore cost TWO requests per refresh, and with the board cache's
   * 120 s TTL in front (`src/admin/board-cache.ts`) the steady state is ~60
   * requests an hour **regardless of how many dashboards are open**.
   *
   * ## Batched by OWNER, because the token is
   *
   * {@link kit} resolves a per-OWNER installation and each installation mints
   * its own token, so a single document can only span repos of one account.
   * The caller groups by owner; this method takes the owner explicitly and
   * treats `repos` as bare names under it.
   *
   * ## `search` is subject to SECONDARY limits, which the point budget does not
   * describe
   *
   * GitHub throttles search independently of the documented points, with no
   * warning in the response headers. A throttle therefore falls back to
   * {@link listRepoActivitySince} (`maxPages: 1`) per repo and marks the result
   * `fallback` + `throttled`: the board degrades to a bounded, slightly
   * lossy view of the repo rather than showing an empty column, and the cache
   * reads `throttled` as its cue to back off that owner.
   *
   * Keyed by the QUALIFIED `owner/repo` so the caller can index one map across
   * every owner it asked about.
   */
  async listOpenBoardItems(
    owner: string,
    repos: string[],
    opts: { first?: number; batchSize?: number } = {},
  ): Promise<Map<string, BoardRepoItems>> {
    const out = new Map<string, BoardRepoItems>();
    const names = [...new Set(repos.filter((r) => !!r))];
    if (names.length === 0) return out;

    // Search caps a page at 100. 50 is the board's per-repo ceiling: a repo with
    // more than fifty open items has a queue problem, not a paging one, and the
    // column would be unreadable either way.
    const first = Math.min(Math.max(opts.first ?? 50, 1), 100);
    // Ten aliases per document — enough to make twenty repos two requests,
    // small enough that one hostile repo's page size can't blow the response.
    const batchSize = Math.min(Math.max(opts.batchSize ?? 10, 1), 10);

    for (let i = 0; i < names.length; i += batchSize) {
      const batch = names.slice(i, i + batchSize);
      try {
        const results = await this.searchOpenBoardItems(owner, batch, first);
        for (const [repo, items] of results) out.set(repo, { items });
      } catch (err: unknown) {
        const throttled = isThrottleError(err);
        const message = err instanceof Error ? err.message : String(err);
        log.warn("board search failed", { owner, repos: batch, throttled, err });
        // Per-repo REST fallback. Only worth the requests on a throttle: any
        // other failure (a dead installation, a 5xx) would fail the same way
        // again, and spending ten more requests to prove it is the opposite of
        // what a rate-limit hazard wants.
        for (const repo of batch) {
          const key = `${owner}/${repo}`;
          if (!throttled) {
            out.set(key, { items: [], error: message });
            continue;
          }
          try {
            out.set(key, {
              items: await this.restBoardFallback(owner, repo),
              error: `GitHub search was throttled; showing a bounded REST view (${message})`,
              fallback: true,
              throttled: true,
            });
          } catch (fallbackErr: unknown) {
            out.set(key, {
              items: [],
              error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
              throttled: true,
            });
          }
        }
      }
    }
    return out;
  }

  /** The aliased-search half of {@link listOpenBoardItems}. One request. */
  private async searchOpenBoardItems(
    owner: string,
    repos: string[],
    first: number,
  ): Promise<Map<string, BoardItem[]>> {
    const kit = await this.kit(owner);

    // The document is built from the batch because the alias count varies.
    // `__typename` is what splits an Issue from a PullRequest — `search` returns
    // both for `type: ISSUE` and the board colours them differently.
    const params = repos.map((_, idx) => `$q${idx}: String!`).join(", ");
    const blocks = repos
      .map(
        (_, idx) => `r${idx}: search(query: $q${idx}, type: ISSUE, first: $first) {
           nodes {
             __typename
             ... on Issue {
               number title url createdAt updatedAt bodyText
               author { login }
               labels(first: 10) { nodes { name color description } }
               closedByPullRequestsReferences(first: 5, includeClosedPrs: true) {
                 nodes { number url title state isDraft }
               }
             }
           }
         }`,
      )
      .join("\n         ");

    const variables: Record<string, unknown> = { first };
    repos.forEach((repo, idx) => {
      variables[`q${idx}`] = `repo:${owner}/${repo} is:open is:issue`;
    });

    const res = await kit.graphql<Record<string, { nodes: (GraphQlBoardNode | null)[] } | null>>(
      `query(${params}, $first: Int!) {
         ${blocks}
       }`,
      variables,
    );

    const out = new Map<string, BoardItem[]>();
    repos.forEach((repo, idx) => {
      const nodes = res[`r${idx}`]?.nodes ?? [];
      out.set(
        `${owner}/${repo}`,
        nodes
          // `is:issue` already excludes pull requests; the typename check keeps
          // one out even if the query is ever widened.
          .filter(
            (n): n is GraphQlBoardNode =>
              !!n && typeof n.number === "number" && n.__typename !== "PullRequest",
          )
          .map((n) => ({
            repo: `${owner}/${repo}`,
            number: n.number,
            title: n.title ?? "",
            url: n.url ?? "",
            author: n.author?.login ?? "",
            createdAt: n.createdAt ?? "",
            updatedAt: n.updatedAt ?? n.createdAt ?? "",
            body: boardExcerpt(n.bodyText),
            linkedPrs: (n.closedByPullRequestsReferences?.nodes ?? [])
              .filter((pr): pr is NonNullable<typeof pr> => !!pr && typeof pr.number === "number")
              .map((pr) => ({
                number: pr.number,
                url: pr.url ?? "",
                title: pr.title ?? "",
                state: pr.state ?? "OPEN",
                draft: !!pr.isDraft,
              })),
            labels: (n.labels?.nodes ?? [])
              .filter((l): l is NonNullable<typeof l> => !!l?.name)
              .map((l) => ({
                name: l.name,
                color: l.color ?? "",
                description: l.description ?? undefined,
              })),
          })),
      );
    });
    return out;
  }

  /**
   * The REST fallback for ONE repo when search is throttled.
   *
   * Bounded to a single page and to items still open. It is lossy on purpose:
   * `listRepoActivitySince` filters on `updated_at`, so an open issue nobody has
   * touched in the window is missing, and its labels carry no colour. A board
   * that says so (`degraded`) beats a board that shows an empty column.
   */
  private async restBoardFallback(owner: string, repo: string): Promise<BoardItem[]> {
    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const items = await this.listRepoActivitySince(owner, repo, since, { maxPages: 1 });
    return items
      .filter((item) => !item.closedAt && !item.isPr)
      .map((item) => ({
        repo: `${owner}/${repo}`,
        number: item.number,
        title: item.title,
        url: item.htmlUrl,
        author: item.authorLogin,
        createdAt: item.createdAt,
        updatedAt: item.createdAt,
        // Closing references need GraphQL — the degraded view goes without.
        linkedPrs: [],
        labels: item.labels.map((name) => ({ name, color: "" })),
        // The REST list carries a `body`, but this path exists because GitHub
        // just throttled us — it is the degraded answer, and the card renders
        // without an excerpt rather than paying more requests for one.
        body: "",
      }));
  }

  /**
   * What happened in a repo between `sinceIso` and now — issues AND pull
   * requests, opened / closed / merged.
   *
   * ONE endpoint answers all of it. `GET /repos/{o}/{r}/issues` returns pull
   * requests alongside issues (a PR *is* an issue to this API), and each PR
   * carries `pull_request.merged_at`, so "merged this week" needs no second
   * call and no `pulls.list` pass.
   *
   * **`since` filters on `updated_at`, not `created_at`.** So the response also
   * contains items created long ago and merely touched inside the window; the
   * caller's counts must come from the per-item `createdAt` / `closedAt` /
   * `mergedAt` fields below, not from the length of this array. That is exactly
   * why this returns raw dated items rather than counts — the window arithmetic
   * belongs to one place (`repo-digest.ts`) that can be unit-tested against it.
   *
   * Bounded to `maxPages` (3 × 100 = 300 items) because a digest is a summary:
   * a repo busy enough to overflow that is better served by the ordering than
   * by an exhaustive walk, and an unbounded paginate here would be a per-repo
   * rate-limit hazard on every tick.
   */
  async listRepoActivitySince(
    owner: string,
    repo: string,
    sinceIso: string,
    opts: { maxPages?: number } = {},
  ): Promise<RepoActivityItem[]> {
    const kit = await this.kit(owner);
    const maxPages = opts.maxPages ?? 3;
    const items: RepoActivityItem[] = [];

    for (let page = 1; page <= maxPages; page++) {
      const { data } = await kit.rest.issues.listForRepo({
        owner,
        repo,
        state: "all",
        since: sinceIso,
        sort: "updated",
        direction: "desc",
        per_page: 100,
        page,
      });
      for (const item of data) {
        items.push({
          number: item.number,
          title: item.title ?? "",
          isPr: !!item.pull_request,
          // `pull_request.merged_at` is the ONLY place this endpoint reveals a
          // merge; `state: "closed"` alone cannot distinguish merged from
          // abandoned, and those are opposite facts in a digest.
          mergedAt: item.pull_request?.merged_at ?? null,
          createdAt: item.created_at,
          closedAt: item.closed_at ?? null,
          draft: !!item.draft,
          authorLogin: item.user?.login ?? "",
          labels: (item.labels ?? [])
            .map((l) => (typeof l === "string" ? l : l.name ?? ""))
            .filter(Boolean),
          htmlUrl: item.html_url ?? "",
        });
      }
      if (data.length < 100) break;
    }
    return items;
  }

  /**
   * The week's actual CONTENT — the merged pull requests, the issues opened and
   * the issues closed, each with its text — in ONE GraphQL request.
   *
   * This is the companion to {@link listRepoActivitySince}, not a replacement:
   * that method answers "how many", this one answers "which, and about what".
   * They stay separate because the counts are load-bearing and long-tested,
   * while everything here is enrichment that must be free to fail (see
   * `cron/repo-digest.ts`).
   *
   * **Why `search` rather than the REST list.** `listRepoActivitySince` filters
   * on `updated_at` and pages by it, so a pull request merged on Monday and
   * untouched since ranks below any three-month-old issue somebody commented on
   * Friday. For a *count* that doesn't matter (the caller re-tests each item's
   * own timestamps); for a *list* it is the difference between reporting the
   * week and reporting a sample of it. `search` filters on the field that
   * actually defines each list — `merged:`, `created:`, `closed:` — so the first
   * N results are the right N.
   *
   * Three aliased searches ride in one query and cost one rate-limit point
   * between them. `bodyText` is GitHub's own markdown-flattened rendering, so
   * the caller excerpts prose instead of `<details>` blocks and HTML comments.
   *
   * **`closes` is a list of CANDIDATES, not of facts.** GitHub reports every
   * issue linked to the pull request, by keyword or through the Development
   * sidebar, whether or not the merge is what closed it — an issue closed by
   * hand days earlier still appears. Deciding which of them the merge actually
   * closed needs the timestamps, so they are returned unjudged and
   * `attributeClosures()` (`cron/repo-digest.ts`) makes the call.
   */
  async listRepoDigestDetail(
    owner: string,
    repo: string,
    sinceIso: string,
    opts: { first?: number } = {},
  ): Promise<RepoDigestDetail> {
    const kit = await this.kit(owner);
    // Search caps a page at 100; the caller wants far fewer than that.
    const first = Math.min(Math.max(opts.first ?? 30, 1), 100);
    const scope = `repo:${owner}/${repo}`;

    const res = await kit.graphql<GraphQlDigestSearch>(
      `query($merged: String!, $opened: String!, $closed: String!, $first: Int!) {
         merged: search(query: $merged, type: ISSUE, first: $first) {
           nodes {
             ... on PullRequest {
               number title url mergedAt bodyText
               author { login __typename }
               labels(first: 10) { nodes { name } }
               closingIssuesReferences(first: 10) {
                 nodes { number title url closedAt state repository { nameWithOwner } }
               }
             }
           }
         }
         opened: search(query: $opened, type: ISSUE, first: $first) {
           nodes {
             ... on Issue {
               number title url createdAt bodyText
               author { login __typename }
               labels(first: 10) { nodes { name } }
             }
           }
         }
         closed: search(query: $closed, type: ISSUE, first: $first) {
           nodes {
             ... on Issue {
               number title url closedAt stateReason bodyText
               author { login __typename }
               labels(first: 10) { nodes { name } }
             }
           }
         }
       }`,
      {
        merged: `${scope} is:pr is:merged merged:>=${sinceIso}`,
        opened: `${scope} is:issue created:>=${sinceIso}`,
        closed: `${scope} is:issue closed:>=${sinceIso}`,
        first,
      },
    );

    const merged = (res.merged?.nodes ?? [])
      .filter((n): n is GraphQlMergedPr => !!n?.mergedAt)
      .map((n) => ({
        ...baseDetail(n),
        mergedAt: n.mergedAt,
        closes: (n.closingIssuesReferences?.nodes ?? [])
          .filter((c): c is NonNullable<typeof c> => !!c?.number)
          .map((c) => ({
            number: c.number,
            title: c.title ?? "",
            url: c.url ?? "",
            closedAt: c.closedAt ?? null,
            repo: c.repository?.nameWithOwner ?? "",
          })),
      }));

    const opened = (res.opened?.nodes ?? [])
      .filter((n): n is GraphQlIssue => !!n?.number)
      .map((n) => ({ ...baseDetail(n), createdAt: n.createdAt ?? "" }));

    const closed = (res.closed?.nodes ?? [])
      .filter((n): n is GraphQlIssue => !!n?.number && !!n.closedAt)
      .map((n) => ({
        ...baseDetail(n),
        closedAt: n.closedAt as string,
        stateReason: n.stateReason ?? null,
      }));

    return { merged, opened, closed };
  }

  /**
   * The repo's default branch (e.g. `main`, `master`, `develop`). Used to
   * scope build runs to the real base branch instead of assuming `main` — a
   * `master`-default repo otherwise breaks every `git ... main..HEAD` the
   * reviewer runs. See the `baseBranch` plumbing in src/server.ts.
   */
  async getDefaultBranch(owner: string, repo: string): Promise<string> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.repos.get({ owner, repo });
    return data.default_branch;
  }

  /**
   * The repository GitHub serves under `owner/repo` now: its numeric `id`
   * (stable across renames and never reused, unlike the name) and whether it
   * is public — `"public"`, `"private"` or `"internal"` (an enterprise repo
   * visible to the enterprise only). Throws when the repo can't be read (no
   * installation, 404, network error).
   */
  async getRepoIdentity(owner: string, repo: string): Promise<{ id: number; visibility: "public" | "private" | "internal" }> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.repos.get({ owner, repo });
    const visibility = data.private
      ? data.visibility === "internal" ? "internal" : "private"
      : data.visibility === "internal" || data.visibility === "private" ? data.visibility : "public";
    return { id: Number(data.id), visibility };
  }

  /**
   * Fetch a repo's committed `.lastlight/` subtree — its per-repo configuration
   * layer (issue #180) — from the repo's **default branch**.
   *
   * SECURITY — the default branch is the entire trust model here. This subtree
   * can re-point models, disable workflows and add approval gates for every run
   * against the repo, so it must only ever be read from a ref that already
   * passed the repo's own review/branch-protection. It is resolved live from the
   * repo metadata on every call (never assumed to be `main`), and NEVER read
   * from a PR head or from the sandbox checkout — otherwise a pull request could
   * rewrite the configuration of the agent reviewing it.
   *
   * Cheap by design, because a cron fanning out over N repos calls this N times:
   *  - `options.etag` (the previous call's root-tree ETag) short-circuits an
   *    untouched repo at a conditional 304 — 3 requests (repo, branch ref,
   *    tree), no downloads.
   *  - `options.treeSha` (the previous `.lastlight/` tree SHA) short-circuits a
   *    repo that has committed elsewhere since. A git tree SHA is the content
   *    hash of the whole subtree, so equality means byte-identical.
   *  - a repo with no `.lastlight/` returns `{ status: "absent" }` — the common
   *    case is a normal negative result, not an exception.
   * Only when both conditionals miss does it download blobs, bounded by
   * `maxFiles` / `maxBytes` so a hostile repo can't make the harness pull an
   * unbounded tree.
   *
   * Lives on the client (rather than raw octokit at the call site) because the
   * evals harness swaps this whole seam for fixtures.
   */
  async fetchRepoConfigTree(
    owner: string,
    repo: string,
    options: RepoConfigTreeOptions = {},
  ): Promise<RepoConfigTreeResult> {
    const kit = await this.kit(owner);
    const maxFiles = options.maxFiles ?? REPO_CONFIG_DEFAULT_MAX_FILES;
    const maxBytes = options.maxBytes ?? REPO_CONFIG_DEFAULT_MAX_BYTES;

    // The trust ref. Resolved every time — a repo can rename its default branch,
    // and caching the name would silently keep reading a stale (possibly
    // unprotected) ref.
    const { data: repoData } = await kit.rest.repos.get({ owner, repo });
    const defaultBranch = repoData.default_branch;

    // Pin the trust ref to the BRANCH: resolve `refs/heads/<default>` to its
    // commit and read the tree by that SHA. A bare name passed as `tree_sha`
    // is ambiguous — a tag of the same name could be read instead.
    let commitSha: string;
    try {
      const { data: ref } = await kit.rest.git.getRef({ owner, repo, ref: `heads/${defaultBranch}` });
      commitSha = ref.object.sha;
    } catch (err: unknown) {
      const status = httpStatus(err);
      // 404 / 409: no commits on the branch yet (an empty repo).
      if (status === 404 || status === 409) return { status: "absent", defaultBranch };
      throw err;
    }

    // Conditional read of the branch's root tree. `If-None-Match` is only worth
    // sending when we also hold the previous tree SHA — a 304 tells us "nothing
    // changed", which we can only turn into a useful answer if we can name what
    // didn't change.
    const conditional = options.etag && options.treeSha;
    let rootTree;
    try {
      rootTree = await kit.rest.git.getTree({
        owner,
        repo,
        tree_sha: commitSha,
        ...(conditional ? { headers: { "if-none-match": options.etag! } } : {}),
      });
    } catch (err: unknown) {
      const status = httpStatus(err);
      // octokit surfaces a conditional-request hit as a thrown HttpError with
      // status 304 (anything non-2xx throws) — that's the cheap path, not a
      // failure. `If-None-Match` is only ever sent alongside a stored tree SHA
      // (see `conditional` above), so there is always one to hand back.
      if (status === 304 && options.treeSha) {
        return { status: "not-modified", defaultBranch, treeSha: options.treeSha, etag: options.etag };
      }
      // 404 = no commits yet (a brand-new empty repo); 409 = "Git Repository is
      // empty". Neither is an error worth propagating — there is simply no
      // config to read.
      if (status === 404 || status === 409) return { status: "absent", defaultBranch };
      throw err;
    }
    const etag = typeof rootTree.headers?.etag === "string" ? rootTree.headers.etag : undefined;

    const dirEntry = rootTree.data.tree.find((e) => e.path === REPO_CONFIG_DIR && e.type === "tree");
    if (!dirEntry?.sha) return { status: "absent", defaultBranch };
    const treeSha = dirEntry.sha;
    // Content-exact conditional: same subtree SHA ⇒ same bytes, whatever else
    // the repo committed since.
    if (options.treeSha && options.treeSha === treeSha) {
      return { status: "not-modified", defaultBranch, treeSha, etag };
    }

    let subtree;
    try {
      subtree = await kit.rest.git.getTree({
        owner,
        repo,
        tree_sha: treeSha,
        recursive: "1",
      });
    } catch (err: unknown) {
      if (httpStatus(err) === 404) return { status: "absent", defaultBranch };
      throw err;
    }

    const files: RepoConfigFile[] = [];
    let bytes = 0;
    let truncated = subtree.data.truncated === true;
    for (const entry of subtree.data.tree) {
      // `commit` entries are submodules (no blob to read); `tree` entries are
      // directories, implied by their children's paths.
      if (entry.type !== "blob" || !entry.path || !entry.sha) continue;
      if (options.includePath && !options.includePath(entry.path)) continue;
      const size = typeof entry.size === "number" ? entry.size : 0;
      if (files.length >= maxFiles || bytes + size > maxBytes) {
        // Stop materializing rather than throwing: the caller decides how to
        // report an over-cap repo, and a partial tree is still flagged.
        truncated = true;
        continue;
      }
      const { data: blob } = await kit.rest.git.getBlob({ owner, repo, file_sha: entry.sha });
      const content = Buffer.from(blob.content ?? "", (blob.encoding as BufferEncoding) ?? "base64");
      // Re-check against the ACTUAL length. `entry.size` is absent on some tree
      // entries and defaults to 0 above, so the pre-check degrades to
      // `bytes + 0 > maxBytes` and would admit a blob of any size.
      // `sanitizeRepoFiles` applies the cap again downstream, but this one is
      // meant to hold on its own. `continue`, not `break`, for the same reason
      // as above: a later small file is still admissible.
      if (bytes + content.length > maxBytes) {
        truncated = true;
        continue;
      }
      bytes += content.length;
      // Record the true size, not the (possibly absent, possibly wrong) size
      // the tree reported — downstream cap checks key off this.
      files.push({ path: entry.path, mode: entry.mode ?? "100644", size: content.length, content });
    }

    return { status: "ok", defaultBranch, treeSha, etag, files, truncated };
  }

  /** Convenience: fetch only the PR's head commit SHA. Used by check-run code. */
  async getPullRequestHeadSha(owner: string, repo: string, pullNumber: number): Promise<string> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.pulls.get({
      owner,
      repo,
      pull_number: pullNumber,
    });
    return data.head.sha;
  }

  /**
   * Create a Check Run on a PR's head commit. Returns the new check_run id so
   * the caller can later transition it from `in_progress` → `completed` with
   * a conclusion. Repos that enable "Require status checks to pass" with
   * `name` in their list will gate merges on the eventual conclusion.
   *
   * Requires the GitHub App to have `Checks: Read and write` permission.
   *
   * `status` defaults to `in_progress` (the historical behaviour). The other
   * two exist for the review PLACEHOLDERS: `queued` says "waiting for CI"
   * under `review.trigger: after-checks`, and `completed` + `conclusion:
   * neutral` says "available on request" under `on-request` — see
   * `reviewCheckPlacement` in ../pr-decisions.ts.
   */
  async createCheckRun(
    owner: string,
    repo: string,
    headSha: string,
    name: string,
    options: {
      status?: "queued" | "in_progress" | "completed";
      conclusion?: "success" | "failure" | "neutral" | "cancelled" | "timed_out" | "action_required" | "skipped";
      detailsUrl?: string;
      output?: { title: string; summary: string };
    } = {},
  ): Promise<number> {
    const kit = await this.kit(owner);
    const status = options.status ?? "in_progress";
    const { data } = await kit.rest.checks.create({
      owner,
      repo,
      name,
      head_sha: headSha,
      status,
      // `queued` has not started, so it must not claim a start time.
      ...(status === "queued" ? {} : { started_at: new Date().toISOString() }),
      ...(status === "completed"
        ? { conclusion: options.conclusion ?? "neutral", completed_at: new Date().toISOString() }
        : {}),
      ...(options.detailsUrl ? { details_url: options.detailsUrl } : {}),
      ...(options.output ? { output: options.output } : {}),
    });
    return toSafeId(data.id);
  }

  /**
   * Update an existing Check Run — typically to transition `in_progress` →
   * `completed` with a conclusion. Conclusion values that branch protection
   * treats as passing: `success`, `neutral`, `skipped`. Failing: `failure`,
   * `cancelled`, `timed_out`, `action_required`.
   */
  async updateCheckRun(
    owner: string,
    repo: string,
    checkRunId: number,
    update: {
      status?: "queued" | "in_progress" | "completed";
      conclusion?:
        | "success"
        | "failure"
        | "neutral"
        | "cancelled"
        | "timed_out"
        | "action_required"
        | "skipped";
      /** Sets the check's "Details" link (e.g. the dashboard run deep link). */
      detailsUrl?: string;
      output?: { title: string; summary: string };
    },
  ): Promise<void> {
    const kit = await this.kit(owner);
    await kit.rest.checks.update({
      owner,
      repo,
      check_run_id: checkRunId,
      ...(update.status ? { status: update.status } : {}),
      ...(update.conclusion ? { conclusion: update.conclusion } : {}),
      ...(update.status === "completed" ? { completed_at: new Date().toISOString() } : {}),
      ...(update.detailsUrl ? { details_url: update.detailsUrl } : {}),
      ...(update.output ? { output: update.output } : {}),
    });
  }

  /**
   * Find the bot's most recent review on this PR's current head commit. Used
   * after a pr-review workflow finishes to derive the check-run conclusion
   * from the review the agent actually posted (APPROVE / REQUEST_CHANGES /
   * COMMENT). Returns null when the bot hasn't reviewed this SHA yet.
   *
   * `botLogin` defaults to `last-light[bot]` so the lookup matches App-auth'd
   * reviews regardless of how the agent identified itself.
   */
  /**
   * One review of a pull request, by id: its state, body and the commit it
   * was submitted against. Null when GitHub has no such review on the PR.
   */
  async getPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    reviewId: number,
  ): Promise<{ state: string; body: string | null; commitId: string | null } | null> {
    const kit = await this.kit(owner);
    try {
      const { data } = await kit.rest.pulls.getReview({ owner, repo, pull_number: pullNumber, review_id: reviewId });
      return { state: data.state, body: data.body ?? null, commitId: data.commit_id ?? null };
    } catch (err: unknown) {
      if ((err as { status?: number })?.status === 404) return null;
      throw err;
    }
  }

  async getLatestBotReview(
    owner: string,
    repo: string,
    pullNumber: number,
    headSha: string,
    botLogin = "last-light[bot]",
  ): Promise<{ state: string; body: string | null; submittedAt: string | null } | null> {
    return (await this.getBotReviewHistory(owner, repo, pullNumber, headSha, botLogin)).atHead;
  }

  /**
   * Both facts one pass over `pulls.listReviews` can answer about OUR reviews:
   * the one on the current head (`atHead`, what {@link getLatestBotReview}
   * returns) and the most recent one at ANY head (`latest`, with the SHA it was
   * submitted against).
   *
   * `latest` is what the generated-only re-review gate keys on (issue #271):
   * "what did we last actually SAY, and what has changed since?". It has to be
   * the POSTED review rather than the last SHA we ran a review at — a run whose
   * `post-review` skipped (a stale head, an agent `skip`) said nothing, so its
   * SHA must not become the baseline a later push is diffed against, or the
   * change it never reviewed would be suppressed forever.
   *
   * One paginated call serves both, so the extra fact is free.
   *
   * `opts.ownIds`: when given, `atHead` and `latest` come only from a review
   * whose id is in it (the harness's review record) and that is not
   * DISMISSED, so a review another holder of a bot token submitted under the
   * bot's account is not taken for one the harness posted. `atHeadAll` stays
   * every bot review on the head.
   */
  async getBotReviewHistory(
    owner: string,
    repo: string,
    pullNumber: number,
    headSha: string,
    botLogin = "last-light[bot]",
    opts: { ownIds?: ReadonlySet<number> } = {},
  ): Promise<{
    atHead: { id: number | null; state: string; body: string | null; submittedAt: string | null } | null;
    latest: { state: string; sha: string; body: string | null; submittedAt: string | null } | null;
    /**
     * Every review by `botLogin` on `headSha`, newest first, with its body as
     * GitHub holds it (the harness's intent marker included): what
     * `publishReviewPost` searches for this run's own review. The bodies of
     * `atHead` and `latest` have the marker removed.
     */
    atHeadAll?: Array<{ id: number | null; state: string; body: string | null; submittedAt: string | null }>;
    /**
     * Humans whose standing verdict is CHANGES_REQUESTED — their latest
     * APPROVED / CHANGES_REQUESTED / DISMISSED review, which is how GitHub
     * itself reads it (a later COMMENTED review does not lift a change
     * request). `post-review` never APPROVEs over one of these.
     */
    changesRequestedBy: string[];
  }> {
    const kit = await this.kit(owner);
    const reviews = await kit.paginate(kit.rest.pulls.listReviews, {
      owner,
      repo,
      pull_number: pullNumber,
      per_page: 100,
    });
    const standing = new Map<string, string>();
    for (const r of reviews) {
      const login = r.user?.login;
      if (!login || login === botLogin || r.user?.type === "Bot") continue;
      if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED") standing.set(login, r.state);
    }
    const changesRequestedBy = [...standing].filter(([, state]) => state === "CHANGES_REQUESTED").map(([login]) => login);
    // Reviews are returned oldest-first; iterate newest-first to pick the most
    // recent one tied to this SHA. `commit_id` on a review is the head sha at
    // the time the review was submitted, which is exactly the discriminator
    // we want — re-pushes invalidate stale reviews here naturally.
    let atHead: { id: number | null; state: string; body: string | null; submittedAt: string | null } | null = null;
    let latest: { state: string; sha: string; body: string | null; submittedAt: string | null } | null = null;
    const atHeadAll: Array<{ id: number | null; state: string; body: string | null; submittedAt: string | null }> = [];
    for (let i = reviews.length - 1; i >= 0; i--) {
      const r = reviews[i]!;
      if (r.user?.login !== botLogin) continue;
      const counts =
        !opts.ownIds || (opts.ownIds.has(Number(r.id)) && String(r.state).toUpperCase() !== "DISMISSED");
      if (r.commit_id === headSha) {
        atHeadAll.push({ id: Number.isSafeInteger(Number(r.id)) ? Number(r.id) : null, state: r.state, body: r.body ?? null, submittedAt: r.submitted_at ?? null });
      }
      if (!counts) continue;
      if (!latest && r.commit_id) {
        latest = {
          state: r.state,
          sha: r.commit_id,
          body: stripReviewIntentMarker(r.body ?? null),
          submittedAt: r.submitted_at ?? null,
        };
      }
      if (!atHead && r.commit_id === headSha) {
        atHead = { id: Number.isSafeInteger(Number(r.id)) ? Number(r.id) : null, state: r.state, body: stripReviewIntentMarker(r.body ?? null), submittedAt: r.submitted_at ?? null };
      }
    }
    return { atHead, latest, atHeadAll, changesRequestedBy };
  }

  /**
   * The file paths that differ between two commits on this repo, or `null` when
   * the answer cannot be trusted.
   *
   * `null` — not `[]` — for every degraded case, because the one caller (the
   * generated-only re-review gate, issue #271) asks "is EVERY changed path
   * derived?" and an empty list would answer that vacuously yes and suppress a
   * review. GitHub's compare endpoint caps `files` at 300 entries, so a
   * truncated response is degraded too; a 300-file push is materially different
   * by any reading anyway.
   *
   * ANCESTRY: the delta counts only when `baseSha` is an ancestor of `headSha`
   * (compare `status === "ahead"`). Then the three-dot diff GitHub computes
   * from the merge base IS the two-dot diff `baseSha..headSha`, because the
   * merge base is `baseSha` itself. After a force-push to a history that no
   * longer contains `baseSha` (`diverged`, `behind`, `identical`), the
   * three-dot diff would start from an older merge base and leave out commits
   * the reviewed tree had, so the answer is `null` and a full review runs.
   *
   * RENAMES: a renamed or copied entry contributes its old path
   * (`previous_filename`) as well as its new one.
   */
  async getChangedPathsBetween(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
  ): Promise<string[] | null> {
    const kit = await this.kit(owner);
    const res = await kit.rest.repos.compareCommitsWithBasehead({
      owner,
      repo,
      basehead: `${baseSha}...${headSha}`,
    });
    if (res.data.status !== "ahead") return null;
    const files = res.data.files;
    if (!files || files.length >= 300) return null;
    // A renamed or copied file is one entry with the new path in `filename`
    // and the old one in `previous_filename`. Both count: a rename moves code
    // out of a reviewed path, so judging only the new path would let a move
    // into a generated-looking name pass as generated.
    return files.flatMap((f) =>
      f.previous_filename && f.previous_filename !== f.filename ? [f.filename, f.previous_filename] : [f.filename],
    );
  }

  /**
   * One file's content at a commit, read only when it is at most `maxBytes`.
   *
   * `absent` for a path that does not exist at `ref` (or is not a regular
   * file); `too-large` when the blob is over the cap, before any download of
   * it. The contents API inlines files up to 1 MB; a larger one under the cap
   * is read through the blob API by its SHA.
   */
  async getFileAtRef(
    owner: string,
    repo: string,
    path: string,
    ref: string,
    maxBytes: number,
  ): Promise<{ status: "ok"; content: string } | { status: "absent" } | { status: "too-large" }> {
    const kit = await this.kit(owner);
    let data: unknown;
    try {
      ({ data } = await kit.rest.repos.getContent({ owner, repo, path, ref }));
    } catch (err: unknown) {
      if (httpStatus(err) === 404) return { status: "absent" };
      throw err;
    }
    if (!data || Array.isArray(data) || typeof data !== "object") return { status: "absent" };
    const file = data as { type?: string; size?: number; content?: string; encoding?: string; sha?: string };
    if (file.type !== "file") return { status: "absent" };
    if (typeof file.size !== "number" || file.size > maxBytes) return { status: "too-large" };
    let buf: Buffer;
    if (file.encoding === "base64" && typeof file.content === "string" && (file.content.length > 0 || file.size === 0)) {
      buf = Buffer.from(file.content, "base64");
    } else {
      if (!file.sha) return { status: "too-large" };
      const { data: blob } = await kit.rest.git.getBlob({ owner, repo, file_sha: file.sha });
      buf = Buffer.from(blob.content ?? "", (blob.encoding as BufferEncoding) ?? "base64");
    }
    if (buf.length > maxBytes) return { status: "too-large" };
    return { status: "ok", content: buf.toString("utf8") };
  }

  /**
   * A hash of the PR's OWN contribution at one commit — the three-dot diff
   * `baseRef...sha`, file by file, patch by patch.
   *
   * The question this exists to answer is "did the author's change move?", and
   * a merge commit is the case that makes it hard: `Merge branch 'main' into
   * feature` produces a new head SHA and, compared against the last reviewed
   * SHA, a delta of every file main brought in — hundreds of hand-written ones
   * on a busy repo. {@link getChangedPathsBetween} therefore reports a large
   * authored delta for a push that changed nothing the author wrote, and the
   * generated-only gate correctly refuses to suppress it. Comparing the
   * three-dot diff at two head SHAs asks the question directly instead: equal
   * fingerprints mean the merged patch is byte-identical, which is true of a
   * clean merge from the base, a rebase that preserves the tree, and an empty
   * force-push — and false, correctly, when the base touched a file the PR also
   * touches, because the merged patch then genuinely differs.
   *
   * `null` — never a hash — for every degraded read, the same discipline
   * {@link getChangedPathsBetween} documents and for a stronger reason: the one
   * caller turns equality into a SKIP, so a hash computed over a partial answer
   * could suppress a review of a change nobody ever read. GitHub truncates
   * `files` at 300 entries and omits `patch` on binary and very large files, so
   * either shape is "unknown", and unknown must dispatch.
   */
  async getPrDiffFingerprint(
    owner: string,
    repo: string,
    baseRef: string,
    sha: string,
  ): Promise<string | null> {
    const kit = await this.kit(owner);
    const res = await kit.rest.repos.compareCommitsWithBasehead({
      owner,
      repo,
      basehead: `${baseRef}...${sha}`,
    });
    const files = res.data.files;
    if (!files || files.length >= 300) return null;
    const hash = createHash("sha256");
    for (const f of files) {
      // A file GitHub declined to give us a patch for makes the WHOLE
      // fingerprint unusable: two different binaries would hash identically,
      // and "the diff did not change" would then be a claim about the files we
      // could read rather than about the diff.
      if (typeof f.patch !== "string") return null;
      // Status, previous path and result blob sha go in beside the path and
      // patch: a rename of a different base file to the same path can carry an
      // identical patch, and must not read as the same diff.
      for (const part of [f.filename, f.status ?? "", f.previous_filename ?? "", f.sha ?? "", f.patch]) {
        hash.update(part);
        hash.update("\0");
      }
    }
    return hash.digest("hex");
  }

  /**
   * The paths this pull request changes — the CANDIDATE SET that forms the
   * second end of every `spec` obligation
   * (`docs/plans/deterministic-pr-levers.md` §Decisions, D7).
   *
   * The same set `git diff --name-only origin/<base>...HEAD` yields, read from
   * the API because the snapshot is resolved at the dispatch choke point, before
   * any checkout exists. It is deliberately NOT
   * {@link getChangedPathsBetween}: that answers "what moved since our last
   * review" and returns `null` on truncation because its caller asks a
   * completeness question. This one asks "where could the change have landed",
   * for which a truncated list is still a usable candidate set — so it returns
   * what it read, capped, and the caller says so in the rendered block.
   *
   * `null` means the read FAILED, which is a different fact from "this PR
   * changes nothing" and must stay distinguishable (locked decision 6).
   */
  async listPullRequestFilePaths(
    owner: string,
    repo: string,
    pullNumber: number,
    opts: { max?: number } = {},
  ): Promise<string[] | null> {
    const max = Math.min(Math.max(opts.max ?? 100, 1), 100);
    const kit = await this.kit(owner);
    const res = await kit.rest.pulls.listFiles({
      owner,
      repo,
      pull_number: pullNumber,
      per_page: max,
    });
    if (!Array.isArray(res.data)) return null;
    return res.data.map((f) => f.filename).filter((p): p is string => typeof p === "string" && !!p);
  }

  /**
   * The issues this pull request would CLOSE, with their titles and bodies —
   * "what was asked", which is the first end of every `spec` obligation.
   *
   * GitHub's own linkage, not our regex: `closingIssuesReferences` covers both
   * the `Closes #12` keywords in the body and issues linked by hand through the
   * Development sidebar. One GraphQL request costs one rate-limit point and
   * carries the bodies, where the REST route would be a search plus one
   * `GET /issues/:n` per hit.
   *
   * The bodies are what a prompt renders, so they are bounded HERE rather than
   * at each reader: an issue body is arbitrary user text and the snapshot that
   * holds it is persisted verbatim on the run context.
   *
   * Throws on a transport/GraphQL error — every caller is best-effort and
   * records the failure rather than silently reading `[]`, which would be
   * indistinguishable from "this PR closes nothing".
   */
  async listPullRequestClosingIssues(
    owner: string,
    repo: string,
    pullNumber: number,
    opts: { first?: number; maxBodyChars?: number } = {},
  ): Promise<LinkedIssueRead[]> {
    const first = Math.min(Math.max(opts.first ?? 5, 1), 10);
    const maxBody = Math.max(opts.maxBodyChars ?? 4000, 200);
    const kit = await this.kit(owner);
    const res = await kit.graphql<GraphQlClosingIssues>(
      `query($owner: String!, $repo: String!, $number: Int!, $first: Int!) {
         repository(owner: $owner, name: $repo) {
           pullRequest(number: $number) {
             closingIssuesReferences(first: $first) {
               nodes { number title url state body }
             }
           }
         }
       }`,
      { owner, repo, number: pullNumber, first },
    );
    const nodes = res.repository?.pullRequest?.closingIssuesReferences?.nodes ?? [];
    return nodes
      .filter((n): n is NonNullable<typeof n> => !!n && typeof n.number === "number")
      .map((n) => ({
        number: n.number,
        title: (n.title ?? "").slice(0, 300),
        url: n.url ?? "",
        state: n.state ?? "",
        body: (n.body ?? "").slice(0, maxBody),
      }));
  }

  /**
   * The PR's prior conversation: the last 30 reviews, every inline review
   * thread (resolution is GraphQL-only — REST has no `isResolved`; paged
   * {@link DISCUSSION_THREADS_PAGE} at a time, up to
   * {@link DISCUSSION_THREADS_MAX_PAGES} pages, both overridable) with their
   * first 5 comments, and the last 30 top-level comments — ONE request for a PR
   * with ≤ one page of threads. Read by `resolveSpecContext` only with the
   * analysis pipeline on, so the `sites` engine's `select` can see what was
   * already raised — the one thing the old reviewer's skill read that the
   * pipeline did not.
   */
  async getPullRequestDiscussion(
    owner: string,
    repo: string,
    pullNumber: number,
    opts: { maxBodyChars?: number; threadPageSize?: number; threadMaxPages?: number } = {},
  ): Promise<PrDiscussionRead> {
    const maxBody = Math.max(opts.maxBodyChars ?? 1500, 200);
    // GitHub's GraphQL `first` max is 100; below 1 is not a page.
    const pageSize = Math.min(Math.max(opts.threadPageSize ?? DISCUSSION_THREADS_PAGE, 1), 100);
    const maxPages = Math.max(opts.threadMaxPages ?? DISCUSSION_THREADS_MAX_PAGES, 1);
    const kit = await this.kit(owner);
    const res = await kit.graphql<GraphQlPrDiscussion>(
      `query($owner: String!, $repo: String!, $number: Int!, $pageSize: Int!) {
         repository(owner: $owner, name: $repo) {
           pullRequest(number: $number) {
             author { login }
             reviews(last: 30) { nodes { author { __typename login } state body submittedAt } }
             reviewThreads(first: $pageSize) {
               pageInfo { hasNextPage endCursor }
               nodes {
                 path line originalLine startLine originalStartLine diffSide isResolved isOutdated resolvedBy { login }
                 comments(first: 5) { nodes { author { __typename login } body diffHunk } }
               }
             }
             comments(last: 30) { nodes { author { __typename login } body createdAt } }
           }
         }
       }`,
      { owner, repo, number: pullNumber, pageSize },
    );
    const pr = res.repository?.pullRequest;
    const who = (a: GraphQlAuthor | null | undefined) => ({ author: a?.login ?? "ghost", isBot: a?.__typename === "Bot" });
    const cut = (b: string | null | undefined) => (b ?? "").slice(0, maxBody);
    const sliceHunkTail = (hunk: string, max = 4000): string => {
      if (hunk.length <= max) return hunk;
      const tail = hunk.slice(-max);
      const nl = tail.indexOf("\n");
      return nl !== -1 ? tail.slice(nl + 1) : tail;
    };
    const nodes = <T>(c: { nodes?: Array<T | null> | null } | null | undefined): T[] =>
      (c?.nodes ?? []).filter((n): n is T => !!n);

    // `reviewThreads` is oldest-first and a long-lived PR outgrows one page —
    // and the threads a re-review most needs (the ones a maintainer just
    // resolved) are the NEWEST. Follow the cursor so they are seen; the read
    // is `truncated` only when the page cap, not the PR, ran out.
    let threadNodes = nodes(pr?.reviewThreads);
    let page = pr?.reviewThreads?.pageInfo;
    for (let fetched = 1; page?.hasNextPage === true && page.endCursor && fetched < maxPages; fetched++) {
      const next = await kit.graphql<GraphQlPrDiscussion>(
        `query($owner: String!, $repo: String!, $number: Int!, $after: String!, $pageSize: Int!) {
           repository(owner: $owner, name: $repo) {
             pullRequest(number: $number) {
               reviewThreads(first: $pageSize, after: $after) {
                 pageInfo { hasNextPage endCursor }
                 nodes {
                   path line originalLine startLine originalStartLine diffSide isResolved isOutdated resolvedBy { login }
                   comments(first: 5) { nodes { author { __typename login } body diffHunk } }
                 }
               }
             }
           }
         }`,
        { owner, repo, number: pullNumber, after: page.endCursor, pageSize },
      );
      const more = next.repository?.pullRequest?.reviewThreads;
      threadNodes = threadNodes.concat(nodes(more));
      page = more?.pageInfo;
    }
    return {
      reviews: nodes(pr?.reviews).map((r) => ({ ...who(r.author), state: r.state ?? "", body: cut(r.body), submittedAt: r.submittedAt ?? null })),
      threads: threadNodes.map((t) => ({
        path: t.path ?? "",
        line: typeof t.line === "number" ? t.line : null,
        ...(typeof t.originalLine === "number" ? { originalLine: t.originalLine } : {}),
        ...(typeof t.startLine === "number" ? { startLine: t.startLine } : {}),
        ...(typeof t.originalStartLine === "number" ? { originalStartLine: t.originalStartLine } : {}),
        ...(typeof t.diffSide === "string" ? { diffSide: t.diffSide } : {}),
        isResolved: t.isResolved === true,
        isOutdated: t.isOutdated === true,
        resolvedBy: t.resolvedBy?.login ?? null,
        comments: nodes(t.comments).map((c, idx) => ({
          ...who(c.author),
          body: cut(c.body),
          ...(idx === 0 && typeof c.diffHunk === "string" && c.diffHunk ? { diffHunk: sliceHunkTail(c.diffHunk) } : {}),
        })),
      })),
      ...(pr?.author?.login ? { prAuthor: pr.author.login } : {}),
      threadsTruncated: page?.hasNextPage === true,
      comments: nodes(pr?.comments).map((c) => ({ ...who(c.author), body: cut(c.body), createdAt: c.createdAt ?? null })),
    };
  }

  /**
   * Fetch a PR's unified diff (three-dot, base…head) as a string. Used by the
   * `post-review` action to anchor findings to changed lines — the harness runs
   * this in-process (not in the sandbox), so the diff comes from the API rather
   * than a local `git diff`, with no dependency on checkout/fetch state.
   */
  async getPullRequestDiff(owner: string, repo: string, pullNumber: number): Promise<string> {
    const kit = await this.kit(owner);
    const res = await kit.rest.pulls.get({
      owner,
      repo,
      pull_number: pullNumber,
      mediaType: { format: "diff" },
    });
    // With `format: diff` Octokit returns the raw diff as the response body,
    // typed as the JSON shape — cast through unknown.
    return res.data as unknown as string;
  }

  /**
   * Submit one formal PR review with an event (APPROVE / REQUEST_CHANGES /
   * COMMENT) plus optional line-anchored inline comments. `commitId` pins the
   * review to the reviewed head SHA. This is the single harness-side write for
   * PR reviews — the reviewer agent never submits; it writes findings and the
   * `post-review` action calls this. Throws on a non-2xx so the action can fail
   * the phase visibly (or retry body-only). Returns the review's id, which
   * the harness records (`handlers/review-record.ts`) so the review guard of a
   * concurrent run can tell it from one the harness did not post.
   */
  async createPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    review: { body: string; event: ReviewEvent; comments?: InlineComment[]; commitId?: string },
  ): Promise<{ id: number | null }> {
    const kit = await this.kit(owner);
    const res = await kit.rest.pulls.createReview({
      owner,
      repo,
      pull_number: pullNumber,
      body: review.body,
      event: review.event,
      ...(review.comments && review.comments.length ? { comments: review.comments } : {}),
      ...(review.commitId ? { commit_id: review.commitId } : {}),
    });
    const id = Number(res?.data?.id);
    return { id: Number.isSafeInteger(id) && id > 0 ? id : null };
  }

  /**
   * Every formal review `botLogin` has submitted on a PR, oldest first: the
   * review guard's read (`handlers/review-guard.ts`), which asks whether a
   * review appeared that the harness did not post.
   */
  async listBotReviews(
    owner: string,
    repo: string,
    pullNumber: number,
    botLogin = "last-light[bot]",
  ): Promise<Array<{ id: number; state: string; submittedAt: string | null; commitId: string | null }>> {
    const kit = await this.kit(owner);
    const reviews = await kit.paginate(kit.rest.pulls.listReviews, { owner, repo, pull_number: pullNumber, per_page: 100 });
    return reviews
      .filter((r) => r.user?.login === botLogin)
      .map((r) => ({ id: Number(r.id), state: r.state, submittedAt: r.submitted_at ?? null, commitId: r.commit_id ?? null }));
  }

  /**
   * Dismiss one review (`PUT …/reviews/{id}/dismissals`). GitHub dismisses
   * only an APPROVED or CHANGES_REQUESTED review; throws on a non-2xx.
   */
  async dismissPullRequestReview(owner: string, repo: string, pullNumber: number, reviewId: number, message: string): Promise<void> {
    const kit = await this.kit(owner);
    await kit.rest.pulls.dismissReview({ owner, repo, pull_number: pullNumber, review_id: reviewId, message });
  }

  /**
   * A user's permission on the repository (`GET …/collaborators/{user}/permission`):
   * `admin` | `write` | `read` | `none` (GitHub folds `maintain` into `write`
   * and `triage` into `read` here). Null when GitHub will not say (not a
   * collaborator, or the read failed): the caller treats that as no write access.
   */
  async getCollaboratorPermission(owner: string, repo: string, username: string): Promise<string | null> {
    try {
      const kit = await this.kit(owner);
      const res = await kit.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username });
      return typeof res.data.permission === "string" ? res.data.permission : null;
    } catch {
      return null;
    }
  }

  /**
   * Settle-aware check conclusion for a ref — the LIGHT counterpart to
   * {@link getFailedChecks} (no job-log download). The red-dependency-PR cron
   * uses it to decide whether to fire `dependabot-ci-fix` without pulling logs
   * for every candidate.
   *
   * It combines check_runs (GitHub Actions et al.) with the combined commit
   * status (classic contexts: CircleCI, external CI) so a repo whose CI reports
   * only via statuses — exactly the kind the live `check_suite` webhook never
   * sees — isn't invisible to the backstop. The status half is **additive**: an
   * App without `Commit statuses: read` still gets a verdict from the check
   * runs (issue #277; see {@link getChecksSummary}).
   *
   *   "none"    — no check_runs AND no status contexts (nothing to judge).
   *   "pending" — a check_run is queued/in_progress, or the combined status is
   *               pending with ≥1 context. We do NOT fire ci-fix mid-flight.
   *   "failing" — the suite has SETTLED (nothing pending) AND a check_run
   *               concluded failure/timed_out OR the combined status is
   *               failure/error. The conclusion set matches getFailedChecks so
   *               discovery and the fix prompt agree on what "red" means.
   *   "passing" — there ARE checks/statuses and none are failing or pending.
   */
  async getChecksConclusion(
    owner: string,
    repo: string,
    ref: string,
    opts: ChecksQueryOptions = {},
  ): Promise<"passing" | "failing" | "pending" | "none"> {
    return (await this.getChecksSummary(owner, repo, ref, opts)).state;
  }

  /**
   * {@link getChecksConclusion} plus the COUNT of checks behind the verdict, in
   * the same two API calls.
   *
   * `settledCount` exists because "passing" alone is not evidence of anything:
   * on a repo with no CI at all, `getChecksConclusion` returns `"none"` and a
   * repo with one trivial check returns `"passing"` — and the auto-merge
   * decision needs to tell "CI approved this" from "nothing looked at it"
   * (`dependencies.minSettledChecks`; see `mayMerge` in ../pr-decisions.ts and
   * 09-state-machine.md → D10). Deriving it in the client rather than at the
   * call site keeps it to ONE round trip: recomputing the count from a second
   * `listForRef` would double the cost of every PR-state resolution.
   *
   * A check run counts as settled when it has left queued/in_progress —
   * whatever it concluded. Status contexts are settled unless the combined
   * state is `pending`.
   *
   * The count is per CHECK, not per run: a check that has been re-run counts
   * once, because {@link latestPerCheck} has already discarded the superseded
   * attempts. That is the reading `dependencies.minSettledChecks` wants — it
   * asks how many distinct things looked at this SHA, and four re-runs of one
   * reviewer bot were never four independent opinions.
   */
  async getChecksSummary(
    owner: string,
    repo: string,
    ref: string,
    opts: ChecksQueryOptions = {},
  ): Promise<{
    state: "passing" | "failing" | "pending" | "none";
    settledCount: number;
    pendingCount: number;
    /**
     * When the ref's CI started being pending: the oldest `started_at` of a
     * still-pending check run, or `created_at` of a pending status context.
     * `null` unless `state` is `pending`, or when no pending entry carries a
     * timestamp. Dates the review sweep's grace window.
     */
    pendingSince?: string | null;
    /**
     * False when the commit-status leg could not be read (a missing
     * `Commit statuses: read`, a 5xx, a rate limit): `state` then judges the
     * ref on its check runs alone, which a trigger may act on but a merge
     * decision must not (`mayMerge`).
     */
    statusReadable: boolean;
  }> {
    const kit = await this.kit(owner);
    // `allSettled`, not `all` — the two legs need different permissions and
    // only one of them is load-bearing (issue #277). `getCombinedStatusForRef`
    // requires `Commit statuses: read`, which **`Checks: read` does not imply**
    // and which the setup docs omitted for a long time. Under `Promise.all` a
    // 403 on that leg discarded the check-runs result too — so an App missing
    // only `statuses` lost its ENTIRE CI signal, including the half it was
    // permitted to read, and every `pr.synchronize` / settle event read blind
    // while the run still recorded success. Check runs alone are a usable
    // signal, so the status leg degrades to "no status contexts" instead.
    const [checksRes, statusRes] = await Promise.allSettled([
      listAllCheckRuns(kit, owner, repo, ref),
      kit.rest.repos.getCombinedStatusForRef({ owner, repo, ref }),
    ]);
    if (checksRes.status === "rejected") throw checksRes.reason;
    const checks = { check_runs: checksRes.value.runs };
    const checksComplete = checksRes.value.complete;
    if (statusRes.status === "rejected") noteMissingCombinedStatus(owner, statusRes.reason);
    // The degraded shape is EMPTY, not green: `statuses: []` makes every use of
    // `state` below inert (both the pending and the failing test are gated on
    // there being contexts), so the ref is judged purely on its check runs and
    // the unreadable half can neither fail it nor pad `settledCount`.
    const statusReadable = statusRes.status === "fulfilled";
    const status: { state: string; statuses?: Array<unknown> } =
      statusRes.status === "fulfilled" ? statusRes.value.data : { state: "success", statuses: [] };
    // Drop OUR OWN check runs when the caller is deciding whether to TRIGGER
    // work — see {@link ChecksQueryOptions.excludeApp} — then collapse each
    // check to the run that survives a re-run ({@link latestPerCheck}), so a
    // job that was re-run green stops reporting the SHA red forever.
    const runs = latestPerCheck(excludingApp(checks.check_runs, opts));
    const statuses = status.statuses ?? [];

    const runPendingCount = runs.filter(
      (r) => r.status === "queued" || r.status === "in_progress",
    ).length;
    const statusPending = statuses.length > 0 && status.state === "pending";
    const pendingCount = runPendingCount + (statusPending ? statuses.length : 0);
    const settledCount = runs.length - runPendingCount + (statusPending ? 0 : statuses.length);

    if (runs.length === 0 && statuses.length === 0 && checksComplete) {
      return { state: "none", settledCount: 0, pendingCount: 0, statusReadable };
    }

    // Runs GitHub reported but the pages did not deliver are unknown, so the
    // ref cannot be judged settled: report `pending` (never `passing` or
    // `failing` from a partial read), dated from no particular entry.
    if (!checksComplete && runPendingCount === 0 && !statusPending) {
      const runFailingRead = runs.some(
        (r) => r.conclusion === "failure" || r.conclusion === "timed_out",
      );
      if (!runFailingRead) return { state: "pending", settledCount, pendingCount, pendingSince: null, statusReadable };
    }

    if (runPendingCount > 0 || statusPending) {
      const stamps = [
        ...runs
          .filter((r) => r.status === "queued" || r.status === "in_progress")
          .map((r) => r.started_at),
        ...(statusPending
          ? (statuses as Array<{ state?: string; created_at?: string | null }>)
              .filter((st) => st.state === "pending")
              .map((st) => st.created_at)
          : []),
      ].filter((t): t is string => typeof t === "string" && t.length > 0);
      const pendingSince = stamps.length > 0 ? stamps.reduce((a, b) => (a < b ? a : b)) : null;
      return { state: "pending", settledCount, pendingCount, pendingSince, statusReadable };
    }

    const runFailing = runs.some(
      (r) => r.conclusion === "failure" || r.conclusion === "timed_out",
    );
    const statusFailing = status.state === "failure" || status.state === "error";
    if (runFailing || statusFailing) return { state: "failing", settledCount, pendingCount, statusReadable };

    return { state: "passing", settledCount, pendingCount, statusReadable };
  }

  /**
   * The git AUTHOR NAME on a commit — not a GitHub login.
   *
   * This is the discriminator the fix state machine uses to answer "did WE push
   * this head, or did the world move?" (09-state-machine.md → S1, the attempt
   * table). It has to be the git author name because that is what
   * `git-auth.ts` stamps on the agent's own commits (`user.name = botLogin`),
   * and it is the same field `check_suite.head_commit.author.name` carries on
   * the webhook path — so the webhook and the cron agree by construction.
   *
   * Returns `""` when GitHub reports no author name, so callers get a value
   * that simply never equals `botLogin` rather than a null to branch on.
   */
  async getCommitAuthorName(owner: string, repo: string, ref: string): Promise<string> {
    const kit = await this.kit(owner);
    const { data } = await kit.rest.repos.getCommit({ owner, repo, ref });
    return data.commit?.author?.name ?? "";
  }

  /**
   * Check state of a PR's BASE branch head — a branch name is a valid `ref` for
   * the checks API, so this is {@link getChecksConclusion} pointed at the base
   * tip.
   *
   * It has its own name because the *question* is different: "is the PR at
   * fault, or was `main` already red?". A red base makes retrying the PR
   * pointless, and call sites asking that shouldn't have to know it's the same
   * query as "is this PR red".
   */
  async getBaseChecksState(
    owner: string,
    repo: string,
    baseRef: string,
    opts: ChecksQueryOptions = {},
  ): Promise<"passing" | "failing" | "pending" | "none"> {
    return this.getChecksConclusion(owner, repo, baseRef, opts);
  }

  /**
   * Structured CI failure evidence for a ref — the HEAVY counterpart to
   * {@link getChecksConclusion}: one Actions job-log download per failed check
   * run, plus the job and workflow-run metadata that says *where* it failed.
   *
   * Every Actions read here needs the App's optional `Actions: read`
   * permission. None of them is required: each degrades independently to
   * `undefined` / the annotation fallback, and the per-job + report-level
   * `logsAvailable` flags are what let the renderer say so out loud instead of
   * passing annotations off as job logs (issue #251).
   *
   * Throws if the check-run listing itself fails — a report cannot represent
   * "I couldn't look". {@link getFailedChecks} catches that for prompt callers.
   *
   * **Bounded on purpose.** `resolvePrState` awaits this synchronously on the
   * dispatch path a webhook handler takes, BEFORE any disposition is taken — so
   * it is paid in full even on dispatches that go on to skip as
   * `already-reviewed` / `on-hold` / `run-in-flight`. The check-run listing
   * is read in full ({@link listAllCheckRuns}), and the first cut of this method downloaded every
   * failed one's FULL log concurrently, uncapped and with no deadline: thirty
   * multi-megabyte strings resident at once, on a host with a 2 GB agent cap and
   * no swap. Hence {@link CI_LOG_FETCH_CONCURRENCY},
   * {@link CI_REPORT_DEADLINE_MS} and the byte cap inside
   * {@link extractErrorExcerpt}.
   */
  async getCiFailureReport(
    owner: string,
    repo: string,
    ref: string,
    opts: ChecksQueryOptions = {},
  ): Promise<CiFailureReport> {
    const kit = await this.kit(owner);
    const data = { check_runs: (await listAllCheckRuns(kit, owner, repo, ref)).runs };

    // Superseded attempts are dropped BEFORE the failure filter, or the report
    // hands the fix agent a red job that has since been re-run green — a real
    // log, a real error, and nothing left to fix. Same reason `getChecksSummary`
    // de-dupes: the two must agree on what "red" means, or discovery fires a fix
    // for evidence the prompt then can't reproduce.
    const failed = latestPerCheck(excludingApp(data.check_runs, opts)).filter(
      (r) => r.conclusion === "failure" || r.conclusion === "timed_out"
    );
    if (failed.length === 0) return { jobs: [], logsAvailable: false };

    // ONE deadline for the whole report rather than one per request: what the
    // dispatch path can afford is a total wall-clock budget, and per-request
    // timeouts multiply by the number of concurrency waves. An aborted read is
    // classified `unavailable` like any other fetch failure, so a slow GitHub
    // costs us evidence, never the dispatch.
    const signal = AbortSignal.timeout(CI_REPORT_DEADLINE_MS);
    const request = { signal };

    // A failing matrix shares one workflow run, so `path` is one lookup for all
    // of its shards, not one per shard. Memoized per report, not per client —
    // a workflow file can be edited between runs.
    const workflowPaths = new Map<number, Promise<string | undefined>>();
    const workflowPathFor = (runId: number): Promise<string | undefined> => {
      let pending = workflowPaths.get(runId);
      if (!pending) {
        pending = kit.rest.actions
          .getWorkflowRun({ owner, repo, run_id: runId, request })
          .then((res) => res.data.path as string | undefined)
          .catch(() => undefined);
        workflowPaths.set(runId, pending);
      }
      return pending;
    };

    const jobs = await mapWithConcurrency(
      failed,
      CI_LOG_FETCH_CONCURRENCY,
      async (run): Promise<CiJobFailure> => {
        const jobId = actionsJobIdFromDetailsUrl(run.details_url);
        const runId = actionsRunIdFromDetailsUrl(run.details_url);

        let logExcerpt = "";
        let logsAvailable = false;
        let cause: CiLogUnavailableCause | undefined;
        let failingStep: string | undefined;
        let workflowPath: string | undefined;

        if (jobId !== null) {
          // The three Actions reads are independent — a permission denial or an
          // expired log on one must not cost us the other two. Only the LOG
          // read's failure is classified: it is the one the banner speaks about.
          const [log, job, path] = await Promise.all([
            kit.rest.actions
              // Unparsed: the body comes back as a stream, read into a bounded
              // tail (readJobLogTail) instead of a whole-log string.
              .downloadJobLogsForWorkflowRun({
                owner,
                repo,
                job_id: jobId,
                request: { ...request, parseSuccessResponseBody: false },
              })
              .then((res) => readJobLogTail(res.data as unknown))
              .then((text) => ({ ok: true as const, text }))
              .catch((err: unknown) => ({ ok: false as const, cause: logFetchCause(err) })),
            kit.rest.actions
              .getJobForWorkflowRun({ owner, repo, job_id: jobId, request })
              .then((res) => res.data)
              .catch(() => null),
            runId !== null ? workflowPathFor(runId) : Promise.resolve(undefined),
          ]);

          if (!log.ok) {
            cause = log.cause;
          } else {
            const text = log.text;
            // A body in a shape we don't recognise is not evidence — and it is
            // specifically the shape that used to stringify to
            // "[object ArrayBuffer]" and pass for a real log. See decodeJobLog.
            if (text === null) cause = "unavailable";
            else {
              logExcerpt = extractErrorExcerpt(text);
              // An excerpt we can't show is not evidence either: treat a blank
              // one as "no logs" so it falls through to annotations AND says so,
              // rather than claiming real logs and rendering nothing.
              if (logExcerpt.trim().length === 0) {
                logExcerpt = "";
                cause = "empty";
              }
            }
          }
          logsAvailable = logExcerpt.length > 0;

          failingStep = job?.steps?.find(
            (s) => s.conclusion === "failure" || s.conclusion === "timed_out"
          )?.name;
          workflowPath = path;
        }

        if (!logExcerpt) {
          logExcerpt = await fetchAnnotationExcerpt(kit, owner, repo, run.id);
        }

        return {
          name: run.name,
          conclusion: run.conclusion as string,
          ...(workflowPath ? { workflowPath } : {}),
          ...(failingStep ? { failingStep } : {}),
          logExcerpt,
          ...(run.details_url ? { jobUrl: run.details_url } : {}),
          logsAvailable,
          ...(cause ? { logUnavailableCause: cause } : {}),
        };
      },
    );

    const logsAvailable = jobs.some((j) => j.logsAvailable);
    const cause = logsAvailable ? undefined : dominantLogUnavailableCause(jobs);
    return { jobs, logsAvailable, ...(cause ? { logUnavailableCause: cause } : {}) };
  }

  /**
   * Get failed check runs for a PR's head SHA as the markdown blob
   * `{{ciSection}}` has always carried — a thin renderer over
   * {@link getCiFailureReport}, kept so prompt-only callers are unchanged.
   */
  async getFailedChecks(
    owner: string,
    repo: string,
    ref: string,
    opts: ChecksQueryOptions = {},
  ): Promise<string> {
    try {
      return renderCiFailureReport(await this.getCiFailureReport(owner, repo, ref, opts));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Could not fetch check runs: ${message}`;
    }
  }

  // ── Feedback signals (issue #255) ────────────────────────────────────────

  /**
   * Everything the bot posted on one issue/PR that a human can react to.
   *
   * Called ONCE per finished run, not per poll: this is discovery, and the
   * recurring cost lives in {@link fetchReactions} instead. `since` is the
   * run's own start, so a long-lived PR with fifty comments only yields the few
   * this run actually wrote.
   *
   * Note the two spellings of our own login this has to survive: REST answers
   * `last-light[bot]` here, while the GraphQL `author.login` for the same
   * account answers `last-light`. The caller compares with `isSelfReactor`,
   * which strips the suffix.
   */
  async listBotComments(
    owner: string,
    repo: string,
    issueNumber: number,
    opts: { botLogin: string; isPr?: boolean; since?: string },
  ): Promise<FeedbackCandidate[]> {
    const kit = await this.kit(owner);
    const matches = (login: string | undefined) =>
      !!login && login.toLowerCase().replace(/\[bot\]$/, "") ===
        opts.botLogin.toLowerCase().replace(/\[bot\]$/, "");

    const out: FeedbackCandidate[] = [];

    const issueComments = await kit.paginate(kit.rest.issues.listComments, {
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100,
      ...(opts.since ? { since: opts.since } : {}),
    });
    for (const c of issueComments) {
      if (!matches(c.user?.login)) continue;
      out.push({
        kind: "issue_comment",
        externalId: String(c.id),
        nodeId: c.node_id,
        createdAt: c.created_at,
      });
    }

    // Inline review findings — the highest-value signal there is, because a
    // reaction lands on ONE finding rather than on a whole review. (The review
    // BODY is not reactable: GitHub exposes no reactions endpoint for a
    // pull-request review, and its UI offers no picker.)
    if (opts.isPr) {
      const reviewComments = await kit.paginate(kit.rest.pulls.listReviewComments, {
        owner,
        repo,
        pull_number: issueNumber,
        per_page: 100,
        ...(opts.since ? { since: opts.since } : {}),
      });
      for (const c of reviewComments) {
        if (!matches(c.user?.login)) continue;
        out.push({
          kind: "review_comment",
          externalId: String(c.id),
          nodeId: c.node_id,
          createdAt: c.created_at,
        });
      }
    }

    return out;
  }

  /**
   * Reactions for up to 100 artefacts in ONE request (issue #255).
   *
   * The only GraphQL call in this client, and it earns its keep: measured
   * against the live API, 100 nodes with their reactors costs **one**
   * rate-limit point, where the REST equivalent is 100 requests. That single
   * fact is what makes polling GitHub for reactions affordable at all — a
   * fixed-size working set of anchors refreshes for single-digit points a tick.
   *
   * It also returns the REACTORS, not just counts, so there is no second
   * "who was that?" round-trip: identity is what lets us dedupe, attribute and
   * notice a retraction.
   *
   * Absent nodes come back as nulls (a deleted comment) and are simply skipped
   * — the anchor ages out on its own.
   */
  async fetchReactions(owner: string, nodeIds: string[]): Promise<Map<string, ReactionRead[]>> {
    const out = new Map<string, ReactionRead[]>();
    if (nodeIds.length === 0) return out;
    const kit = await this.kit(owner);

    const query = `
      query($ids: [ID!]!) {
        nodes(ids: $ids) {
          __typename
          ... on IssueComment { id reactionGroups { content reactors(first: 50) { nodes { __typename ... on User { login } ... on Bot { login } } } } }
          ... on PullRequestReviewComment { id reactionGroups { content reactors(first: 50) { nodes { __typename ... on User { login } ... on Bot { login } } } } }
          ... on Issue { id reactionGroups { content reactors(first: 50) { nodes { __typename ... on User { login } ... on Bot { login } } } } }
        }
      }`;

    for (let i = 0; i < nodeIds.length; i += REACTION_BATCH_SIZE) {
      const batch = nodeIds.slice(i, i + REACTION_BATCH_SIZE);
      const res = await kit.graphql<{ nodes: (GraphQlReactable | null)[] }>(query, { ids: batch });
      for (const node of res.nodes ?? []) {
        if (!node?.id) continue;
        const reactions: ReactionRead[] = [];
        for (const group of node.reactionGroups ?? []) {
          for (const reactor of group.reactors?.nodes ?? []) {
            if (reactor?.login) reactions.push({ content: group.content, reactor: reactor.login });
          }
        }
        out.set(node.id, reactions);
      }
    }
    return out;
  }
}

/** GitHub's own cap on `nodes(ids:)`, and the unit our poll budget is counted in. */
export const REACTION_BATCH_SIZE = 100;

/** A bot-authored artefact a human could react to. */
export interface FeedbackCandidate {
  kind: "issue_comment" | "review_comment" | "issue";
  /** REST id, as a string — a GitHub id read back as a float would lose precision. */
  externalId: string;
  /** GraphQL global id; the key {@link GitHubClient.fetchReactions} batches on. */
  nodeId: string;
  createdAt: string;
}

/** One reaction as GraphQL reports it: SCREAMING_CASE content + who left it. */
export interface ReactionRead {
  content: string;
  reactor: string;
}

interface GraphQlReactable {
  id?: string;
  reactionGroups?: Array<{
    content: string;
    reactors?: { nodes?: Array<{ login?: string } | null> };
  }>;
}

/** Fields every node of the digest search shares. An empty `{}` is a node of the other union member. */
interface GraphQlDigestNode {
  number?: number;
  title?: string | null;
  url?: string | null;
  bodyText?: string | null;
  author?: { login?: string | null; __typename?: string } | null;
  labels?: { nodes?: Array<{ name?: string | null } | null> } | null;
}

interface GraphQlMergedPr extends GraphQlDigestNode {
  number: number;
  mergedAt: string;
  closingIssuesReferences?: {
    nodes?: Array<{
      number: number;
      title?: string | null;
      url?: string | null;
      closedAt?: string | null;
      state?: string | null;
      repository?: { nameWithOwner?: string | null } | null;
    } | null>;
  } | null;
}

interface GraphQlIssue extends GraphQlDigestNode {
  number: number;
  createdAt?: string | null;
  closedAt?: string | null;
  stateReason?: string | null;
}

/** The one-PR closing-issues query — see {@link GitHubClient.listPullRequestClosingIssues}. */
interface GraphQlAuthor {
  __typename?: string | null;
  login?: string | null;
}

interface GraphQlPrDiscussion {
  repository?: {
    pullRequest?: {
      author?: { login?: string | null } | null;
      reviews?: { nodes?: Array<{ author?: GraphQlAuthor | null; state?: string | null; body?: string | null; submittedAt?: string | null } | null> | null } | null;
      reviewThreads?: {
        pageInfo?: { hasNextPage?: boolean | null; endCursor?: string | null } | null;
        nodes?: Array<{
          path?: string | null;
          line?: number | null;
          originalLine?: number | null;
          startLine?: number | null;
          originalStartLine?: number | null;
          diffSide?: string | null;
          isResolved?: boolean | null;
          isOutdated?: boolean | null;
          resolvedBy?: { login?: string | null } | null;
          comments?: { nodes?: Array<{ author?: GraphQlAuthor | null; body?: string | null; diffHunk?: string | null } | null> | null } | null;
        } | null> | null;
      } | null;
      comments?: { nodes?: Array<{ author?: GraphQlAuthor | null; body?: string | null; createdAt?: string | null } | null> | null } | null;
    } | null;
  } | null;
}

interface GraphQlClosingIssues {
  repository?: {
    pullRequest?: {
      closingIssuesReferences?: {
        nodes?: Array<{
          number: number;
          title?: string | null;
          url?: string | null;
          state?: string | null;
          body?: string | null;
        } | null>;
      } | null;
    } | null;
  } | null;
}

interface GraphQlDigestSearch {
  merged?: { nodes?: Array<GraphQlMergedPr | null> } | null;
  opened?: { nodes?: Array<GraphQlIssue | null> } | null;
  closed?: { nodes?: Array<GraphQlIssue | null> } | null;
}

/** The fields shared by every digest item, mapped once so the three lists can't drift. */
function baseDetail(node: GraphQlDigestNode): DigestItemDetail {
  return {
    number: node.number ?? 0,
    title: node.title ?? "",
    url: node.url ?? "",
    authorLogin: node.author?.login ?? "",
    authorIsBot: node.author?.__typename === "Bot",
    labels: (node.labels?.nodes ?? []).map((l) => l?.name ?? "").filter(Boolean),
    body: node.bodyText ?? "",
  };
}

// ---------------------------------------------------------------------------
// Module-private helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/** ISO-8601 timestamp prefix that Actions prepends to every log line. */
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s/;

/** Lines that carry no actionable signal on their own. */
const NOISE_RE = /Process completed with exit code|##\[error\]Process completed|^##\[error\]$/i;

/**
 * Hard BYTE cap on one job's excerpt.
 *
 * `buildContextExcerpt` bounds LINES (50), and the no-anchor path bounds them
 * at 30 — neither bounds bytes, and a minified bundle, a base64 blob or a
 * single-line JSON dump is ONE line of arbitrary length. Roughly 4k tokens:
 * enough for a stack trace plus its build context, small enough that several of
 * these don't crowd out the prompt.
 *
 * Same cap, for the same reason, as agentic-pi's `excerptJobLog`
 * (`packages/agentic-pi/src/extensions/github/log-excerpt.ts`, whose header
 * explains the strategy). Duplicated rather than imported: that module is not
 * on agentic-pi's public entry (`src/server.ts`) and widening a published
 * package's API to share one constant is the wrong trade. Keep the two in step.
 */
const MAX_CI_LOG_EXCERPT_BYTES = 16_000;

/**
 * Cap on how much of a raw log we even SCAN. Beyond this we keep the TAIL —
 * the failure that stopped the job is the last one, and a long log's early
 * errors are usually retried-and-recovered noise. Without it a 100 MB log costs
 * a 100 MB `split("\n")` plus a regex per line before the excerpt cap above
 * ever gets a chance to apply.
 */
const MAX_CI_LOG_SCAN_BYTES = 512 * 1024;

/**
 * How many failed checks we resolve at once. A ref can carry many failed runs
 * and each resolution holds a whole job log in memory, so unbounded
 * `Promise.all` means dozens of concurrent multi-megabyte strings — see
 * {@link GitHubClient.getCiFailureReport} for why that lands on the dispatch
 * path whether or not the dispatch goes anywhere.
 */
const CI_LOG_FETCH_CONCURRENCY = 4;

/**
 * Total wall-clock budget for every Actions read in one report. A webhook
 * handler is waiting on this, and the report is best-effort evidence: losing it
 * to a deadline costs the fix agent context, while hanging on it costs the
 * dispatch.
 */
const CI_REPORT_DEADLINE_MS = 20_000;

/**
 * `Promise.all` with a ceiling on how many run at once. Results stay in input
 * order, so the report reads in check-run order however the waves interleaved.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Decode an Actions job-log response body into text, or `null` when it isn't
 * one we recognise.
 *
 * Octokit only hands back a `string` when the response carried a `text/*`
 * content type or a utf-8 charset; **anything else lands as an `ArrayBuffer`**
 * (`@octokit/request`'s `getResponseData`). This endpoint 302s to blob storage
 * whose content type we do not control, so that branch is reachable — and the
 * `typeof data === "string" ? data : String(data)` this replaces would have
 * turned it into the literal `"[object ArrayBuffer]"`: non-empty, so
 * `logsAvailable` went TRUE, the annotation fallback was skipped and the
 * degradation banner suppressed. That is precisely the silent degradation this
 * phase exists to kill, so an unrecognised shape is reported, not stringified.
 */
function decodeJobLog(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  // Buffer / Uint8Array — a view over someone else's ArrayBuffer, so the
  // offset+length matter.
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return null;
}

/**
 * Past this many downloaded bytes a job log read stops, keeping the tail it
 * holds. GitHub bounds log size itself; this bounds the time and bandwidth one
 * oversized log can take from the report's shared deadline.
 */
const MAX_CI_LOG_DOWNLOAD_BYTES = 64 * 1024 * 1024;

/**
 * Read a job-log response body into at most its last {@link MAX_CI_LOG_SCAN_BYTES}
 * (the only part {@link extractErrorExcerpt} scans), or `null` for a body
 * shape we don't recognise. A stream body (the request asks octokit not to
 * parse it) is consumed chunk by chunk, holding only the tail, and cancelled
 * past {@link MAX_CI_LOG_DOWNLOAD_BYTES}; an already-buffered body goes
 * through {@link decodeJobLog}.
 */
export async function readJobLogTail(
  data: unknown,
  limits: { scanBytes?: number; downloadBytes?: number } = {},
): Promise<string | null> {
  const scanBytes = limits.scanBytes ?? MAX_CI_LOG_SCAN_BYTES;
  const downloadBytes = limits.downloadBytes ?? MAX_CI_LOG_DOWNLOAD_BYTES;
  // An unparsed response with no body is an empty log, not an unknown shape.
  if (data === null) return "";
  if (!isByteStream(data)) {
    const text = decodeJobLog(data);
    return text === null ? null : tailBytes(text, scanBytes);
  }
  const reader = data.getReader();
  const held: Uint8Array[] = [];
  let heldBytes = 0;
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) return null;
      held.push(value);
      heldBytes += value.byteLength;
      read += value.byteLength;
      // Drop whole leading chunks the tail no longer needs.
      while (held.length > 1 && heldBytes - held[0]!.byteLength >= scanBytes) {
        heldBytes -= held.shift()!.byteLength;
      }
      if (read >= downloadBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return tailBytes(Buffer.concat(held).toString("utf8"), scanBytes);
}

function isByteStream(data: unknown): data is ReadableStream<unknown> {
  return (
    typeof data === "object" &&
    data !== null &&
    typeof (data as { getReader?: unknown }).getReader === "function"
  );
}

/**
 * `<owner>:<cause>` pairs we have already reported a combined-status read
 * failure for.
 *
 * The permission is granted per **installation**, so one owner's answer holds
 * for every repo and every ref under it — and the read runs on every
 * `pr.synchronize` and every check settle. Logging each one buried the finding
 * in ~30 identical warn lines a day (issue #277); the point of the line is to
 * name a missing grant once, and the grant does not change mid-process.
 */
const combinedStatusWarned = new Set<string>();

/**
 * Report — once per owner per cause — that the combined commit status could not
 * be read, so {@link GitHubClient.getChecksSummary} is judging the ref on check
 * runs alone. A 403 means the App lacks `Commit statuses: read`; anything else
 * is transient, and both degrade the same way, so the line states the status and
 * lets the reader decide.
 */
function noteMissingCombinedStatus(owner: string, err: unknown): void {
  const status = httpStatus(err);
  // Keyed on the CAUSE as well as the owner, so a burst of transient 5xx can't
  // permanently suppress the one line that names a missing grant.
  const key = `${owner}:${status === 403 ? "forbidden" : "other"}`;
  if (combinedStatusWarned.has(key)) return;
  combinedStatusWarned.add(key);
  log.warn(
    status === 403
      ? "Combined commit status is not readable (the App lacks `Commit statuses: read`) — judging checks on check runs alone"
      : "Combined commit status read failed — judging checks on check runs alone",
    { owner, status, err },
  );
}

/** Classify a failed job-log download — see {@link CiLogUnavailableCause}. */
function logFetchCause(err: unknown): CiLogUnavailableCause {
  const status = httpStatus(err);
  if (status === 403) return "forbidden";
  if (status === 410) return "expired";
  // 429 / 5xx / an aborted request / a network error all land here: we could
  // not fetch, and we do not know more than that.
  return "unavailable";
}

/**
 * The cause the report-level banner speaks with, in decreasing order of "what
 * should the operator do about it".
 *
 * `forbidden` leads because a 403 is App-wide — one job reporting it settles
 * the question for every job — and it is the only cause with an action attached.
 * `empty` trails because it is not a fetch failure at all.
 */
function dominantLogUnavailableCause(jobs: CiJobFailure[]): CiLogUnavailableCause | undefined {
  const order: CiLogUnavailableCause[] = ["forbidden", "expired", "unavailable", "empty"];
  return order.find((c) => jobs.some((j) => j.logUnavailableCause === c));
}

/**
 * Parse the Actions job id from a check-run's `details_url`.
 * Actions URLs look like: `.../actions/runs/<runId>/job/<jobId>`
 * Returns `null` for non-Actions checks or unparseable URLs.
 */
export function actionsJobIdFromDetailsUrl(url: string | null | undefined): number | null {
  if (!url) return null;
  const m = url.match(/\/job\/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Parse the Actions *run* id out of the same `details_url`. The run — not the
 * job — is what knows the workflow file's `path`, and the URL already carries
 * it, so resolving `workflowPath` costs no extra lookup to discover the id.
 * Returns `null` for non-Actions checks or unparseable URLs.
 */
export function actionsRunIdFromDetailsUrl(url: string | null | undefined): number | null {
  if (!url) return null;
  const m = url.match(/\/actions\/runs\/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * The three-line banner that fires when the report degraded to annotations —
 * one per {@link CiLogUnavailableCause}.
 *
 * This is the actual fix for issue #251's "Finding 1". The missing permission
 * was never the real damage — the damage was that its absence looked exactly
 * like normal operation, so every install that followed our own setup docs has
 * been diagnosing CI failures from truncated annotations without anyone
 * noticing. Saying so in the prompt makes the degradation legible to both the
 * agent and whoever reads the transcript.
 *
 * Which is exactly why there are four of these and not one. A banner that
 * names the wrong cause reintroduces the same failure in miniature: an operator
 * told to grant a permission they already granted stops reading, and the run
 * that produced a 410 or a rate limit goes on looking normal. Only `forbidden`
 * may mention the permission, because only a 403 is evidence of it.
 */
const LOGS_UNAVAILABLE_NOTES: Record<CiLogUnavailableCause, string> = {
  forbidden: [
    "NOTE: GitHub Actions job logs are unavailable (the App lacks `Actions: read`).",
    "The excerpts below are check-run annotations only, which are usually truncated.",
    "Grant Actions: read for full CI output.",
  ].join("\n"),
  expired: [
    "NOTE: GitHub Actions job logs are unavailable — GitHub has expired them (410 Gone; Actions keeps logs for a limited retention window).",
    "The excerpts below are check-run annotations only, which are usually truncated.",
    "This is NOT a permission problem and nothing needs granting: only a fresh CI run can produce readable logs.",
  ].join("\n"),
  unavailable: [
    "NOTE: GitHub Actions job logs could not be fetched (the request failed or timed out — e.g. a rate limit or a GitHub 5xx).",
    "The excerpts below are check-run annotations only, which are usually truncated.",
    "This is NOT a permission problem and is usually transient: a later attempt may well get them.",
  ].join("\n"),
  empty: [
    "NOTE: GitHub Actions returned an EMPTY job log for every failed check.",
    "The excerpts below are check-run annotations only, which are usually truncated.",
    "This is NOT a permission problem — the job produced no output GitHub kept.",
  ].join("\n"),
};

/**
 * Render a {@link CiFailureReport} as the markdown `{{ciSection}}` carries.
 *
 * The "No failed checks found." sentinel is load-bearing: `dispatchWorkflow`
 * tests the rendered string for `"No failed checks"` to decide whether to
 * populate `ciSection` at all.
 */
export function renderCiFailureReport(report: CiFailureReport): string {
  if (report.jobs.length === 0) return "No failed checks found.";

  const sections = report.jobs.map((job) => {
    const locators = [
      job.workflowPath ? `workflow: ${job.workflowPath}` : null,
      job.failingStep ? `failing step: ${job.failingStep}` : null,
    ].filter(Boolean);
    return [
      `### ${job.name}: ${job.conclusion}`,
      locators.length ? `(${locators.join(" — ")})` : null,
      job.logExcerpt || "No log details available.",
    ]
      .filter(Boolean)
      .join("\n");
  });

  // Only blame the permission when there was an Actions job whose logs we could
  // have read. A CircleCI-only repo has no Actions logs to be missing, and
  // telling its operator to grant `Actions: read` would be a lie.
  const hadActionsJob = report.jobs.some((j) => actionsJobIdFromDetailsUrl(j.jobUrl) !== null);
  if (report.logsAvailable || !hadActionsJob) return sections.join("\n\n");

  // No recorded cause means nobody classified the failure, so the honest banner
  // is the one that claims least — never the permission one, which is a claim
  // about a status code we would not have seen.
  const note = LOGS_UNAVAILABLE_NOTES[report.logUnavailableCause ?? "unavailable"];
  return [note, ...sections].join("\n\n");
}

/**
 * Strip the leading timestamp from a raw Actions log line.
 */
function stripTimestamp(line: string): string {
  return line.replace(TIMESTAMP_RE, "");
}

/**
 * Given the full text of an Actions job log, return a compact excerpt
 * highlighting the real error lines with surrounding context.
 * Timestamps are stripped; pure noise lines are deprioritised.
 *
 * Bounded in BYTES as well as lines ({@link MAX_CI_LOG_EXCERPT_BYTES}), because
 * the line bounds below are no bound at all on a log whose failure is one
 * 8 MB minified line — and this excerpt is held on `PrState.ciReport` and
 * rendered into a prompt. The cap is applied here rather than at the call site
 * so every caller is bounded by construction.
 */
export function extractErrorExcerpt(
  fullLog: string,
  maxBytes: number = MAX_CI_LOG_EXCERPT_BYTES,
): string {
  // Scan-window first: everything below is O(log size), and the byte cap can
  // only help once we have already paid for the split.
  const rawLines = tailBytes(fullLog, MAX_CI_LOG_SCAN_BYTES).split("\n");
  const lines = rawLines.map(stripTimestamp);

  // Collect indices of real (non-noise) error lines
  const realErrorIndices: number[] = [];
  const noiseOnlyIndices: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.match(/error|ERR!|FAIL|failed|Error:|npm ERR/i) || line.match(/^\s*$/)) continue;
    if (NOISE_RE.test(line)) {
      noiseOnlyIndices.push(i);
    } else {
      realErrorIndices.push(i);
    }
  }

  // Prefer real error lines; fall back to noise-only if that's all we have
  const anchorIndices = realErrorIndices.length > 0 ? realErrorIndices : noiseOnlyIndices;

  const excerpt =
    anchorIndices.length > 0
      ? buildContextExcerpt(lines, anchorIndices)
      : // No error lines at all — return the last 30 lines as a tail
        lines.slice(-30).join("\n");

  const capped = tailBytes(excerpt, maxBytes);
  if (capped === excerpt) return excerpt;
  // Say so in-band: a silently truncated excerpt reads like a complete one, and
  // the agent would reason about a stack trace it can't see the top of.
  const shown = Buffer.byteLength(capped, "utf8");
  const total = Buffer.byteLength(excerpt, "utf8");
  return `[truncated — showing the last ${shown} of ${total} bytes of this excerpt]\n${capped}`;
}

/**
 * Build a de-duplicated context excerpt from the given anchor line indices.
 */
function buildContextExcerpt(lines: string[], anchorIndices: number[]): string {
  const included = new Set<number>();
  for (const i of anchorIndices) {
    const start = Math.max(0, i - 2);
    const end = Math.min(lines.length, i + 6);
    for (let j = start; j < end; j++) included.add(j);
  }
  const sorted = Array.from(included).sort((a, b) => a - b);
  return sorted.slice(0, 50).map((i) => lines[i]).join("\n");
}

/**
 * Keep the last `maxBytes` bytes, then drop the leading partial line. That
 * second step also repairs the mojibake a byte-exact cut through a multi-byte
 * character would otherwise leave at the front. Cutting from the END because
 * the failure that stopped a job is the last thing in it.
 *
 * Mirrors agentic-pi's `tailBytes` (see {@link MAX_CI_LOG_EXCERPT_BYTES}).
 */
function tailBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  const tail = buf.subarray(buf.byteLength - maxBytes).toString("utf8");
  const nl = tail.indexOf("\n");
  if (nl === -1) return tail;
  const whole = tail.slice(nl + 1);
  // One enormous line followed by a newline leaves nothing after the cut. A
  // ragged first line beats reporting the log as empty, which is a different
  // (and wrong) claim about why there is no evidence.
  return whole.trim().length > 0 ? whole : tail;
}

/**
 * Fetch annotation lines for a check run, trying failure-level first then
 * warning-level so the block is never emptier than necessary.
 */
async function fetchAnnotationExcerpt(
  octokit: Octokit,
  owner: string,
  repo: string,
  checkRunId: number | bigint
): Promise<string> {
  try {
    const { data: annotations } = await octokit.rest.checks.listAnnotations({
      owner,
      repo,
      check_run_id: toSafeId(checkRunId),
    });
    if (annotations.length === 0) return "";

    const failures = annotations
      .filter((a) => a.annotation_level === "failure")
      .slice(0, 10)
      .map((a) => `${a.path}:${a.start_line} — ${a.message}`);

    if (failures.length > 0) return failures.join("\n");

    // Fall back to warning-level annotations
    return annotations
      .filter((a) => a.annotation_level === "warning")
      .slice(0, 10)
      .map((a) => `${a.path}:${a.start_line} — ${a.message}`)
      .join("\n");
  } catch {
    return "";
  }
}
