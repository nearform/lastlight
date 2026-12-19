/**
 * GitHub tools as Pi defineTool() registrations.
 *
 * 1:1 with lastlight/mcp-github-app/src/index.js. Tool names are prefixed
 * with `github_` to match opencode's MCP-server-name prefix convention
 * (lastlight's dashboard shim already maps `github_<tool>` → display name).
 *
 * Each tool returns its JSON payload as a single text content block —
 * matching the MCP server's `jsonResult` helper. Errors are surfaced the
 * same way (an object with `error` / `status` / `transient` / `hint` keys)
 * instead of being thrown, so the agent can recover.
 */


import { Type, type Static, type TObject, type TProperties, type TSchema } from "@sinclair/typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import type { GitHubAuth } from "./auth.js";
import {
  GitHubClient,
  isActionsDenied,
  isStaleDataError,
  type GitHubClientOptions,
  type SignedCommit,
} from "./client.js";
import { gitAuthEnv } from "./credentials.js";
export { MERGE_TARGETS_ENV, parseMergeTargets } from "./merge-targets.js";
import { safeGit } from "./host-git.js";
import { openHostRepo, type HostRepo } from "./host-repo.js";
import { resolveWithin } from "./paths.js";
import { botKindForBranch, isBotOwnedBranch, type BotKind } from "../../bot-branches.js";
import {
  DEFAULT_LOG_EXCERPT_BYTES,
  MAX_LOG_EXCERPT_BYTES,
  MIN_LOG_EXCERPT_BYTES,
  excerptJobLog,
} from "./log-excerpt.js";
import { currentBranch, diffWorktreeAgainst, githubOrigin, hasLocalCommit } from "./worktree-diff.js";

interface MaybeHttpError extends Error {
  status?: number;
  response?: { status?: number };
  stderr?: Buffer | string;
}

function jsonContent(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    details: {},
  };
}

/**
 * Wrap a handler so errors become structured JSON results instead of throws.
 * Matches mcp-github-app's `run()` helper exactly.
 */
async function safeRun<T>(fn: () => Promise<T>, canRefresh = true) {
  try {
    return jsonContent(await fn());
  } catch (err) {
    const e = err as MaybeHttpError;
    const status = e.status || e.response?.status;
    const transientStatuses = [408, 429, 500, 502, 503, 504];
    const isTransient = status !== undefined && transientStatuses.includes(status);
    return jsonContent({
      error: e.message,
      status: status ?? null,
      transient: isTransient,
      hint: isTransient
        ? "This is a transient error. The request was retried automatically but still failed. Wait and try again."
        : status === 401
          ? canRefresh
            ? "Authentication failed. Call github_refresh_git_auth to get a fresh token."
            : "Authentication failed and the token CANNOT be refreshed here — a fixed GITHUB_TOKEN was injected for this run, so github_refresh_git_auth can't re-mint it. Do not retry in a loop; report the auth failure."
          : null,
    });
  }
}

type CommitSignature = NonNullable<SignedCommit["signature"]>;

/**
 * The mutation is the only thing standing between us and an unsigned commit on
 * a `required_signatures` repo. If GitHub says it did not sign, or signed but
 * the signature doesn't verify, say so loudly — the commit is already on the
 * branch, so a silent `verified: false` would be discovered by a blocked PR
 * hours later. A null `signature` is GraphQL's shape for an UNSIGNED commit,
 * not a "not yet": the response describes the commit as created.
 */
function assertSigned(commit: SignedCommit): CommitSignature {
  const signature = commit.signature;
  if (!signature) {
    throw new Error(
      `published ${commit.oid} but GitHub returned no signature for it — a commit with no signature at all is reported as \`signature: null\`, so it is unsigned. A repository requiring signed commits will block it. Do not retry — report this.`,
    );
  }
  if (!signature.wasSignedByGitHub) {
    throw new Error(
      `published ${commit.oid} but GitHub did not sign it (state=${signature.state}). A repository requiring signed commits will block it. Do not retry — report this.`,
    );
  }
  if (!signature.isValid) {
    throw new Error(
      `published ${commit.oid} but GitHub's signature on it is not valid (state=${signature.state}). A repository requiring signed commits will block it. Do not retry — report this.`,
    );
  }
  return signature;
}

/** The first line of whatever a failed git child actually said, not the
 * generic "Command failed: git …" wrapper execFileSync throws — git's real
 * cause is on stderr. Safe to surface: `gitAuthEnv` injects the token as a
 * `GIT_CONFIG_VALUE_1` extraheader, never into a URL, so git's stderr cannot
 * carry it (credentials.ts). Falls back to the thrown message (e.g. a
 * detached-HEAD `Error` from `currentBranch`, which has no stderr). */
function firstLineOfFailure(err: unknown): string {
  const e = err as MaybeHttpError;
  const stderr = e.stderr ? e.stderr.toString().trim() : "";
  const text = stderr || e.message || String(err);
  return text.split("\n")[0]!;
}

/**
 * Refuse a publish whose target branch belongs to a dependency-update bot
 * (Dependabot, Renovate). These bots own their heads: once anyone else commits
 * to `dependabot/*` / `renovate/*`, the bot abandons the PR on its next sync
 * ("edited by someone other than Dependabot"), the maintainer has to manually
 * run `@dependabot rebase` / `@dependabot recreate` (or add Renovate's
 * `rebase` label — Renovate does not parse `@dependabot` commands), and any
 * reviewer who saw the bot's commit watches the force-push revert it on the
 * next pass. So the last-line rule is structural: this tool refuses the write
 * before any GraphQL mutation runs, and surfaces the refusal as an error the
 * agent can read and route around. The prompt for `dependabot-ci-fix`
 * instructs the agent to post the bot's update primitive instead
 * (issue #442).
 *
 * The prefix list lives in `../../bot-branches.ts`, shared with lastlight-core.
 */
function botBranchRefusalError(branch: string, kind: BotKind): Error {
  const shared = (
    `refusing to publish — branch \`${branch}\` is owned by a dependency-update bot. ` +
    `A non-bot commit on that branch forces the bot to abandon the PR on its next ` +
    `sync with a comment about the branch having been edited by someone other than ` +
    `the bot itself, and the fix commit gets force-pushed away. Nothing was published.`
  );
if (kind === "renovate") {
    return new Error(
      shared +
        ` Renovate does NOT parse \`@dependabot\` slash commands and silently ` +
        `ignores them, so the equivalent primitive is the \`rebase\` label via ` +
        `\`github_add_labels\` — Renovate's docs at ` +
        `https://docs.renovatebot.com/updating-rebasing/#manual-rebasing ` +
        `describe this label as the documented Manual rebase trigger, applying it ` +
        `regenerates Renovate's commit for the branch on its next sync (even if ` +
        `the branch has been modified) and covers \`behind\`, \`dirty\` AND ` +
        `\`checks-failing\` (a branch "created with an error (e.g. lockfile ` +
        `generation)" that you want Renovate to try again). \`blocked\` is the ` +
        `one reason this loop can't settle — a required human review is not ` +
        `something Renovate can clear from the PR side, so use the ` +
        `\`STOP / requires-human\` path for it. Do NOT fall back to \`git push\`; ` +
        `an unsigned commit would still block the PR wherever the bot's own ` +
        `rebase succeeds (issue #442).`,
    );
  }
  return new Error(
    shared +
      ` Drive the bot by posting a comment via \`github_add_issue_comment\` whose body ` +
      `is exactly \`@dependabot rebase\` when the PR is \`behind\` its base, or ` +
      `\`@dependabot recreate\` when it has a merge conflict or has been edited — ` +
      `a bare command with no prose around it (Dependabot parses the comment as a slash). ` +
      `Do NOT fall back to \`git push\`; an unsigned commit would still block the PR ` +
      `wherever the bot's own rebase succeeds (issue #442).`,
  );
}
/**
 * Local HEAD is now behind the branch we just wrote. `reset --mixed` moves the
 * branch ref and the index onto the published commit and leaves every file
 * untouched.
 *
 * Sound because the published commit descends from a commit this checkout
 * already contained — `resolveDiffBase` refuses to publish otherwise — so the
 * reset only ever moves HEAD FORWARD, never onto content the working tree has
 * never seen. That holds for a narrowed publish too (`include` / `exclude`):
 * the published tree then differs from the working tree, and what the reset
 * leaves behind is an ordinary dirty checkout that the next publish computes as
 * changes. It is not optional: the next publish's ancestry check needs the
 * local checkout to descend from the branch tip we just created.
 *
 * Best effort: a failed sync does not un-publish anything, so it is reported,
 * never thrown.
 *
 * Only safe when the checked-out branch IS the one just published: `reset
 * --mixed` moves whatever branch HEAD currently points at, so publishing to a
 * different branch than the one checked out would silently repoint the
 * checkout's own branch onto someone else's commit (measured in review).
 */
async function syncLocalToPublished(
  repo: HostRepo,
  target: string,
  oid: string,
  auth: GitHubAuth,
): Promise<string> {
  try {
    const current = currentBranch(repo);
    if (current !== target) {
      return `skipped: published to ${target}, checked out on ${current}`;
    }
    const token = await auth.getToken();
    // Fetched into the shadow repository, then moved in without running git
    // in the checkout (`host-repo.ts`): what `git reset --mixed <oid>` did.
    repo.git(["fetch", "origin", target], { timeout: 120_000, extraEnv: gitAuthEnv(token) });
    repo.moveBranchTo(oid);
    return "ok";
  } catch (err) {
    return `skipped: ${firstLineOfFailure(err)}`;
  }
}

/** Best-effort `git fetch` into the checkout. Callers re-check what they need
 * afterwards and report the missing object themselves, so a failure here is
 * never the error the agent reads. */
async function fetchIntoClone(
  repo: HostRepo,
  auth: GitHubAuth,
  ref: string,
  flags: string[] = [],
): Promise<void> {
  const token = await auth.getToken();
  try {
    repo.git(["fetch", ...flags, "origin", ref], { timeout: 120_000, extraEnv: gitAuthEnv(token) });
  } catch {
    // the caller reports the object it still cannot find
  }
}

/**
 * Does this checkout's HEAD descend from `oid`?
 *
 * `git push` used to answer this for us — it rejects a non-fast-forward. The
 * signed path has no equivalent and `expectedHeadOid` does not stand in for
 * one: it catches a tip that moves AFTER we read it, not a tip that had already
 * moved BEFORE. The change set is computed as "working tree vs that tip", so
 * publishing against a tip the checkout does not contain records every file
 * that commit added as a deletion. Fails closed — a git error reads as "not an
 * ancestor" and the caller refuses.
 */
function descendsFrom(repo: HostRepo, oid: string): boolean {
  try {
    repo.git(["merge-base", "--is-ancestor", oid, "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/** The newest commit both HEAD and `oid` contain, or null if they share none
 * (or the local history is too shallow to tell). */
function mergeBaseWith(repo: HostRepo, oid: string): string | null {
  try {
    return (
      repo.git(["merge-base", "HEAD", oid])
        .toString("utf8")
        .trim() || null
    );
  } catch {
    return null;
  }
}

/** A base for a branch that does not exist yet: the base branch's tip when this
 * checkout already contains it, otherwise the newest commit they share. Either
 * is on the remote (a merge-base is an ancestor of `baseTip`), which is what
 * `createRef` needs, and both are in HEAD's history, which is what keeps the
 * change set from turning the base branch's newer files into deletions. */
function branchPointFor(repo: HostRepo, baseTip: string): string | null {
  if (!hasLocalCommit(repo, baseTip)) return null;
  if (descendsFrom(repo, baseTip)) return baseTip;
  return mergeBaseWith(repo, baseTip);
}

interface DiffBaseRequest {
  gh: GitHubClient;
  auth: GitHubAuth;
  local: HostRepo;
  owner: string;
  repo: string;
  target: string;
  baseBranch?: string;
}

interface DiffBase {
  /** The commit the change set is diffed against, and `expectedHeadOid`. */
  tip: string;
  /** The commit to create `target` from, or null when it already exists. */
  createFrom: string | null;
}

/**
 * Resolve the commit to diff the working tree against, and make sure it is both
 * in the local object store and in HEAD's history — all WITHOUT creating
 * anything remote yet (`createCommitOnBranch` needs the branch to exist, but
 * creating it here would be a remote write that a later refusal could never
 * undo). `createFrom` is handed back for the caller to act on only after every
 * refusal check has run.
 */
async function resolveDiffBase(req: DiffBaseRequest): Promise<DiffBase> {
  const { gh, auth, local, owner, repo, target, baseBranch } = req;
  const existingTip = await gh.getBranchTip(owner, repo, target);
  if (existingTip !== null) {
    // The diff needs the remote tip in the local object store. A shallow clone
    // may not have it; fetching by sha is cheap and precise.
    if (!hasLocalCommit(local, existingTip)) {
      await fetchIntoClone(local, auth, existingTip, ["--depth=1"]);
    }
    if (!hasLocalCommit(local, existingTip)) {
      throw new Error(
        `the remote tip of ${target} (${existingTip}) is not in this clone and could not be fetched — someone else has pushed. Re-run the phase against the current branch; do NOT git push.`,
      );
    }
    if (!descendsFrom(local, existingTip)) {
      throw new Error(
        `refusing to publish — the tip of ${target} on GitHub (${existingTip}) is not in this checkout's history. The change set is the working tree measured against that tip, so publishing now would record every file that commit added as a DELETION. Nothing was published. Find out whose commit it is before recovering — \`github_list_commits\` with sha: "${target}" shows it — because the two cases differ. If an earlier publish in this phase landed it and this checkout could not be moved onto it, run \`git fetch origin ${target} && git reset --mixed origin/${target}\`: that moves the branch pointer and leaves every file exactly as it is. If somebody else pushed it, run \`git fetch origin ${target} && git add -A && git commit -m wip && git merge origin/${target}\` — commit first or the merge aborts on your uncommitted changes, and the local commit costs nothing because a publish folds local commits in. Then re-check your work and publish again; do NOT git push.`,
      );
    }
    return { tip: existingTip, createFrom: null };
  }

  const base = baseBranch || (await gh.getRepository(owner, repo)).default_branch;
  const baseTip = await gh.getBranchTip(owner, repo, base);
  if (baseTip === null) {
    throw new Error(
      `base branch ${base} does not exist in ${owner}/${repo} either — cannot create ${target}`,
    );
  }
  let from = branchPointFor(local, baseTip);
  if (from === null) {
    // Fetch the base by NAME rather than by sha: a `--depth=1` fetch of a sha
    // lands a parentless commit, and the merge-base above needs the history
    // that connects it to this checkout.
    await fetchIntoClone(local, auth, base);
    from = branchPointFor(local, baseTip);
  }
  if (from === null) {
    throw new Error(
      `refusing to create ${target} — this checkout shares no commit with ${base} (tip ${baseTip}), so there is no commit GitHub already has that the working tree can be measured against. Nothing was published. Merging will not fix this: histories with nothing in common do not merge. It usually means the checkout is not of this repository, or ${base}'s history was rewritten — compare \`github_list_commits\` (sha: "${base}") with your local \`git log\` and say what you found. A fresh clone with the work re-applied is the way out; do NOT git push.`,
    );
  }
  return { tip: from, createFrom: from };
}

export interface GitHubToolsOptions extends GitHubClientOptions {
  /** The run's working directory — the default for tools that take a local path. Defaults to process.cwd(). */
  cwd?: string;
  /**
   * The pull requests `github_merge_pull_request` and `github_enable_auto_merge`
   * may act on, as `owner/repo#number` (see {@link parseMergeTargets}). A pull
   * request this tool set opened itself (`github_create_pull_request`) is
   * always allowed as well. Anything else is refused, so with no list the
   * merge tools reach only the run's own new PR.
   */
  mergeTargets?: readonly string[];
}

const mergeKey = (owner: string, repo: string, pull: number) => `${owner}/${repo}#${pull}`.toLowerCase();

/**
 * Every tool's parameters are a closed object: a key the schema does not
 * declare is refused, never forwarded. The handlers below also name every
 * field they pass on, so an undeclared key cannot reach an Octokit call (where
 * `baseUrl`, `headers` or `url` would be read as request options).
 */
function StrictObject<T extends TProperties>(properties: T): TObject<T> {
  return Type.Object(properties, { additionalProperties: false });
}

/** Keys of `params` its (closed) schema does not declare. */
function undeclaredKeys(schema: TSchema, params: unknown): string[] {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return [];
  const declared = new Set(Object.keys((schema as { properties?: Record<string, unknown> }).properties ?? {}));
  return Object.keys(params).filter((k) => !declared.has(k));
}

/**
 * Build the entire GitHub tool set. Caller filters by profile.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function buildGitHubTools(
  auth: GitHubAuth,
  opts: GitHubToolsOptions = {},
): ToolDefinition<any>[] {
  const { cwd: runCwd, mergeTargets, ...clientOpts } = opts;
  const gh = new GitHubClient(auth, clientOpts);
  // The PRs the merge tools may act on: the harness-bound ones, plus each PR
  // this tool set opens (recorded by github_create_pull_request below).
  const mergeAllowed = new Set((mergeTargets ?? []).map((t) => t.toLowerCase()));
  const assertMergeAllowed = (owner: string, repo: string, pull: number, toolName: string) => {
    if (!mergeAllowed.has(mergeKey(owner, repo, pull))) {
      throw new Error(
        `refusing ${toolName} on ${owner}/${repo}#${pull} — this run may merge only the pull request it opened or was started for. Nothing was changed. Leave the PR for a human.`,
      );
    }
  };
  // The run's working directory, which is NOT process.cwd() when the agent runs
  // in-process (`--sandbox none` / gondolin, as the evals and the e2e harness
  // do): there process.cwd() is the HOST's directory, and a publish defaulting
  // to it diffs and commits the wrong tree.
  const workDir = runCwd ?? process.cwd();

  // Helper to keep the defineTool boilerplate tight.
  const tool = <P extends TSchema>(
    name: string,
    description: string,
    parameters: P,
    handler: (params: Static<P>) => Promise<unknown>,
  ): ToolDefinition<P> =>
    defineTool({
      name,
      label: name,
      description,
      parameters,
      async execute(_id, params) {
        const extra = undeclaredKeys(parameters, params);
        if (extra.length > 0) {
          return jsonContent({
            error: `unknown parameter(s) for ${name}: ${extra.join(", ")}. Nothing was sent; call it again with only the documented parameters.`,
            status: null,
            transient: false,
            hint: null,
          });
        }
        return safeRun(() => handler(params), auth.canRefresh);
      },
    });

  return [
    // ── Git Auth ──────────────────────────────────────────────────────

    tool(
      "github_clone_repo",
      "Clone a repository with GitHub App authentication. Sets up the credential helper automatically; commit identity comes from the ambient git config/environment. git fetch/pull and local commits just work after cloning. To put work back on a branch use `github_publish`, not `git push` — a commit built by git is unsigned, and a repository that requires signed commits blocks it permanently.",
      StrictObject({
        owner: Type.String({ description: "Repository owner" }),
        repo: Type.String({ description: "Repository name" }),
        branch: Type.Optional(
          Type.String({ description: "Branch to checkout (default: repo default branch)" }),
        ),
        path: Type.Optional(
          Type.String({ description: "Local path to clone into (default: repo name)" }),
        ),
      }),
      async ({ owner, repo, branch, path: clonePath }) => {
        const token = await auth.getToken();
        const baseDir = process.env.LASTLIGHT_WORKSPACE || workDir;
        const dest = resolveWithin([baseDir], clonePath || repo, "to clone");
        // Auth via a github.com-scoped http.extraheader on the child's env — no
        // token in the URL, no credentials file on disk. Subsequent push/pull
        // from the agent's bash pick up the same header from the sandbox's
        // ambient GIT_CONFIG_* env (or, standalone, the operator's git config).
        const url = `https://github.com/${owner}/${repo}.git`;
        const branchArgs = branch ? ["--branch", branch] : [];
        safeGit(["clone", ...branchArgs, url, dest], { timeout: 120_000, extraEnv: gitAuthEnv(token) });
        // Deliberately do NOT write a repo-local user.name/user.email. Commit
        // identity comes from whatever is configured in the environment — the
        // ambient GIT_AUTHOR_*/GIT_COMMITTER_* env the harness injects (so
        // commits are attributed to the configured bot login), or the operator's
        // own global git config for standalone use. No hardcoded default.
        return {
          cloned: `${owner}/${repo}`,
          path: dest,
          branch: branch || "(default)",
          expires_at: auth.expiresAt?.toISOString(),
        };
      },
    ),

    tool(
      "github_refresh_git_auth",
      "Refresh the GitHub App token for an existing git clone. Call this if git push/pull fails with auth errors. Re-mints the installation token used by the github.com http.extraheader.",
      StrictObject({
        path: Type.String({ description: "Path to the git repository" }),
      }),
      async ({ path }) => {
        // A static injected token has no private key to re-mint from — calling
        // getToken() would hand back the SAME value. Report that honestly rather
        // than a misleading `refreshed: true`, so the agent stops looping on a
        // credential that can't change (the sandbox case).
        if (!auth.canRefresh) {
          return {
            refreshed: false,
            path,
            reason:
              "This run uses a fixed GITHUB_TOKEN that cannot be re-minted here; the credential is unchanged. If calls keep 401-ing the token is stuck — report the failure rather than retrying.",
          };
        }
        // App auth: refresh-if-expired; the (possibly new) token flows into every
        // subsequent git child via gitAuthEnv (and the harness's ambient env in
        // the sandbox). No file to rewrite.
        await auth.getToken();
        return {
          refreshed: true,
          path,
          expires_at: auth.expiresAt?.toISOString(),
        };
      },
    ),

    // ── Repository ────────────────────────────────────────────────────

    tool(
      "github_get_repository",
      "Get repository metadata: name, full_name, description, private/fork/archived, default_branch, language, topics, star + open-issue counts, html_url, pushed_at.",
      StrictObject({ owner: Type.String(), repo: Type.String() }),
      ({ owner, repo }) => gh.getRepository(owner, repo),
    ),

    tool(
      "github_get_file_contents",
      "Get contents of a file or directory from a repository",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        path: Type.String(),
        branch: Type.Optional(Type.String()),
      }),
      ({ owner, repo, path, branch }) => gh.getFileContents(owner, repo, path, branch),
    ),

    tool(
      "github_create_or_update_file",
      "Create or update a single file in a repository",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        path: Type.String(),
        content: Type.String({ description: "File content" }),
        message: Type.String({ description: "Commit message" }),
        branch: Type.Optional(Type.String()),
        sha: Type.Optional(
          Type.String({ description: "SHA of file being replaced (for updates)" }),
        ),
      }),
      async ({ owner, repo, path, content, message, branch, sha }) => {
          if (branch && isBotOwnedBranch(branch)) {
            throw botBranchRefusalError(branch, botKindForBranch(branch)!);
          }
          return gh.createOrUpdateFile(owner, repo, path, content, message, branch, sha);
      },
    ),

    tool(
      "github_publish",
      "Publish your work: commit the whole working tree and push it, in one step, as a SIGNED commit. Use this INSTEAD of `git add`/`git commit`/`git push` — a commit built by git in this sandbox is unsigned, and a repository that requires signed commits blocks it permanently. GitHub builds and signs the commit for you, attributed to the bot. Local commits you already made are folded in; the published commit is the working tree as it stands now. Fails rather than publishing if a change needs a file mode it cannot express (a new executable file, a symlink, a submodule pointer, or a mode change on an existing file) — do not work around that with `git push`; for a new script, leave it non-executable and run it through its interpreter (`bash scripts/verify.sh`).",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        message: Type.String({
          description:
            "Commit message. First line is the headline; everything after it is the body.",
        }),
        branch: Type.Optional(
          Type.String({ description: "Branch to publish to (default: the checked-out branch)" }),
        ),
        base_branch: Type.Optional(
          Type.String({
            description:
              "If the branch does not exist on GitHub yet, create it from this one (default: the repo's default branch)",
          }),
        ),
        path: Type.Optional(
          Type.String({
            description: "Path to the git working tree (default: the current directory)",
          }),
        ),
        exclude: Type.Optional(
          Type.Array(Type.String(), {
            description: 'Pathspecs to leave out of the commit, e.g. ".lastlight"',
          }),
        ),
        include: Type.Optional(
          Type.Array(Type.String(), {
            description:
              'Pathspecs to restrict the commit to, e.g. ".lastlight". When given, nothing outside them is published, additions and deletions alike. Omit to publish the whole working tree.',
          }),
        ),
      }),
      async ({ owner, repo, message, branch, base_branch, path: repoPath, exclude, include }) => {
        const workspaceRoots = process.env.LASTLIGHT_WORKSPACE
          ? [workDir, process.env.LASTLIGHT_WORKSPACE]
          : [workDir];
        const cwd = repoPath ? resolveWithin(workspaceRoots, repoPath, "to publish") : workDir;
        // The tree must be a checkout of the repo we are publishing to (#504):
        // a wrong default cwd once pointed this at the HOST's own checkout,
        // and only a missing commit stopped it publishing that tree.
        const origin = githubOrigin(cwd);
        if (origin && (origin.owner.toLowerCase() !== owner.toLowerCase() || origin.repo.toLowerCase() !== repo.toLowerCase())) {
          throw new Error(
            `refusing to publish — the working tree at ${cwd} is a checkout of ${origin.owner}/${origin.repo}, not ${owner}/${repo}. Nothing was published. Pass \`path\` pointing at the ${owner}/${repo} checkout.`,
          );
        }
        // Host git on this checkout runs against a shadow repository and never
        // reads the checkout's own git config (host-repo.ts).
        const local = openHostRepo(cwd);
        try {
          const target = branch || currentBranch(local);
          if (isBotOwnedBranch(target)) {
            throw botBranchRefusalError(target, botKindForBranch(target)!);
          }
          const { tip, createFrom } = await resolveDiffBase({
            gh,
            auth,
            local,
            owner,
            repo,
            target,
            ...(base_branch ? { baseBranch: base_branch } : {}),
          });

          const changes = diffWorktreeAgainst(local, tip, {
            ...(exclude && { exclude }),
            ...(include && { include }),
          });
          if (changes.unsupported.length > 0) {
            const listed = changes.unsupported.map((u) => `${u.path}: ${u.reason}`).join("; ");
            throw new Error(
              `refusing to publish — ${changes.unsupported.length} change(s) need a file mode the signed-commit API cannot set: ${listed}. Nothing was published. Do NOT fall back to git push (it would produce an unsigned commit). Most of these have a way out you can take yourself: a NEW file cannot be published executable, so make it non-executable (\`chmod 644 <file>\`) and invoke it through its interpreter instead (\`bash scripts/verify.sh\`, \`python scripts/x.py\`), updating whatever calls it, then publish again. Flag it for a human only if that is not possible — a symlink, a submodule pointer, or a mode change some other file depends on.`,
            );
          }
          if (changes.additions.length === 0 && changes.deletions.length === 0) {
            return {
              published: false,
              // An empty `include` makes no path eligible, so the change set is
              // empty however much the tree differs. Callers are told to trust
              // this string, so it must not blame the tree for a caller error.
              reason:
                include?.length === 0
                  ? "nothing to publish — `include` was an empty list, so no path was eligible. The working tree may well differ from the branch. Pass the pathspecs you meant to publish, or omit `include` to publish the whole tree."
                  : "nothing to publish — the working tree matches the branch. If an earlier publish in this phase failed after the request went out (a lost response, or a STALE_DATA rejection on the retry), its commit may already be on the branch and be the reason there is nothing left: check `github_list_commits` for it before reporting that nothing changed.",
            };
          }

          // Every refusal above has already run — nothing past this point may
          // fail for a reason unrelated to GitHub itself, so it's safe to write.
          if (createFrom !== null) {
            await gh.createBranchAt(owner, repo, target, createFrom);
          }

          const [headline, ...rest] = message.split("\n");
          const body = rest.join("\n").trim();
          let commit: SignedCommit;
          try {
            commit = await gh.publishSignedCommit({
              owner,
              repo,
              branch: target,
              expectedHeadOid: tip,
              headline: (headline ?? "").trim() || message.trim(),
              ...(body ? { body } : {}),
              additions: changes.additions,
              deletions: changes.deletions,
            });
          } catch (err) {
            // A generic GraphQL error here reads to the agent as "the branch is
            // broken" — for STALE_DATA it is neither broken nor safe to retry
            // automatically here: the change set above was computed as worktree
            // vs. tip, so re-diffing against a tip that genuinely moved would
            // render another party's additions as deletions (see
            // docs/plans/signed-commit-publish/00-findings.md #4). Name the case
            // so the agent re-runs the whole tool call instead of looping on a
            // misdiagnosis.
            if (isStaleDataError(err)) {
              throw new Error(
                `publish rejected: the branch tip moved between reading it and writing (STALE_DATA). This can happen even with nothing else pushing, from lag between GitHub's REST read path and its GraphQL write path — it is not a sign the branch is broken. Re-run this tool call; do not retry in a loop and do not fall back to git push.`,
              );
            }
            throw err;
          }

          const signature = assertSigned(commit);
          const localSync = await syncLocalToPublished(local, target, commit.oid, auth);

          return {
            published: true,
            commit: commit.oid,
            url: commit.url,
            branch: target,
            verified: signature.wasSignedByGitHub && signature.isValid,
            committer: commit.committer,
            added: changes.additions.filter((a) => a.status === "A").map((a) => a.path),
            modified: changes.additions.filter((a) => a.status === "M").map((a) => a.path),
            deleted: changes.deletions.map((d) => d.path),
            local_sync: localSync,
          };
        } finally {
          local.close();
        }
      },
    ),

    tool(
      "github_list_branches",
      "List branches in a repository — each { name, sha, protected }. Paged: returns { items, page, per_page, has_more, next_page }.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
      }),
      ({ owner, repo, page, per_page }) => gh.listBranches(owner, repo, page, per_page),
    ),

    tool(
      "github_create_branch",
      "Create a new branch from an existing branch",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        branch: Type.String({ description: "New branch name" }),
        from_branch: Type.String({ description: "Source branch" }),
      }),
      ({ owner, repo, branch, from_branch }) => gh.createBranch(owner, repo, branch, from_branch),
    ),

    // ── Issues ────────────────────────────────────────────────────────

    tool(
      "github_list_issues",
      "SEARCH a repository's issues when you do NOT already know the number. Returns { items, page, per_page, has_more, next_page }; each item is a summary (number, title, state, author, labels, assignees, comment count, timestamps, is_pull_request) — NOT the body. Call github_get_issue for one issue's body. If you were handed an issue_number, skip this.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        state: Type.Optional(
          Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")]),
        ),
        labels: Type.Optional(Type.String({ description: "Comma-separated label names" })),
        sort: Type.Optional(
          Type.Union([Type.Literal("created"), Type.Literal("updated"), Type.Literal("comments")]),
        ),
        direction: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
      }),
      ({ owner, repo, state, labels, sort, direction, page, per_page }) =>
        gh.listIssues(owner, repo, { state, labels, sort, direction, page, per_page }),
    ),

    tool(
      "github_get_issue",
      "Get one issue by number: the list summary plus body (truncated past 4000 chars — pass full_body to lift that), closed_at and milestone.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        issue_number: Type.Number(),
        full_body: Type.Optional(
          Type.Boolean({
            description:
              "Return the complete body instead of the first 4000 chars. Only set this when the truncated head was not enough.",
          }),
        ),
      }),
      ({ owner, repo, issue_number, full_body }) =>
        gh.getIssue(owner, repo, issue_number, { fullBody: full_body }),
    ),

    tool(
      "github_create_issue",
      "Create a new issue. Only `owner`, `repo`, and `title` are required; `body` and `labels` are optional. The agent should NOT set milestone or assignees — humans manage those.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        title: Type.String(),
        body: Type.Optional(Type.String()),
        labels: Type.Optional(Type.Array(Type.String())),
      }),
      ({ owner, repo, title, body, labels }) => gh.createIssue(owner, repo, title, body, { labels }),
    ),

    tool(
      "github_update_issue",
      "Update an existing issue (title, body, state, labels, assignees)",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        issue_number: Type.Number(),
        title: Type.Optional(Type.String()),
        body: Type.Optional(Type.String()),
        state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed")])),
        labels: Type.Optional(Type.Array(Type.String())),
        assignees: Type.Optional(Type.Array(Type.String())),
      }),
      ({ owner, repo, issue_number, title, body, state, labels, assignees }) =>
        gh.updateIssue(owner, repo, issue_number, { title, body, state, labels, assignees }),
    ),

    tool(
      "github_add_issue_comment",
      "Add a comment to an issue or pull request",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        issue_number: Type.Number(),
        body: Type.String(),
      }),
      ({ owner, repo, issue_number, body }) => gh.addIssueComment(owner, repo, issue_number, body),
    ),

    tool(
      "github_list_issue_comments",
      "List comments on an issue or PR, oldest first. Returns { items, page, per_page, has_more, next_page } — 30 per page by default, each body truncated past 4000 chars. A long thread is PAGED, never silently cut: when has_more is true, re-call with the next_page value. Prefer paging over raising per_page.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        issue_number: Type.Number(),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
        full_bodies: Type.Optional(
          Type.Boolean({
            description:
              "Return every comment body in full instead of truncating each at 4000 chars. Expensive on a long thread — prefer reading the truncated page first.",
          }),
        ),
      }),
      ({ owner, repo, issue_number, full_bodies, page, per_page }) =>
        gh.listIssueComments(owner, repo, issue_number, { page, per_page, fullBodies: full_bodies }),
    ),

    tool(
      "github_add_labels",
      "Add labels to an issue or PR",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        issue_number: Type.Number(),
        labels: Type.Array(Type.String()),
      }),
      ({ owner, repo, issue_number, labels }) => gh.addLabels(owner, repo, issue_number, labels),
    ),

    tool(
      "github_remove_label",
      "Remove a label from an issue or PR",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        issue_number: Type.Number(),
        name: Type.String(),
      }),
      ({ owner, repo, issue_number, name }) => gh.removeLabel(owner, repo, issue_number, name),
    ),

    tool(
      "github_list_labels",
      "List all labels in a repository — each { name, color, description }.",
      StrictObject({ owner: Type.String(), repo: Type.String() }),
      ({ owner, repo }) => gh.listLabels(owner, repo),
    ),

    tool(
      "github_create_label",
      "Create a new label in a repository",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        name: Type.String(),
        color: Type.String({ description: "Hex color without #, e.g. 'ff0000'" }),
        description: Type.Optional(Type.String()),
      }),
      ({ owner, repo, name, color, description }) =>
        gh.createLabel(owner, repo, name, color, description),
    ),

    tool(
      "github_ensure_labels",
      "Idempotently ensure a set of labels exists in a repository. Lists labels once, then creates only the missing ones (bulk). Prefer this over calling github_create_label per label — it never errors on labels that already exist. Returns { created, existed }.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        labels: Type.Array(
          StrictObject({
            name: Type.String(),
            color: Type.Optional(
              Type.String({ description: "Hex color without #, e.g. 'ff0000'" }),
            ),
            description: Type.Optional(Type.String()),
          }),
        ),
      }),
      ({ owner, repo, labels }) => gh.ensureLabels(owner, repo, labels),
    ),

    // ── Pull Requests ─────────────────────────────────────────────────

    tool(
      "github_list_pull_requests",
      "SEARCH a repository's pull requests when you do NOT already know the number. Returns { items, page, per_page, has_more, next_page }; each item is a summary (number, title, state, draft, author, head, base, labels, timestamps) — NOT the body or the diff. If you were handed a specific pull_number, skip this and call github_get_pull_request directly; listing to 'confirm' a PR you already have is wasted context.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        state: Type.Optional(
          Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")]),
        ),
        sort: Type.Optional(
          Type.Union([
            Type.Literal("created"),
            Type.Literal("updated"),
            Type.Literal("popularity"),
            Type.Literal("long-running"),
          ]),
        ),
        direction: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])),
        head: Type.Optional(Type.String({ description: "Filter by head branch (user:branch)" })),
        base: Type.Optional(Type.String({ description: "Filter by base branch" })),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
      }),
      ({ owner, repo, state, sort, direction, head, base, page, per_page }) =>
        gh.listPullRequests(owner, repo, { state, sort, direction, head, base, page, per_page }),
    ),

    tool(
      "github_get_pull_request",
      "Get one pull request by number: the list summary plus body (truncated past 4000 chars — pass full_body to lift that), mergeable/mergeable_state, merged, additions/deletions/changed_files/commits, and head/base SHAs. Use it for mergeability and metadata — for the changed files call github_list_pull_request_files, and for the diff github_get_pull_request_diff.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        pull_number: Type.Number(),
        full_body: Type.Optional(
          Type.Boolean({
            description:
              "Return the complete body instead of the first 4000 chars. Dependabot/Renovate changelogs run to tens of kB, so only set this when the truncated head was not enough — e.g. you need a breaking-changes section that fell past the cut.",
          }),
        ),
      }),
      ({ owner, repo, pull_number, full_body }) =>
        gh.getPullRequest(owner, repo, pull_number, { fullBody: full_body }),
    ),

    tool(
      "github_create_pull_request",
      "Create a new pull request",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        title: Type.String(),
        body: Type.Optional(Type.String()),
        head: Type.String({ description: "Branch with changes" }),
        base: Type.String({ description: "Branch to merge into" }),
      }),
      async ({ owner, repo, title, body, head, base }) => {
        const created = await gh.createPullRequest(owner, repo, title, body, head, base);
        const number = (created as { number?: unknown }).number;
        if (typeof number === "number") mergeAllowed.add(mergeKey(owner, repo, number));
        return created;
      },
    ),

    tool(
      "github_list_pull_request_files",
      "List files changed in a pull request. Returns { items, page, per_page, has_more, next_page }; each item is { filename, status, additions, deletions, changes }. The per-file PATCH IS OMITTED by default — a lockfile patch alone runs to tens of thousands of lines. The file list plus line counts is usually the whole signal you need; when it isn't, prefer reading the one file you care about (github_get_file_contents) or the local checkout over pulling patches for everything.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        pull_number: Type.Number(),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
        include_patch: Type.Optional(
          Type.Boolean({
            description:
              "Include each file's patch, capped at 2000 chars per file. Set this only after the file list alone proved insufficient, and narrow with per_page first.",
          }),
        ),
        full_patch: Type.Optional(
          Type.Boolean({
            description:
              "With include_patch, return each patch uncapped. Very expensive on a PR that touches a lockfile — avoid unless you have narrowed to a specific small file.",
          }),
        ),
      }),
      ({ owner, repo, pull_number, include_patch, full_patch, page, per_page }) =>
        gh.listPullRequestFiles(owner, repo, pull_number, {
          includePatch: include_patch,
          fullPatch: full_patch,
          page,
          perPage: per_page,
        }),
    ),

    tool(
      "github_get_pull_request_diff",
      "Get the diff of a pull request",
      StrictObject({ owner: Type.String(), repo: Type.String(), pull_number: Type.Number() }),
      ({ owner, repo, pull_number }) => gh.getPullRequestDiff(owner, repo, pull_number),
    ),

    tool(
      "github_list_pull_request_reviews",
      "List submitted reviews on a pull request — each { id, author, state (APPROVED/CHANGES_REQUESTED/COMMENTED), commit_id, submitted_at, body }, body truncated past 4000 chars. Paged: returns { items, page, per_page, has_more, next_page }. Use to check whether the bot has already reviewed this PR — compare each review's commit_id against the current head SHA, because a review of an earlier head does not cover the code in front of you.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        pull_number: Type.Number(),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
        full_bodies: Type.Optional(
          Type.Boolean({ description: "Return every review body in full instead of truncating." }),
        ),
      }),
      ({ owner, repo, pull_number, full_bodies, page, per_page }) =>
        gh.listPullRequestReviews(owner, repo, pull_number, {
          fullBodies: full_bodies,
          page,
          perPage: per_page,
        }),
    ),

    tool(
      "github_list_pull_request_review_comments",
      "List line-level review comments on a pull request — each { id, author, path, line, created_at, body, in_reply_to_id }, body truncated past 4000 chars. Distinct from issue comments: these are anchored to specific diff lines. Paged: returns { items, page, per_page, has_more, next_page }.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        pull_number: Type.Number(),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
        full_bodies: Type.Optional(
          Type.Boolean({ description: "Return every comment body in full instead of truncating." }),
        ),
      }),
      ({ owner, repo, pull_number, full_bodies, page, per_page }) =>
        gh.listPullRequestReviewComments(owner, repo, pull_number, {
          fullBodies: full_bodies,
          page,
          perPage: per_page,
        }),
    ),

    tool(
      "github_merge_pull_request",
      "Merge a pull request",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        pull_number: Type.Number(),
        commit_title: Type.Optional(Type.String()),
        commit_message: Type.Optional(Type.String()),
        merge_method: Type.Optional(
          Type.Union([Type.Literal("merge"), Type.Literal("squash"), Type.Literal("rebase")]),
        ),
      }),
      async ({ owner, repo, pull_number, commit_title, commit_message, merge_method }) => {
        assertMergeAllowed(owner, repo, pull_number, "github_merge_pull_request");
        return gh.mergePullRequest(owner, repo, pull_number, { commit_title, commit_message, merge_method });
      },
    ),

    tool(
      "github_enable_auto_merge",
      "Enable auto-merge on a pull request: GitHub merges it automatically once the required status checks pass (it will NOT merge a PR whose checks are failing or still running). Use this instead of github_merge_pull_request when you want the merge gated on green CI. Returns { ok: false, reason } if the repository does not allow auto-merge.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        pull_number: Type.Number(),
        merge_method: Type.Optional(
          Type.Union([Type.Literal("merge"), Type.Literal("squash"), Type.Literal("rebase")]),
        ),
      }),
      async ({ owner, repo, pull_number, merge_method }) => {
        assertMergeAllowed(owner, repo, pull_number, "github_enable_auto_merge");
        return gh.enablePullRequestAutoMerge(owner, repo, pull_number, merge_method);
      },
    ),

    // ── Commits ───────────────────────────────────────────────────────

    tool(
      "github_list_commits",
      "List commits on a repository or branch — each { sha, message, author, date, html_url }, message truncated past 4000 chars. Paged: returns { items, page, per_page, has_more, next_page }.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        sha: Type.Optional(Type.String({ description: "Branch name or commit SHA" })),
        path: Type.Optional(Type.String({ description: "Only commits touching this path" })),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
        full_messages: Type.Optional(
          Type.Boolean({
            description: "Return every commit message in full instead of truncating.",
          }),
        ),
      }),
      ({ owner, repo, sha, path, page, per_page, full_messages }) =>
        gh.listCommits(owner, repo, { sha, path, page, per_page, fullMessages: full_messages }),
    ),

    // ── Actions (CI) ──────────────────────────────────────────────────
    //
    // Read-only CI evidence. The harness pre-fetches a failure summary into the
    // prompt, but that snapshot is static: diagnosing a red PR often means
    // asking a question the harness didn't anticipate — "did this same job pass
    // on the previous commit?", "which step actually failed?", "what does the
    // log say 200 lines before the error?". These three answer those.
    //
    // All three need the App's `Actions: read` permission and return
    // `{ ok: false, reason }` rather than throwing when it is absent.

    tool(
      "github_list_workflow_runs",
      "List GitHub Actions workflow runs for a repository, newest first. Filter by branch, head_sha, status, or workflow_id (a workflow file name like 'ci.yml', or its numeric id) to find how the SAME workflow behaved on an earlier commit — the comparison that separates a flaky failure from a reproducible one. Returns a trimmed projection of each run, not the full API object. Requires the App's 'Actions: read' permission; returns { ok: false, reason } when it is missing — do not retry in that case.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        workflow_id: Type.Optional(
          Type.String({ description: "Workflow file name (e.g. 'ci.yml') or numeric id" }),
        ),
        branch: Type.Optional(Type.String()),
        head_sha: Type.Optional(Type.String()),
        event: Type.Optional(Type.String({ description: "e.g. 'push', 'pull_request'" })),
        status: Type.Optional(
          Type.String({ description: "e.g. 'completed', 'in_progress', 'failure', 'success'" }),
        ),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
      }),
      ({ owner, repo, workflow_id, branch, head_sha, event, status, page, per_page }) =>
        gh.listWorkflowRuns(owner, repo, { workflow_id, branch, head_sha, event, status, page, per_page }),
    ),

    tool(
      "github_list_workflow_run_jobs",
      "List the jobs of one GitHub Actions workflow run, each with its steps and per-step conclusions. Use it to locate the exact step that failed before spending a log fetch on the whole job. Requires the App's 'Actions: read' permission; returns { ok: false, reason } when it is missing — do not retry in that case.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        run_id: Type.Number({ description: "Workflow run id (from github_list_workflow_runs)" }),
        filter: Type.Optional(
          Type.Union([Type.Literal("latest"), Type.Literal("all")], {
            description: "'latest' (default) returns only the last attempt of each job",
          }),
        ),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
      }),
      ({ owner, repo, run_id, filter, page, per_page }) =>
        gh.listWorkflowRunJobs(owner, repo, run_id, { filter, page, per_page }),
    ),

    tool(
      "github_get_job_logs",
      "Fetch one GitHub Actions job's log, EXCERPTED — timestamps stripped, anchored on the error lines with surrounding context, and hard-capped in bytes with a truncation notice. Use it when the CI failure summary in your prompt is inconclusive. The full log can be megabytes, so this never returns all of it; narrow with github_list_workflow_run_jobs first. Requires the App's 'Actions: read' permission; returns { ok: false, reason } when it is missing — do not retry in that case.",
      StrictObject({
        owner: Type.String(),
        repo: Type.String(),
        job_id: Type.Number({ description: "Job id (from github_list_workflow_run_jobs)" }),
        max_bytes: Type.Optional(
          Type.Number({
            description: `Byte cap on the returned excerpt (default ${DEFAULT_LOG_EXCERPT_BYTES}, clamped to ${MIN_LOG_EXCERPT_BYTES}–${MAX_LOG_EXCERPT_BYTES})`,
          }),
        ),
      }),
      async ({ owner, repo, job_id, max_bytes }) => {
        const log = await gh.getJobLogs(owner, repo, job_id);
        if (isActionsDenied(log)) return log;
        const excerpt = excerptJobLog(log, max_bytes ?? DEFAULT_LOG_EXCERPT_BYTES);
        return {
          job_id,
          truncated: excerpt.truncated,
          bytes: excerpt.bytes,
          original_bytes: excerpt.originalBytes,
          log: excerpt.text,
        };
      },
    ),

    // ── Search ────────────────────────────────────────────────────────

    tool(
      "github_search_repositories",
      "Search for GitHub repositories. Returns { total_count, incomplete_results, items, page, per_page, has_more, next_page }; each item is { full_name, description, language, stargazers_count, default_branch, html_url }.",
      StrictObject({
        query: Type.String(),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
      }),
      ({ query, page, per_page }) => gh.searchRepositories(query, page, per_page),
    ),

    tool(
      "github_search_issues",
      "Search issues and pull requests across repositories. Returns { total_count, incomplete_results, items, page, per_page, has_more, next_page }; each item is a summary (number, title, state, repository, author, labels, timestamps, is_pull_request) — NOT the body. Fetch one with github_get_issue.",
      StrictObject({
        query: Type.String({
          description: "GitHub search query (e.g. 'repo:owner/name is:open label:bug')",
        }),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
      }),
      ({ query, page, per_page }) => gh.searchIssues(query, page, per_page),
    ),

    tool(
      "github_search_code",
      "Search code across repositories. Returns { total_count, incomplete_results, items, page, per_page, has_more, next_page }; each item is { path, repository, html_url } — the MATCHING LINES ARE NOT RETURNED, so read the file (github_get_file_contents) or the local checkout when you need context. Counting hits (e.g. import sites) needs only total_count.",
      StrictObject({
        query: Type.String({ description: "GitHub code search query" }),
        page: Type.Optional(Type.Number()),
        per_page: Type.Optional(Type.Number()),
      }),
      ({ query, page, per_page }) => gh.searchCode(query, page, per_page),
    ),
  ];
}
