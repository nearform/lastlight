import { execFileSync } from "child_process";
import { lstatSync, mkdirSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { DockerSandbox, pkgCacheVolume, repoCacheVolume, type WorkspaceMount } from "./docker.js";
import { stampCacheVolumeUse } from "./cache-volume-prune.js";
import { SANDBOX_IMAGE, isSandboxAvailable } from "./images.js";
import type { SandboxEgressMode } from "./sandbox-networks.js";
import { githubBasicAuthB64, githubExtraheaderArgs } from "./git-http-auth.js";
import { hostGit, rebuildIndexFromHead, sanitizeAgentGitDir } from "./host-git.js";
import { removeAgentPath, removeAgentTree } from "./agent-fs.js";
import {
  clearCheckoutManifests,
  readRunMarker,
  workspaceStateDir,
  writeRunMarker,
} from "./workspace-state.js";
import { resetPrNotesJournal, resetVerifyScript } from "../engine/executors/shared.js";
import { logger } from "../logging/logger.js";
import { isRunLive } from "../workflows/live-runs.js";

const log = logger("sandbox");

export { DockerSandbox } from "./docker.js";
export {
  SANDBOX_IMAGE,
  SANDBOX_IMAGE_QA,
  isSandboxAvailable,
  qaImageAvailable,
} from "./images.js";

/**
 * Clean up orphaned sandbox containers from previous runs.
 * Called on startup to remove containers that survived a harness restart.
 *
 * It runs whatever the configured backend, so containers a previous docker
 * backend left behind are still swept after an operator switches backend.
 * Without docker (no CLI, or no socket, as on kubernetes) the call fails and
 * that is fine, so its stderr is discarded (issue #396): the CLI's "failed to
 * connect to the docker API" line used to reach the harness's stderr as an
 * unlevelled, error-shaped line on every boot.
 */
export function cleanupOrphanedSandboxes(): void {
  try {
    const out = execFileSync("docker", [
      "ps", "-q", "--filter", "name=lastlight-sandbox",
    ], { encoding: "utf-8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });

    const ids = out.trim().split("\n").filter(Boolean);
    if (ids.length > 0) {
      log.info("Cleaning up orphaned sandbox containers", { count: ids.length });
      execFileSync("docker", ["rm", "-f", ...ids], { stdio: "ignore", timeout: 15000 });
    }
  } catch {
    // Docker not available or no containers — fine
  }
}

/** Cached check — only probe Docker once per process */
let _sandboxAvailable: boolean | null = null;

export function sandboxAvailable(): boolean {
  if (_sandboxAvailable === null) {
    _sandboxAvailable = isSandboxAvailable();
    if (_sandboxAvailable) {
      log.info("Docker sandbox available", { image: SANDBOX_IMAGE });
    } else {
      log.info("Docker not available — running agents directly");
    }
  }
  return _sandboxAvailable;
}

/**
 * Which repo's toolchain download cache a docker sandbox may mount, if any.
 * None for a phase with no pre-cloned repo, and none for a fork PR
 * (`headFetchRef` is set exactly when the head lives in a fork,
 * `engine/pr-dispatch.ts`): its code runs in a workspace labelled with the BASE
 * repo, so a shared cache would let an outside contributor seed code that a
 * later `repo-write` phase of the base repo executes. See `repoCacheVolume`.
 */
export function repoCacheFor(
  pre: { owner: string; repo: string; headFetchRef?: string } | undefined,
): { owner: string; repo: string } | undefined {
  if (!pre || pre.headFetchRef) return undefined;
  return { owner: pre.owner, repo: pre.repo };
}

/**
 * Which owner's package-manager download cache a docker sandbox may mount, if
 * any. The same rule as {@link repoCacheFor}: none for a repo-less phase and
 * none for a fork PR, whose head is outside code that would otherwise seed the
 * cache the owner's own repos install from. See `pkgCacheVolume`.
 */
export function pkgCacheFor(
  pre: { owner: string; repo: string; headFetchRef?: string } | undefined,
): { owner: string } | undefined {
  const repo = repoCacheFor(pre);
  return repo ? { owner: repo.owner } : undefined;
}

/**
 * Strictly below `parent`. A taskId that resolves to the sandboxes root itself
 * (`""`, `"."`) is refused like one that escapes it: the workspace is mounted
 * into the sandbox, and the root holds every other run's workspace.
 */
function isWithinDir(parent: string, child: string): boolean {
  return child !== parent && child.startsWith(`${parent}${sep}`);
}

/**
 * Set up the per-task worktree directory (mkdir + optional pre-clone) without
 * touching Docker. Used by the non-docker sandbox modes (gondolin / none) where
 * agentic-pi runs in-process or in a VM rather than a container, but still
 * wants a per-task workspace cloned from the target branch.
 */
export function setupTaskWorktree(opts: {
  taskId: string;
  stateDir: string;
  sandboxDir?: string;
  prePopulate?: {
    owner: string;
    repo: string;
    branch: string;
    /** The PR base branch — fetched + deepened to a merge-base with the head so
     * `origin/<base>...HEAD` works in the workspace (see PrePopulate). */
    baseBranch?: string;
    token: string;
    /** Owning run id — stamped into a marker so a reused per-PR workspace
     * refreshes across runs but is preserved between phases of one run. */
    runId?: string;
    /** Clone shallowly (`--depth 1 --single-branch`) for read-only workflows. */
    shallow?: boolean;
    /** Ref to fetch the head from instead of `branch` (see PrePopulate). */
    headFetchRef?: string;
  };
}): string {
  const sandboxBase = resolve(opts.sandboxDir || join(opts.stateDir, "sandboxes"));
  mkdirSync(sandboxBase, { recursive: true });

  const workDir = resolve(sandboxBase, opts.taskId);
  if (!isWithinDir(sandboxBase, workDir)) {
    throw new Error(`Invalid taskId path escape attempt: ${opts.taskId}`);
  }
  mkdirSync(workDir, { recursive: true });

  if (opts.prePopulate) {
    prePopulateWorkspace(workDir, opts.prePopulate, workspaceStateDir(sandboxBase, opts.taskId));
  }
  return workDir;
}

/**
 * Create a sandbox for a task. Returns the sandbox and a cleanup function.
 * If Docker is not available, returns null (caller should fall back to direct execution).
 */
export async function createTaskSandbox(opts: {
  taskId: string;
  stateDir: string;
  sandboxDir?: string;
  env?: Record<string, string>;
  /**
   * When set, the harness clones the repo into workDir at the named branch
   * before starting the sandbox container. The agent then enters a
   * workspace that's already checked out, avoiding a redundant
   * `clone_repo` MCP call inside the session.
   *
   * The token authenticates the host clone via a one-shot `-c
   * http.extraheader` flag (never embedded in the URL, never persisted); the
   * sandbox's own git picks up the same auth from the `GIT_CONFIG_*`
   * extraheader in `agentGitIdentityEnv` for subsequent push/pull.
   */
  prePopulate?: {
    owner: string;
    repo: string;
    branch: string;
    /** The PR base branch — fetched + deepened to a merge-base with the head so
     * `origin/<base>...HEAD` works in the workspace (see PrePopulate). */
    baseBranch?: string;
    token: string;
    /** Owning run id — stamped into a marker so a reused per-PR workspace
     * refreshes across runs but is preserved between phases of one run. */
    runId?: string;
    /** Clone shallowly (`--depth 1 --single-branch`) for read-only workflows. */
    shallow?: boolean;
    /** Ref to fetch the head from instead of `branch` (see PrePopulate). */
    headFetchRef?: string;
  };
  /**
   * The phase's egress mode: `strict` (the allowlist) by default, `open` for a
   * phase that declared `unrestrictedEgress: true`. Picks the docker network
   * the sandbox joins and its `--dns` resolver. See src/sandbox/sandbox-networks.ts.
   */
  egressMode?: SandboxEgressMode;
  /**
   * Override the container image. Defaults to the lean `SANDBOX_IMAGE`; a
   * browser-QA phase passes `SANDBOX_IMAGE_QA`. The caller is responsible for
   * ensuring the image exists (see `qaImageAvailable`).
   */
  imageName?: string;
}): Promise<{ sandbox: DockerSandbox; workDir: string; cleanup: () => Promise<void> } | null> {
  if (!sandboxAvailable()) return null;

  const sandboxBase = resolve(opts.sandboxDir || join(opts.stateDir, "sandboxes"));
  mkdirSync(sandboxBase, { recursive: true });

  const workDir = resolve(sandboxBase, opts.taskId);
  if (!isWithinDir(sandboxBase, workDir)) {
    throw new Error(`Invalid taskId path escape attempt: ${opts.taskId}`);
  }

  mkdirSync(workDir, { recursive: true });

  if (opts.prePopulate) {
    prePopulateWorkspace(workDir, opts.prePopulate, workspaceStateDir(sandboxBase, opts.taskId));
  }

  const sandbox = new DockerSandbox({
    imageName: opts.imageName || SANDBOX_IMAGE,
    env: opts.env || {},
    memoryLimit: process.env.SANDBOX_MEMORY_LIMIT || undefined,
    egressMode: opts.egressMode,
  });

  const repoCache = repoCacheFor(opts.prePopulate);
  const pkgCache = pkgCacheFor(opts.prePopulate);
  // Record the use of each cache volume, so the sweep's prune knows it is live
  // (docker keeps no last-use time; see cache-volume-prune.ts).
  stampCacheVolumeUse(opts.stateDir, [
    ...(pkgCache ? [pkgCacheVolume(pkgCache.owner)] : []),
    ...(repoCache ? [repoCacheVolume(repoCache.owner, repoCache.repo)] : []),
  ]);

  try {
    await sandbox.create({
      taskId: opts.taskId,
      worktreePath: workDir,
      workspaceMount: resolveWorkspaceMount(opts.stateDir, workDir),
      repoCache,
      pkgCache,
    });
    return {
      sandbox,
      workDir,
      cleanup: () => sandbox.destroy(opts.taskId),
    };
  } catch (err) {
    log.warn("Failed to create sandbox", { err });
    return null;
  }
}

/**
 * Decide how the sandbox container should mount `/home/agent/workspace`.
 *
 * The harness writes the per-task workspace to `workDir`, which is always
 * under `stateDir` (`sandboxes/<taskId>/`). In production, `stateDir` is
 * served by a named docker volume mounted into the harness container. A
 * plain `-v workDir:/home/agent/workspace` bind makes the daemon resolve
 * `workDir` against the *host* filesystem, where the named volume's
 * content is not visible — docker silently creates an empty dir at that
 * host path and mounts it, so the sandbox sees an empty workspace and the
 * skills the harness staged are never reachable.
 *
 * In volume mode we ask docker for a `volume-subpath` mount instead, so
 * the sandbox sees exactly the harness's view. In path mode (local dev,
 * or any deployment where SANDBOX_DATA_VOLUME is a host path) a normal
 * bind is correct because both views point at the same FS path.
 *
 * Edge case: if `opts.sandboxDir` was overridden to live outside `stateDir`,
 * we can't carve a volume-subpath out of the data volume — fall back to
 * a bind mount. That keeps the no-data-volume dev path working; the
 * named-volume + custom-sandboxDir combination isn't currently used.
 */
function resolveWorkspaceMount(
  stateDir: string,
  workDir: string,
): WorkspaceMount {
  const dataVolumeRaw = process.env.SANDBOX_DATA_VOLUME || "lastlight_agent-data";
  if (isPathLike(dataVolumeRaw)) {
    return { type: "bind", hostPath: workDir };
  }
  const rel = relative(resolve(stateDir), workDir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return { type: "bind", hostPath: workDir };
  }
  return { type: "volume-subpath", volume: dataVolumeRaw, subpath: rel };
}

function isPathLike(value: string): boolean {
  return value.startsWith("/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("~");
}

/**
 * A per-target workspace is owned by a run that is still executing in this
 * process — see `prePopulateWorkspace`.
 */
export class WorkspaceBusyError extends Error {
  constructor(
    readonly workDir: string,
    readonly ownerRunId: string,
  ) {
    super(`workspace ${workDir} is in use by live run ${ownerRunId}; refusing to reset it`);
    this.name = "WorkspaceBusyError";
  }
}


type PrePopulate = {
  owner: string;
  repo: string;
  branch: string;
  /**
   * The PR's base branch. When set (and different from `branch`), the pre-clone
   * additionally fetches it and deepens both refs until they share a merge-base,
   * so `git diff origin/<baseBranch>...HEAD` — the three-dot PR diff the review
   * agent AND post-review anchor against — resolves in the workspace. A shallow
   * `--depth 1 --single-branch` head clone otherwise omits the base entirely.
   */
  baseBranch?: string;
  token: string;
  runId?: string;
  shallow?: boolean;
  recreateFromBase?: boolean;
  /**
   * The ref the head is FETCHED from, when `branch` is not on origin — a fork
   * PR's head branch lives on the fork, so `clone --branch <head>` against
   * origin fails and the missing-branch fallback silently checks out the
   * DEFAULT branch under the PR's branch name (a review of `main`, not the PR).
   * Set to `refs/pull/<N>/head`, which the base repo always carries. `branch`
   * stays the LOCAL branch name.
   */
  headFetchRef?: string;
};

/**
 * Clone the repo into `<workDir>/<repo>` at the given branch.
 *
 * Cases:
 * - **Fresh dir** (no `.git`): clone. `--depth 1 --single-branch` for
 *   read-only workflows (`pre.shallow`), `--depth 50` otherwise. For
 *   `recreateFromBase` the branch is cut from the default branch directly
 *   (never `clone --branch <feature>`).
 * The run marker is harness state kept OUTSIDE the workspace
 * (`<sandboxes>-harness/<taskId>/run`, see `workspace-state.ts`), so nothing
 * the agent writes can forge or redirect it. A pre-upgrade `.lastlight-run` in
 * the workspace is read once (through agent-fs) and deleted. A `<repo>` that is
 * not a real directory is removed and re-cloned before any host git runs.
 *
 * - **Same run revisiting the workspace** (`.git` exists, run marker matches
 *   `pre.runId`): preserve — this is a later phase of the same run reading
 *   what an earlier phase wrote (architect's `plan.md`, the reviewer's
 *   checkout). No git ops.
 * - **A fresh run reusing an old per-target workspace** (`.git` exists, marker
 *   differs/absent):
 *   - default (pr-review / pr-fix): fetch + hard-reset to the remote branch +
 *     `git clean` that **keeps `node_modules`** so the next `npm install` is
 *     incremental (the re-review fast path from issue #107).
 *   - `recreateFromBase` (build): delete the stale checkout and re-clone from
 *     the default branch — a re-triggered incomplete build starts again off
 *     current `main` (issue #153).
 *
 * Every path that starts a NEW run also calls `resetVerifyScript` and
 * `resetPrNotesJournal` on the checkout, deleting the file an earlier attempt
 * left behind (`.git/lastlight-verify.sh`, `.git/lastlight-notes`). Both live
 * under `.git/`, so neither can be committed into the PR whatever we do here —
 * this is purely about STALENESS, and it is the only thing that clears them,
 * since `git clean -fdx` never enters `.git/`. The same-run preserve path
 * deliberately does not reset — the fix loop's later iterations keep the gate
 * the first one wrote, and the journal is drained per phase by the harvest
 * rather than per run. The kubernetes backend does the same two deletes inside
 * its clone init container (`sandbox/k8s/init-clone.ts`), which is the only
 * place with access to that checkout. See `engine/executors/shared.ts` → the
 * push gate and the PR journal.
 */
export { prePopulateWorkspace as __prePopulateWorkspaceForTest };

export function prePopulateWorkspace(
  workDir: string,
  pre: PrePopulate,
  /**
   * The workspace's harness-only state dir (`workspace-state.ts`,
   * `workspaceStateDir(<sandboxes root>, taskId)`): where the run marker
   * lives. Never inside `workDir`.
   */
  harnessDir: string,
): void {
  // Auth is a github.com-scoped `http.extraheader` passed as a one-shot `-c`
  // flag (never embedded in the URL, never persisted). The token can now carry
  // any character GitHub returns (`.`/`/`/`+`/`=`) — no charset guard needed,
  // since it's carried as base64 inside a single argv element, not interpolated
  // into a URL. See src/sandbox/git-http-auth.ts.
  const url = `https://github.com/${pre.owner}/${pre.repo}.git`;
  const authArgs = githubExtraheaderArgs(pre.token);
  // The agent's cwd is `workDir` (the workspace). The harness writes
  // `AGENTS.md` there, so cloning into the workDir root would collide.
  // Instead, clone into a `<repo>/` subdirectory — keeps the layout
  // consistent regardless of whether the harness or the agent did the
  // clone, and leaves room for `.lastlight/issue-N/` scratch space at
  // the workspace root.
  const repoDir = join(workDir, pre.repo);
  // The raw token no longer appears anywhere in the URL, but the base64
  // credential rides the `-c` argv git echoes on error — redact it too.
  const b64 = githubBasicAuthB64(pre.token);
  const scrub = (s: unknown): string =>
    typeof s === "string"
      ? s.replaceAll(pre.token, "[REDACTED-TOKEN]").replaceAll(b64, "[REDACTED-AUTH]")
      : "";
  // The checkout must be a real directory in this workspace before any host git
  // runs in it: a `<repo>` symlink would point that git (fetch, reset --hard,
  // clean -fdx) at whatever it names, another workspace included. Anything else
  // at that path is removed (the link itself, never its target) and re-cloned.
  if (!checkoutDirIsPlain(workDir, pre.repo)) {
    return cloneFresh(workDir, repoDir, url, authArgs, pre, harnessDir, scrub);
  }
  // Repo dir might already exist — from a later phase of the same run, or a
  // *different* run reusing a stable per-target workspace (issue #107). `lstat`,
  // not `existsSync`: a dangling `.git` symlink is still something an agent left.
  if (lexists(join(repoDir, ".git"))) {
    const lastRun = readRunMarker(harnessDir, workDir);
    // Same run (or a caller that doesn't track runs): preserve the workspace
    // exactly — earlier phases may have written uncommitted scratch here.
    if (!pre.runId || lastRun === pre.runId) {
      // The base refresh below is credentialed host git on a tree the agent
      // has had, so its `.git/` is made safe first (`host-git.ts`). A `.git`
      // that cannot be made safe is discarded and re-cloned.
      if (needsBaseRefresh(pre)) {
        if (!sanitizeOrDiscard(repoDir, pre)) {
          return cloneFresh(workDir, repoDir, url, authArgs, pre, harnessDir, scrub);
        }
        // The sanitizer deleted the agent's index; the checkout goes back to
        // the agent with no host checkout in between, so give it one from HEAD.
        rebuildIndexFromHead(repoDir);
      }
      // Preserve the checkout — but NOT the base ref. `origin/<base>` was
      // fetched when this run's FIRST phase provisioned, and the fix phase
      // merges it minutes later; on a repo taking several dependency bumps a
      // day the merge lands a base that is already superseded, leaving the PR
      // `dirty` and therefore un-buildable by GitHub (no merge ref → no
      // `pull_request` workflows at all, so `checksState` then reads green off
      // whatever commit-status app is left). This writes remote-tracking refs
      // only — never HEAD, the index or the working tree — so it cannot
      // disturb the uncommitted scratch this path exists to keep.
      ensureBaseAvailable(repoDir, pre, authArgs, url, scrub);
      log.info("Pre-clone skipped: already a git repo (same run)", {
        repoDir,
        refreshedBase: pre.baseBranch ?? null,
      });
      return;
    }
    // Another run's workspace, and that run is STILL EXECUTING here. Resetting
    // it (`git clean -fdx`, or the rebuild below) would delete the
    // `.lastlight/` artifacts it is midway through writing — two concurrent
    // reviews of nearform/skillspro#2008 destroyed each other exactly so. The
    // run lock should have kept this run out; if it did not, fail THIS run
    // rather than both.
    if (lastRun && isRunLive(lastRun)) {
      throw new WorkspaceBusyError(workDir, lastRun);
    }
    if (pre.recreateFromBase) {
      // build (#153): a prior incomplete run left a checkout on a possibly
      // stale feature branch. Discard it and re-clone from the default branch
      // (below) so the re-triggered build starts again off current `main`.
      try {
        removeAgentTree(repoDir);
        log.info("Recreating from the default branch (discarded stale workspace)", {
          repoDir,
          lastRun: lastRun ?? "unknown",
        });
      } catch (err) {
        log.warn("Failed to remove stale workspace — attempting a fresh clone anyway", {
          repoDir,
          err,
        });
      }
      // fall through to the recreate-from-base clone below.
    } else if (!sanitizeOrDiscard(repoDir, pre)) {
      // fall through to a fresh clone into the emptied directory.
    } else {
      // Different run reusing this PR's workspace — refresh in place.
      refreshExistingClone(repoDir, harnessDir, pre);
      // A NEW run against a reused workspace is exactly the case the push gate
      // must not inherit: the fix family shares one workspace per PR, so a
      // `.git/lastlight-verify.sh` from a superseded diagnosis (possibly
      // written by the other fix workflow) is still sitting there. The
      // refresh's `git clean -fdx` cannot reach it — nothing cleans `.git/` —
      // so this delete is the only thing that does, and it sits outside the
      // refresh's try/catch on purpose: a failed fetch skips the clean entirely.
      resetVerifyScript(repoDir);
      resetPrNotesJournal(repoDir);
      return;
    }
  }
  cloneFresh(workDir, repoDir, url, authArgs, pre, harnessDir, scrub);
}

/** A base-branch fetch applies to this provisioning (see `ensureBaseAvailable`). */
function needsBaseRefresh(pre: PrePopulate): boolean {
  return !!pre.baseBranch && pre.baseBranch !== pre.branch && !pre.recreateFromBase;
}

/**
 * Whether `<workDir>/<repo>` is absent or a real directory. A symlink, file,
 * FIFO or other entry there is removed (never followed) and false returned.
 */
function checkoutDirIsPlain(workDir: string, repo: string): boolean {
  let st;
  try {
    st = lstatSync(join(workDir, repo));
  } catch {
    return true; // absent: the clone creates it
  }
  if (st.isDirectory() && !st.isSymbolicLink()) return true;
  log.warn("Workspace checkout path is not a directory — removing it and re-cloning", {
    repoDir: join(workDir, repo),
    symlink: st.isSymbolicLink(),
  });
  try {
    removeAgentPath(workDir, repo);
  } catch (err) {
    log.warn("Could not remove the checkout path", { repoDir: join(workDir, repo), err });
  }
  return false;
}

function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make a reused checkout's `.git/` safe for host git, or — when it cannot be
 * trusted at all — replace the checkout with an empty directory so the caller
 * clones afresh. Returns whether the checkout was kept.
 */
function sanitizeOrDiscard(repoDir: string, pre: PrePopulate): boolean {
  let reason: string;
  try {
    const res = sanitizeAgentGitDir(repoDir, {
      owner: pre.owner,
      repo: pre.repo,
      baseBranch: needsBaseRefresh(pre) ? pre.baseBranch : undefined,
    });
    if (res.ok) return true;
    reason = res.reason;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  log.warn("Reused workspace's git directory cannot be trusted — discarding it and re-cloning", {
    repoDir,
    reason,
  });
  discardCheckout(repoDir);
  return false;
}

/** The fresh-clone half of {@link prePopulateWorkspace}. */
function cloneFresh(
  workDir: string,
  repoDir: string,
  url: string,
  authArgs: string[],
  pre: PrePopulate,
  harnessDir: string,
  scrub: (s: unknown) => string,
): void {
  // Whatever checkout a manifest described is gone or about to be replaced.
  clearCheckoutManifests(harnessDir);
  // Clones run from the sandboxes root, which no sandbox mounts, so git never
  // discovers a repository an agent planted in the workspace root.
  const cloneCwd = dirname(workDir);
  const start = Date.now();
  const depth = pre.shallow ? "1" : "50";
  const shallowArgs = pre.shallow ? ["--single-branch"] : [];
  // Recreate-from-base workflows (build) always cut their branch from the
  // default branch — never `clone --branch <feature>`, which would resurrect a
  // stale *pushed* feature branch from an earlier incomplete run (#153).
  if (pre.recreateFromBase) {
    cloneDefaultAndCreateBranch(cloneCwd, repoDir, url, authArgs, depth, shallowArgs, pre, harnessDir, start, scrub);
    return;
  }
  if (pre.headFetchRef) {
    cloneFromFetchRef(cloneCwd, repoDir, url, authArgs, depth, shallowArgs, pre, harnessDir, start, scrub);
    return;
  }
  try {
    hostGit(
      cloneCwd,
      [...authArgs, "clone", "--branch", pre.branch, "--depth", depth, ...shallowArgs, "--", url, repoDir],
      { timeout: 120_000 },
    );
    normalizeOrigin(repoDir, pre);
    ensureBaseAvailable(repoDir, pre, authArgs, url, scrub);
    writeRunMarker(harnessDir, pre.runId);
    // A no-op on a fresh clone — kept so "every path that starts a new run
    // resets the scratch files" holds without a reader having to work out
    // which paths can and cannot have inherited one.
    resetVerifyScript(repoDir);
    resetPrNotesJournal(repoDir);
    const ms = Date.now() - start;
    log.info("Pre-cloned", { owner: pre.owner, repo: pre.repo, branch: pre.branch, repoDir, depth, durationMs: ms });
  } catch (err: any) {
    const firstError = scrub(err?.message) || scrub(err?.stderr?.toString?.()) || "unknown error";
    const looksLikeMissingBranch = /Remote branch .* not found|not found in upstream/i.test(firstError);
    if (looksLikeMissingBranch) {
      // Build-style workflows create a brand-new branch (e.g. `lastlight/N-slug`)
      // and push it later. The remote doesn't have it yet at pre-clone time —
      // clone the default branch, then create the target branch locally so
      // the agent enters a workspace already on the right branch.
      cloneDefaultAndCreateBranch(cloneCwd, repoDir, url, authArgs, depth, shallowArgs, pre, harnessDir, start, scrub);
      return;
    }
    // Don't kill the run on a failed pre-clone — fall through to an empty
    // workspace and let the agent clone via the MCP path as a backup.
    //
    // CRITICAL: execFileSync errors echo the failing command line, which
    // includes the `-c http.extraheader=AUTHORIZATION: basic <b64>` arg. The
    // base64 credential is scrubbed above before anything reaches the logs.
    log.warn("Pre-clone failed — agent will need to clone via MCP", {
      owner: pre.owner,
      repo: pre.repo,
      branch: pre.branch,
      reason: firstError,
    });
  }
}

/**
 * Replace a checkout that must not be reviewed with an EMPTY directory. Not a
 * bare delete: the backends pin the agent's cwd to `<workspace>/<repo>` (docker
 * `exec -w`), so a missing dir fails the agent at start instead of reaching its
 * MCP clone fallback. With no `.git` the next provision takes the fresh path,
 * and `git clone` accepts an empty target.
 */
function discardCheckout(repoDir: string): void {
  try {
    removeAgentTree(repoDir);
    mkdirSync(repoDir, { recursive: true });
  } catch (err) {
    log.warn("Could not discard the checkout", { repoDir, err });
  }
}

/**
 * Clone the head from `pre.headFetchRef` (a fork PR's `refs/pull/<N>/head`)
 * and check it out as the local `pre.branch`. Clones the default branch first
 * only to get a repository; the head is then fetched by ref and checked out
 * over it.
 *
 * NO missing-branch fallback, on purpose: a failure here leaves an empty
 * repo dir (the agent's MCP clone path), never the default branch under the
 * PR's name — that fallback is what reviewed `main` for every fork PR.
 */
function cloneFromFetchRef(
  cloneCwd: string,
  repoDir: string,
  url: string,
  authArgs: string[],
  depth: string,
  shallowArgs: string[],
  pre: PrePopulate,
  harnessDir: string,
  start: number,
  scrub: (s: unknown) => string,
): void {
  try {
    hostGit(cloneCwd, [...authArgs, "clone", "--depth", depth, ...shallowArgs, "--", url, repoDir], { timeout: 120_000 });
    hostGit(repoDir, [...authArgs, "fetch", "--depth", depth, "--", url, pre.headFetchRef!], { timeout: 120_000 });
    hostGit(repoDir, ["checkout", "-B", pre.branch, "FETCH_HEAD"], { timeout: 30_000 });
    normalizeOrigin(repoDir, pre);
    ensureBaseAvailable(repoDir, pre, authArgs, url, scrub);
    writeRunMarker(harnessDir, pre.runId);
    resetVerifyScript(repoDir);
    resetPrNotesJournal(repoDir);
    log.info("Pre-cloned head from fetch ref", {
      owner: pre.owner,
      repo: pre.repo,
      branch: pre.branch,
      ref: pre.headFetchRef,
      repoDir,
      depth,
      durationMs: Date.now() - start,
    });
  } catch (err: any) {
    const reason = scrub(err?.message) || scrub(err?.stderr?.toString?.()) || "unknown error";
    // Never leave a half-built checkout of the default branch behind: a later
    // phase would find a `.git` and review it.
    discardCheckout(repoDir);
    log.warn("Pre-clone from fetch ref failed — agent will need to clone via MCP", {
      owner: pre.owner,
      repo: pre.repo,
      ref: pre.headFetchRef,
      reason,
    });
  }
}

/**
 * Clone the repo's default branch into `repoDir` and create `pre.branch`
 * locally off it (`checkout -B`), then stamp the run marker. Shared by two
 * paths: the feature branch not existing on the remote yet (build-style first
 * run) and a recreate-from-base workflow deliberately re-cutting its branch
 * from the default (issue #153). Best-effort — on failure it logs a
 * token-scrubbed warning and leaves an empty workspace for the agent's MCP
 * clone fallback.
 */
function cloneDefaultAndCreateBranch(
  cloneCwd: string,
  repoDir: string,
  url: string,
  authArgs: string[],
  depth: string,
  shallowArgs: string[],
  pre: PrePopulate,
  harnessDir: string,
  start: number,
  scrub: (s: unknown) => string,
): void {
  try {
    hostGit(cloneCwd, [...authArgs, "clone", "--depth", depth, ...shallowArgs, "--", url, repoDir], { timeout: 120_000 });
    hostGit(repoDir, ["checkout", "-B", pre.branch], { timeout: 30_000 });
    normalizeOrigin(repoDir, pre);
    writeRunMarker(harnessDir, pre.runId);
    resetVerifyScript(repoDir);
    resetPrNotesJournal(repoDir);
    const ms = Date.now() - start;
    log.info("Pre-cloned default branch and created local branch", {
      owner: pre.owner,
      repo: pre.repo,
      repoDir,
      branch: pre.branch,
      durationMs: ms,
    });
  } catch (err: any) {
    const reason = scrub(err?.message) || scrub(err?.stderr?.toString?.()) || "unknown error";
    log.warn("Default-branch clone failed — agent will need to clone via MCP", {
      owner: pre.owner,
      repo: pre.repo,
      reason,
    });
  }
}

/**
 * Ensure the workspace can compute `origin/<base>...HEAD` — the three-dot PR
 * diff GitHub anchors review comments against, and the same diff the review
 * agent reads to understand the change. A read-only pr-review clone is
 * `--depth 1 --single-branch` on the PR *head*, so the base branch isn't
 * fetched at all; even a `--depth 50` clone can miss the merge-base when a PR
 * forked far behind base. Both symptoms surface as `git diff … no merge base`,
 * which used to demote every finding to the review body (recurred on
 * nearform/skillspro#1598, #1599) and left the agent fumbling for the diff.
 *
 * We fetch the base as a real remote-tracking ref and deepen BOTH refs — the
 * base AND the depth-1 head — until they share a merge-base, escalating depth
 * and finally unshallowing. Best-effort throughout: a failure just leaves the
 * plain clone (post-review's two-dot fallback still anchors the PR's own lines)
 * and never fails provisioning. Runs only for PR-diff workflows (a `baseBranch`
 * distinct from the head, never a recreate-from-base build).
 *
 * Called on EVERY provisioning path, including a later phase of the same run —
 * `origin/<base>` is otherwise frozen for the whole run and the fix phase
 * merges a base that is tens of minutes stale.
 */
function ensureBaseAvailable(
  repoDir: string,
  pre: PrePopulate,
  authArgs: string[],
  url: string,
  scrub: (s: unknown) => string,
): void {
  if (!needsBaseRefresh(pre)) return;
  const base = pre.baseBranch!;
  const dest = `+refs/heads/${base}:refs/remotes/origin/${base}`;
  const run = (args: string[], timeout = 120_000): void => {
    hostGit(repoDir, args, { timeout });
  };
  const hasMergeBase = (): boolean => {
    try {
      run(["merge-base", `origin/${base}`, "HEAD"], 30_000);
      return true;
    } catch {
      return false;
    }
  };
  // Deepen both the base ref and the head branch to the same absolute depth.
  // Always with an EXPLICIT `--depth`: a bare fetch into a shallow repository
  // has awkward depth semantics and can deepen much further than intended.
  const fetchBoth = (depthArgs: string[]): void => {
    try { run([...authArgs, "fetch", ...depthArgs, "--", url, dest]); } catch { /* best-effort */ }
    try { run([...authArgs, "fetch", ...depthArgs, "--", url, pre.headFetchRef ?? pre.branch]); } catch { /* best-effort */ }
  };
  // Put the base into `remote.origin.fetch`, so the ref we materialize below is
  // also REFRESHABLE by a plain `git fetch origin <base>` — the fix prompt's own
  // step 1. `--depth` implies `--single-branch`, so the configured refspec
  // covers the head branch only; git's opportunistic remote-tracking update
  // then skips `<base>` and the agent's fetch writes FETCH_HEAD and nothing
  // else, leaving the very next `git merge origin/<base>` on the stale ref.
  // `set-branches --add` does not dedupe and this runs once per phase, so read
  // the refspecs first. Best-effort on both halves — it is a second line of
  // defence, not the mechanism.
  const configuredRefspecs = (): string[] => {
    try {
      return hostGit(
        repoDir,
        ["config", "--get-all", "remote.origin.fetch"],
        { stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 },
      ).split("\n").map((l) => l.trim()).filter(Boolean);
    } catch {
      return [];
    }
  };
  if (!configuredRefspecs().includes(dest)) {
    try { run(["remote", "set-branches", "--add", "--", "origin", base], 15_000); } catch { /* best-effort */ }
  }
  try {
    fetchBoth(["--depth", "50"]);
    if (hasMergeBase()) return;
    // Stale PR forked >50 commits back — escalate, then fall back to full history.
    fetchBoth(["--depth", "500"]);
    if (hasMergeBase()) return;
    fetchBoth(["--unshallow"]);
    if (!hasMergeBase()) {
      log.warn("No merge-base found after deepening — post-review will anchor via its two-dot fallback", {
        owner: pre.owner,
        repo: pre.repo,
        base,
        branch: pre.branch,
      });
    }
  } catch (err: any) {
    log.warn("Could not ensure base — continuing with the plain clone", {
      base,
      repoDir,
      reason: scrub(err?.message),
    });
  }
}

/**
 * Point `origin` at the plain (credential-free) HTTPS URL. Runs on every clone
 * path so no token ever persists in `.git/config` — including workspaces cloned
 * by older code that baked `x-access-token:<token>@` into `remote.origin.url`
 * and are now reused post-deploy. Auth for subsequent fetch/push comes from the
 * `GIT_CONFIG_*` extraheader in the sandbox env, not the remote URL.
 * Best-effort: a failure here must not fail provisioning.
 */
function normalizeOrigin(
  repoDir: string,
  pre: PrePopulate,
): void {
  const url = `https://github.com/${pre.owner}/${pre.repo}.git`;
  try {
    hostGit(repoDir, ["remote", "set-url", "origin", url], { timeout: 15_000 });
  } catch (err) {
    log.warn("Could not normalize origin — continuing (auth rides the GIT_CONFIG_* extraheader, not origin.url)", {
      repoDir,
      err,
    });
  }
}

/**
 * Refresh a reused per-PR workspace in place: fetch the branch, hard-reset the
 * checkout to it, and `git clean` away stale tracked/untracked build output —
 * but **keep `node_modules`** (and any nested ones) so the next install is
 * incremental against a warm tree. The shared package cache (docker backend)
 * lives on a separate mount and is untouched by `git clean`.
 *
 * On any failure we leave the workspace as-is and do NOT advance the marker,
 * so the next run retries the refresh rather than reviewing a half-reset tree.
 */
function refreshExistingClone(
  repoDir: string,
  harnessDir: string,
  pre: PrePopulate,
): void {
  const b64 = githubBasicAuthB64(pre.token);
  const scrub = (s: unknown): string =>
    typeof s === "string"
      ? s.replaceAll(pre.token, "[REDACTED-TOKEN]").replaceAll(b64, "[REDACTED-AUTH]")
      : "";
  const url = `https://github.com/${pre.owner}/${pre.repo}.git`;
  const authArgs = githubExtraheaderArgs(pre.token);
  const depth = pre.shallow ? ["--depth", "1"] : ["--depth", "50"];
  const start = Date.now();
  try {
    // Every host fetch and clone here ends its options with `--`, so a branch
    // or ref name is only ever a positional.
    // Fetch the branch from the plain URL directly (auth via the one-shot `-c`
    // extraheader) so we don't depend on the stored remote — and never persist
    // any credential into .git/config.
    hostGit(repoDir, [...authArgs, "fetch", ...depth, "--", url, pre.headFetchRef ?? pre.branch], { timeout: 120_000 });
    // `-f`: the sanitizer deleted the agent's index, so the checkout builds a
    // fresh one from FETCH_HEAD's tree (files the old head tracked are then
    // untracked, and the clean below removes them).
    hostGit(repoDir, ["checkout", "-f", "-B", pre.branch, "FETCH_HEAD"], { timeout: 30_000 });
    hostGit(repoDir, ["reset", "--hard", "FETCH_HEAD"], { timeout: 30_000 });
    // -x removes ignored files (stale dist/, .turbo, coverage, …); -e keeps the
    // dependency trees warm so install is incremental. `node_modules` with no
    // leading slash matches at any depth (monorepos / workspaces).
    hostGit(repoDir, ["clean", "-fdx", "-e", "node_modules"], { timeout: 60_000 });
    normalizeOrigin(repoDir, pre);
    ensureBaseAvailable(repoDir, pre, authArgs, url, scrub);
    writeRunMarker(harnessDir, pre.runId);
    const ms = Date.now() - start;
    log.info("Refreshed reused workspace (fetch+reset+clean, node_modules kept)", {
      repoDir,
      branch: pre.branch,
      durationMs: ms,
    });
  } catch (err: any) {
    const reason = scrub(err?.message) || scrub(err?.stderr?.toString?.()) || "unknown error";
    if (pre.headFetchRef) {
      // A fork PR's existing checkout cannot be trusted to be the PR head — a
      // workspace from before the fetch ref existed holds the default branch
      // under the PR's name. Discard it rather than review it.
      discardCheckout(repoDir);
      log.warn("Refresh of reused fork-PR workspace failed — discarded the checkout", {
        repoDir,
        ref: pre.headFetchRef,
        reason,
      });
      return;
    }
    log.warn("Refresh of reused workspace failed — leaving it untouched; agent can re-fetch via MCP", {
      repoDir,
      reason,
    });
  }
}
