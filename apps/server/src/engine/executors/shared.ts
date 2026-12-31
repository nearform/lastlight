import { createHash } from "node:crypto";
import { MERGE_TARGETS_ENV } from "agentic-pi/dist/extensions/github/merge-targets.js";
import { tmpdir } from "node:os";
import { resolve, basename, join } from "path";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "fs";
import type { RunResult, ThinkingLevel } from "agentic-pi";
import {
  type ExecutorConfig,
  type ExecutionResult,
  type ExtensionStatusMap,
  type SkillsStatus,
} from "../github/profiles.js";
import { AgenticShim, truncateForLog, safeStringify } from "../event-shim.js";
import { BuildAssetStore, type BuildAssetRef } from "../../state/build-assets.js";
import { PR_NOTES_FILE_NAME, VERIFY_SCRIPT_NAME } from "../fix-scratch.js";
import { logger } from "../../logging/logger.js";
import {
  AgentFsError,
  copyAgentTree,
  ensureAgentDir,
  isSafeRelPath,
  readAgentFile,
  readAgentText,
  removeAgentPath,
  walkAgentFiles,
  writeAgentFile,
} from "../../sandbox/agent-fs.js";

const log = logger("executor");

/**
 * Shared building blocks for the per-backend executors
 * ({@link ../executors/backends.ts}). These have NO dependency on the
 * executors or the dispatcher, so the import DAG stays acyclic:
 * shared → backends → agent-executor.
 */

export const DEFAULT_MODEL = "anthropic/claude-sonnet-5-5";
export const DOCKER_WORKSPACE_DIR = "/home/agent/workspace";
// Directory holding one skill bundle per phase. Deliberately NOT named
// `.agents/skills` (pi's auto-discovery path): we map each phase's bundle
// explicitly via --skill / skillPaths so two phases sharing a workspace —
// sequential today, parallel via worktrees tomorrow — can never clobber each
// other's catalogue. The agent keeps cwd = the repo (no `cd` preamble on
// every command); the bundle is staged at the workspace ROOT — a sibling of
// the repo, never in its git tree — and reached by an absolute path. On
// docker/none that root is genuinely outside the repo. gondolin mounts only
// cwd, so there the bundle is staged under the repo and added to the
// checkout's local `.git/info/exclude` (never committed; see `excludeFromGit`).
export const SKILL_BUNDLE_ROOT = ".lastlight-skills";
export const THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off", "minimal", "low", "medium", "high", "xhigh",
]);

// ── The harness's two scratch files in a PR checkout ────────────────
//
// The fix loop's push gate and the PR journal. Both live inside the checkout's
// own `.git/` directory, which git never walks — the placement argument, and
// the #256 bug that produced it, is stated once in `../fix-scratch.ts`. What
// lives here is the half that needs `fs`: the start-of-run deletes.
export { VERIFY_SCRIPT_NAME, PR_NOTES_FILE_NAME };

/**
 * Start-of-run reset for the push gate (09-state-machine.md §S1, requirement
 * 3): delete any script an earlier attempt left behind.
 *
 * There is no `excludeFromGit` half — the gate lives under `.git/`, so nothing
 * has to be registered for it to stay out of the PR. This is purely about
 * STALENESS, and staleness is the whole reason it survives: the fix FAMILY
 * shares ONE workspace per PR (§S4), so a gate written by a superseded
 * diagnosis — possibly by the *other* fix workflow — outlives the run that
 * wrote it; the reused-workspace refresh's `git clean -fdx` cannot reach inside
 * `.git/`; and that clean sits inside a try/catch anyway, so a failed fetch
 * skips it entirely. A stale gate is worse than no gate: it passes green
 * against the wrong commands and authorises a push.
 *
 * Best-effort and non-fatal — a workspace we can't reset still runs, and the
 * agent is instructed to rewrite the script unconditionally anyway. No-op when
 * `repoDir` isn't a checkout (there is no `.git/` to write into).
 */
export function resetVerifyScript(repoDir: string): void {
  try {
    removeAgentPath(repoDir, VERIFY_SCRIPT_NAME);
  } catch (err: unknown) {
    log.warn(`Could not remove a stale ${VERIFY_SCRIPT_NAME}`, { err });
  }
}

/** Legacy alias for {@link PR_NOTES_FILE_NAME}, kept for existing importers. */
export const PR_NOTES_FILE = PR_NOTES_FILE_NAME;

/**
 * Start-of-run reset for the journal: delete anything a crashed earlier attempt
 * left behind.
 *
 * As with {@link resetVerifyScript}, there is no `excludeFromGit` half any
 * more — placement under `.git/` is the guarantee. What remains is provenance:
 * the delete is a belt for the harvest's own drain (`drainPrNotes` removes the
 * file after each phase), and it matters for exactly one case — a run that died
 * between the agent writing a note and `onPhaseEnd` reading it — where the file
 * would otherwise be re-attributed to the NEXT run, with that run's id stamped
 * on a claim it never made. Provenance that lies is worse than a lost note.
 *
 * Best-effort and non-fatal; no-op when `repoDir` isn't a checkout.
 */
export function resetPrNotesJournal(repoDir: string): void {
  try {
    removeAgentPath(repoDir, PR_NOTES_FILE_NAME);
  } catch (err: unknown) {
    log.warn(`Could not remove a stale ${PR_NOTES_FILE_NAME}`, { err });
  }
}

/**
 * A bundle directory the harness could not make safe to stage into: after it
 * replaced whatever sat at the bundle path, the directory still resolved
 * outside the workspace (something swapped a link in between). The root sits
 * in (or is) a checkout the agent and the PR's author can write, so staging
 * there would point the harness's `rmSync` and copy at a host path. The turn
 * fails with this message.
 */
export class UnsafeBundlePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeBundlePathError";
  }
}

/** Run an `agent-fs` operation, reporting a refusal as an {@link UnsafeBundlePathError}. */
function asBundleError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err: unknown) {
    if (err instanceof AgentFsError) throw new UnsafeBundlePathError(`Refusing to stage into ${err.path}: ${err.message}`);
    throw err;
  }
}

/**
 * `<root>/<bundleRoot>/<key>`, the step's bundle directory, cleared of any
 * previous turn's bundle. Both components are the harness's, so whatever a
 * checkout or an earlier turn put at either one is replaced, never followed.
 * With `create`, the directory is (re)made and re-checked by realpath; without
 * it (a step staging nothing) only a previous bundle under a real
 * `<bundleRoot>` is removed and nothing in the checkout is touched — a link or
 * file there holds nothing of ours.
 */
function prepareBundleDir(root: string, bundleRoot: string, key: string, create: boolean): string {
  const rel = `${bundleRoot}/${key}`;
  const dir = join(root, bundleRoot, key);
  if (!create) {
    // Only a previous bundle under a REAL `<bundleRoot>` is ours to remove; a
    // link or file there holds nothing of ours and is left alone.
    try {
      removeAgentPath(root, rel);
    } catch (err: unknown) {
      if (!(err instanceof AgentFsError)) throw err;
    }
    return dir;
  }
  return asBundleError(() => {
    // Both components are the harness's: whatever sits there is replaced,
    // never followed, then the step's dir is cleared and re-made.
    ensureAgentDir(root, bundleRoot, { replace: true });
    removeAgentPath(root, rel);
    return ensureAgentDir(root, rel, { replace: true });
  });
}

/**
 * Stage this phase's declared skills into a per-phase bundle directory at
 * `<workspaceRoot>/.lastlight-skills/<phaseKey>/<basename>/` and return the
 * staged skill dirs, so the caller can point pi at them explicitly (via
 * `--skill` for docker or `skillPaths` for the in-process backends). Each
 * skill is a directory containing SKILL.md plus any `scripts/` / `references/`
 * / `assets/` — the whole tree comes along.
 *
 * Keyed by phase so concurrent phases in one workspace never touch each
 * other's bundle: only the phase's own `<phaseKey>` subtree is cleared, so a
 * clean slate per phase doesn't disturb a sibling phase mid-run.
 *
 * Every backend gets a recursive copy (#650). A container's tools couldn't
 * resolve a link to a host path, gondolin mounts only cwd, and on `none` a
 * link looked like an empty folder to a search that doesn't follow links (an
 * agent's `find .lastlight-skills -name SKILL.md`), which once had a triage
 * conclude its skill wasn't staged. A few tens of KB per turn.
 *
 * Returns `undefined` when the phase declares no skills (after clearing its
 * bundle), so a phase with no `skills:` gets no catalogue at all.
 */
export function stageSkillBundle(
  workspaceRoot: string,
  phaseKey: string,
  skillPaths: string[] | undefined,
): string[] | undefined {
  const bundleDir = prepareBundleDir(workspaceRoot, SKILL_BUNDLE_ROOT, phaseKey, Boolean(skillPaths?.length));
  if (!skillPaths?.length) return undefined;
  const staged: string[] = [];
  for (const hostPath of skillPaths) {
    const dest = join(bundleDir, basename(hostPath));
    copyIntoBundle(hostPath, workspaceRoot, `${SKILL_BUNDLE_ROOT}/${phaseKey}/${basename(hostPath)}`);
    staged.push(dest);
  }
  return staged;
}

/** Caps on one staged skill or extension: the copy is synchronous. */
const MAX_BUNDLE_FILES = 10_000;
const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
const MAX_BUNDLE_DEPTH = 32;

/**
 * Copy the operator's skill or extension at `hostPath` (a file or a
 * directory; trusted, so a link in it is followed, as a dereferencing copy
 * would) to `<root>/<destRel>` in the workspace. Every directory is made by
 * {@link ensureAgentDir} (a link or file there replaced) and every file
 * written by {@link writeAgentFile} (temp file renamed in a pinned parent), so
 * a sandbox process still running cannot redirect the copy out of the
 * workspace by swapping a bundle directory for a link mid-copy.
 */
function copyIntoBundle(hostPath: string, root: string, destRel: string): void {
  let files = 0;
  let bytes = 0;
  const walk = (src: string, rel: string, depth: number): void => {
    const st = statSync(src);
    if (st.isDirectory()) {
      if (depth > MAX_BUNDLE_DEPTH) throw new UnsafeBundlePathError(`Refusing to stage ${hostPath}: deeper than ${MAX_BUNDLE_DEPTH} directories`);
      asBundleError(() => ensureAgentDir(root, rel, { replace: true }));
      for (const name of readdirSync(src).sort()) {
        if (!isSafeRelPath(name)) continue;
        walk(join(src, name), `${rel}/${name}`, depth + 1);
      }
      return;
    }
    if (!st.isFile()) return; // a socket or device in an operator bundle: nothing to copy
    if (++files > MAX_BUNDLE_FILES) throw new UnsafeBundlePathError(`Refusing to stage ${hostPath}: more than ${MAX_BUNDLE_FILES} files`);
    bytes += st.size;
    if (bytes > MAX_BUNDLE_BYTES) throw new UnsafeBundlePathError(`Refusing to stage ${hostPath}: more than ${MAX_BUNDLE_BYTES} bytes`);
    const data = readFileSync(src);
    asBundleError(() => writeAgentFile(root, rel, data, { mode: st.mode & 0o777 }));
  };
  walk(hostPath, destRel, 0);
}

/** Workspace-relative root of the per-step pi extension bundles (`.lastlight-pi/<step>/`). */
export const PI_EXTENSION_BUNDLE_ROOT = ".lastlight-pi";

/**
 * Stage this turn's pi extensions (the overlay's `pi/extensions/<name>.ts` files
 * or `<name>/` directories) into `<workspaceRoot>/.lastlight-pi/<stepKey>/` and
 * return the staged paths — the extension counterpart of
 * {@link stageSkillBundle}, keyed and cleared per step the same way. Used by
 * the CONTAINER backends only (docker / smol copy into the bind-mounted
 * workspace): the in-process backends load extensions in the harness process,
 * so they pass the overlay's own files instead of a copy in the checkout. Each
 * entry keeps its basename, so a
 * directory extension keeps its `index.ts` and siblings. Re-staged every turn:
 * whatever a previous turn's agent wrote over a staged copy is replaced.
 */
export function stagePiExtensionBundle(
  workspaceRoot: string,
  stepKey: string,
  hostPaths: string[] | undefined,
  mode: "symlink" | "copy",
): string[] | undefined {
  const bundleDir = prepareBundleDir(workspaceRoot, PI_EXTENSION_BUNDLE_ROOT, stepKey, Boolean(hostPaths?.length));
  if (!hostPaths?.length) return undefined;
  return hostPaths.map((hostPath) => {
    const dest = join(bundleDir, basename(hostPath));
    if (mode === "symlink") symlinkSync(hostPath, dest);
    else copyIntoBundle(hostPath, workspaceRoot, `${PI_EXTENSION_BUNDLE_ROOT}/${stepKey}/${basename(hostPath)}`);
    return dest;
  });
}

/**
 * Sanitized per-phase key for the skill bundle directory. Phase name first
 * (unique even for loop iterations like `reviewer_fix_1`), then workflow name,
 * then a constant fallback — so the bundle is always isolated per phase.
 */
export function skillBundleKey(config: ExecutorConfig): string {
  const raw = config.telemetry?.phaseName || config.telemetry?.workflowName || "phase";
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, "_") || "phase";
  // A durable step name uses `:` as its separator, so `a:b_c` and `a_b:c`
  // would both sanitise to `a_b_c` and share one bundle directory. A name the
  // sanitising changed gets a short hash of the raw name; a YAML phase name
  // (already safe) keeps its key exactly.
  return safe === raw ? safe : `${safe}-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
}

/**
 * Add `entry` to a checkout's local `.git/info/exclude` (idempotent) so the
 * agent's own `git add`/`commit` can never pick it up. This file lives inside
 * `.git/` — it is never tracked, committed, or pushed, and it leaves the repo's
 * real `.gitignore` untouched; the exclusion applies only to this ephemeral
 * sandbox checkout. Used for the gondolin backend, where the skill bundle must
 * be staged under cwd (the only mounted dir) rather than as an out-of-repo
 * sibling. No-op when `repoDir` isn't a git checkout (e.g. the workspace root).
 *
 * Directories only — it writes `/<entry>/`. It used to take a `kind` flag for
 * the push gate and the PR journal, which are files; both now live under
 * `.git/` (see the two sections above), where git cannot see them at all and
 * nothing needs excluding. Every remaining caller registers a directory.
 */
export function excludeFromGit(repoDir: string, entry: string): void {
  // The checkout is agent-written: `.git`, `.git/info` and `info/exclude` may
  // each be a symlink, a FIFO or a hard link to a host file. A `.git` that is
  // not a real directory is not a checkout we stage into; the file is read
  // through `agent-fs` (capped, never followed) and rewritten by
  // replace-by-rename, so nothing is ever appended through a link.
  let gitSt;
  try {
    gitSt = lstatSync(join(repoDir, ".git"));
  } catch {
    return; // not a checkout — nothing to exclude
  }
  if (gitSt.isSymbolicLink() || !gitSt.isDirectory()) {
    log.warn("Not excluding from git: .git is not a plain directory", { repoDir, entry });
    return;
  }
  const rel = ".git/info/exclude";
  const line = `/${entry}/`;
  let current = "";
  try {
    current = readAgentText(repoDir, rel, { maxBytes: MAX_GIT_EXCLUDE_BYTES }) ?? "";
  } catch (err: unknown) {
    if (!(err instanceof AgentFsError)) throw err;
    // A link, FIFO, hard link or oversize file is not an exclude file we keep:
    // it is replaced below with just our line (agent-fs logged the refusal).
  }
  if (current.split(/\r?\n/).includes(line)) return;
  ensureAgentDir(repoDir, ".git/info", { replace: true });
  writeAgentFile(repoDir, rel, `${current}${current.length && !current.endsWith("\n") ? "\n" : ""}${line}\n`);
}

/** Cap on how much of a checkout's `.git/info/exclude` is read back. */
const MAX_GIT_EXCLUDE_BYTES = 256 * 1024;

// ── Server-mode build assets ────────────────────────────────────────
//
// In "server" mode the per-phase handoff docs live in the Last Light store
// rather than being committed into the target repo. The seam is symmetric to
// the skill bundle but bidirectional: stage the run's stored docs into
// `<baseDir>/.lastlight/<issueKey>/` before the agent runs (so a later phase /
// resumed run sees prior context), and harvest whatever the phase wrote back
// to the store afterwards. `baseDir` is chosen by `hostRepoDirFor` in the
// orchestrator:
//   - Relocated runs (server + pre-cloned + docker/none/smol) use the sandbox
//     **workspace root** — a sibling of the checkout — so the docs sit OUTSIDE
//     the repo tree and the agent's `git add -A` structurally can't reach them.
//     The agent gets there via `{{issueDir}}` = `../.lastlight/<issueKey>`, and
//     `excludeFromGit` below no-ops (the workspace root has no `.git`).
//   - Otherwise (gondolin, which mounts only cwd; or repo mode) the docs sit at
//     the in-repo `.lastlight/<issueKey>/` — the SAME relative path as repo
//     mode — and stay out of git via the prompt-level commit gate plus this
//     `.git/info/exclude` backstop against a stray `git add -A`.
const ARTIFACT_DIR_ROOT = ".lastlight";

export interface ServerArtifacts {
  store: BuildAssetStore;
  ref: BuildAssetRef;
  /** Host path to `<repo>/.lastlight/<issueKey>` (the staged doc dir). */
  dir: string;
  /** Host path to the repo checkout root. */
  repoDir: string;
}

/**
 * Resolve the server-mode artifact context for a run, or undefined when not in
 * server mode (the default — the whole seam is then skipped and behaviour is
 * byte-for-byte repo mode). `hostRepoDir` is the host-visible repo checkout
 * (for docker that's the bind-mounted workspace path, not the in-container one).
 */
export function serverArtifacts(config: ExecutorConfig, hostRepoDir: string): ServerArtifacts | undefined {
  if (config.buildAssets !== "server" || !config.buildAssetsDir || !config.buildAssetsKey) {
    return undefined;
  }
  const store = new BuildAssetStore(config.buildAssetsDir);
  const ref = config.buildAssetsKey;
  return { store, ref, dir: join(hostRepoDir, ARTIFACT_DIR_ROOT, ref.issueKey), repoDir: hostRepoDir };
}

/**
 * How a run learns the GitHub repository id of its target (installed at boot,
 * `setArtifactRepoIdResolver`); unset ⇒ nothing is recorded, and the unsigned
 * public media route serves none of the repo's artifacts.
 */
export type ArtifactRepoIdResolver = (owner: string, repo: string) => Promise<number>;
let artifactRepoIdResolver: ArtifactRepoIdResolver | undefined;

export function setArtifactRepoIdResolver(fn: ArtifactRepoIdResolver | undefined): void {
  artifactRepoIdResolver = fn;
}

/**
 * Record, beside the repo's stored artifacts, the GitHub repository id they
 * are written for — once per repo (the first id stays; see
 * `BuildAssetStore.recordRepoId`). Best-effort: a failed lookup records
 * nothing, which only keeps the unsigned media route closed.
 */
export async function recordArtifactRepo(art: ServerArtifacts | undefined): Promise<void> {
  const resolve = artifactRepoIdResolver;
  if (!art || !resolve) return;
  const { owner, repo } = art.ref;
  try {
    if (art.store.repoIdOf(owner, repo) !== undefined) return;
    const outcome = art.store.recordRepoId(owner, repo, await resolve(owner, repo));
    if (outcome === "conflict") {
      log.warn("artifacts stored under this repo name belong to another repository id; it stays recorded", { repo: `${owner}/${repo}` });
    }
  } catch (err: unknown) {
    log.warn("Could not record the repository id of build assets", { repo: `${owner}/${repo}`, err });
  }
}

/**
 * Caps on one stage/harvest of a run's docs. The harvest side reads a
 * directory the agent wrote, so "a handful of markdown files" is a hope, not a
 * bound; screenshots are the largest thing legitimately there.
 */
const ARTIFACT_MAX_FILES = 2_000;
const ARTIFACT_MAX_BYTES = 256 * 1024 * 1024;

/** `.lastlight/<issueKey>` relative to `art.repoDir`, or undefined for a key that is not one plain segment. */
function artifactRel(art: ServerArtifacts): string | undefined {
  const rel = `${ARTIFACT_DIR_ROOT}/${art.ref.issueKey}`;
  return isSafeRelPath(rel) && !art.ref.issueKey.includes("/") ? rel : undefined;
}

/**
 * The artifact dir, every component a real directory inside `repoDir`, or
 * undefined when it is missing or is not (a symlinked `.lastlight` or
 * `<issueKey>` — committed in the PR head or planted by an earlier turn —
 * holds nothing of ours and is never read through).
 */
function existingArtifactDir(art: ServerArtifacts): string | undefined {
  const rel = artifactRel(art);
  return rel ? existingAgentDir(art.repoDir, rel) : undefined;
}

/** `root/rel`, every component a real directory, or undefined (missing, or a link or file on the way). */
function existingAgentDir(root: string, rel: string): string | undefined {
  let cur = root;
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return undefined;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      log.warn("Not reading build assets from a non-directory", { path: cur, kind: st.isSymbolicLink() ? "symlink" : "file" });
      return undefined;
    }
  }
  return cur;
}

/**
 * `snapshotFiles` for a dir the agent wrote: relative path → ctime of every
 * regular file ({@link walkAgentFiles}: no symlinked subdirectory descended),
 * capped at {@link ARTIFACT_MAX_FILES} entries.
 */
function snapshotAgentFiles(dir: string): Map<string, number> {
  return new Map([...walkAgentFiles(dir, { maxFiles: ARTIFACT_MAX_FILES })].map(([rel, st]) => [rel, st.ctimeMs]));
}

/**
 * The host dir a turn writes the run's handoff notes in: server mode's staged
 * dir, or repo mode's `notesDir` in the checkout (`hostRepoDir`). Undefined
 * when the run has neither, or it isn't a real directory.
 */
export function turnNotesDir(config: ExecutorConfig, hostRepoDir: string): string | undefined {
  const art = serverArtifacts(config, hostRepoDir);
  if (art) return existingArtifactDir(art);
  const rel = config.notesDir?.replace(/\/+$/, "");
  return rel && isSafeRelPath(rel) ? existingAgentDir(hostRepoDir, rel) : undefined;
}

/** {@link snapshotAgentFiles} of a notes dir, or an empty map when there's none yet. */
export function snapshotNotes(dir: string | undefined): Map<string, number> {
  try {
    return dir ? snapshotAgentFiles(dir) : new Map();
  } catch (err: unknown) {
    log.warn("Could not read the run's notes", { err });
    return new Map();
  }
}

/** The notes files whose change time moved since `before`: what the turn wrote, identical text or not. */
export function notesWrittenSince(dir: string | undefined, before: Map<string, number>): string[] {
  return [...snapshotNotes(dir)].filter(([file, ctime]) => before.get(file) !== ctime).map(([file]) => file);
}

/** A fresh private directory the harvest copies the agent's docs into before the store sees them. */
function withScratchDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "lastlight-assets-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Stage stored docs into the workspace + exclude the dir from git (server mode). */
export function stageArtifactsIn(art: ServerArtifacts | undefined): void {
  if (!art) return;
  try {
    const rel = artifactRel(art);
    if (!rel) throw new Error(`refusing build-asset key ${art.ref.issueKey}`);
    // Stage the run's stored docs into `<repoDir>/.lastlight/<issueKey>/`. This
    // is safe for every workflow shape here: pre-cloned workflows (build, pr-*)
    // already have the checkout at `repoDir`, and non-pre-cloned ones (explore)
    // clone the repo into a *subdir* — so `repoDir` is the workspace root and a
    // `.lastlight/` there never collides with the agent's clone. (A future
    // workflow that `git clone … .` into cwd would be the one exception.)
    //
    // Both components are the harness's, so a link or file at either is
    // replaced, never followed; each staged file replaces whatever sits at its
    // name (a planted link included) rather than being written through it.
    const dir = ensureAgentDir(art.repoDir, rel, { replace: true });
    const src = art.store.dirFor(art.ref);
    let srcSt;
    try {
      srcSt = lstatSync(src);
    } catch {
      srcSt = undefined; // nothing stored yet: the first phase starts empty
    }
    if (srcSt?.isDirectory()) copyAgentTree(src, dir, { maxFiles: ARTIFACT_MAX_FILES, maxBytes: ARTIFACT_MAX_BYTES });
    // Backstop the prompt-level commit gate: when this is a real checkout, keep
    // the docs out of the agent's `git add -A` feature commit. No-op at the
    // workspace root (no `.git`), where the docs sit outside the repo subtree
    // and are never in the repo's git tree anyway.
    excludeFromGit(art.repoDir, ARTIFACT_DIR_ROOT);
  } catch (err: unknown) {
    log.warn("Could not stage build assets", { err });
  }
}

/**
 * Persist docs the phase wrote back to the store (server mode). The agent's
 * dir is first copied — regular files only, no link followed, within caps —
 * into a private scratch dir, and the store harvests from that.
 */
export function harvestArtifactsOut(art: ServerArtifacts | undefined): void {
  if (!art) return;
  try {
    const dir = existingArtifactDir(art);
    if (!dir) return;
    withScratchDir((scratch) => {
      copyAgentTree(dir, scratch, { maxFiles: ARTIFACT_MAX_FILES, maxBytes: ARTIFACT_MAX_BYTES });
      art.store.harvestFrom(art.ref, scratch);
    });
  } catch (err: unknown) {
    log.warn("Could not harvest build assets", { err });
  }
}

/** Record the docs' change times for {@link harvestChangedArtifactsOut} (server mode). */
export function snapshotArtifacts(art: ServerArtifacts | undefined): Map<string, number> | undefined {
  if (!art) return undefined;
  try {
    const dir = existingArtifactDir(art);
    return dir ? snapshotAgentFiles(dir) : new Map();
  } catch (err: unknown) {
    log.warn("Could not read build assets; this phase's changes won't be saved", { err });
    return undefined;
  }
}

/** Persist only the docs that changed since `before` to the store (server mode). */
export function harvestChangedArtifactsOut(
  art: ServerArtifacts | undefined,
  before: Map<string, number> | undefined,
): void {
  if (!art || !before) return;
  try {
    const dir = existingArtifactDir(art);
    if (!dir) return;
    const changed = [...snapshotAgentFiles(dir)].filter(([file, ctime]) => before.get(file) !== ctime);
    if (changed.length === 0) return;
    if (changed.length > ARTIFACT_MAX_FILES) throw new Error(`refusing to harvest ${changed.length} build assets`);
    withScratchDir((scratch) => {
      let bytes = 0;
      for (const [file] of changed) {
        const rel = file;
        if (!isSafeRelPath(rel)) continue; // a name no plain path can carry is not a doc
        // Each changed file is read through agent-fs (no link, FIFO or hard
        // link; capped), so the store never copies from the agent's tree.
        let data: Buffer | undefined;
        try {
          data = readAgentFile(dir, rel, { maxBytes: ARTIFACT_MAX_BYTES - bytes });
        } catch (err: unknown) {
          if (err instanceof AgentFsError && err.code !== "too_large") continue; // swapped since the walk: skipped, logged
          throw err;
        }
        if (!data) continue;
        bytes += data.length;
        writeAgentFile(scratch, rel, data);
      }
      // Everything in scratch changed: an empty `before` harvests all of it.
      art.store.harvestChangedFrom(art.ref, scratch, new Map());
    });
  } catch (err: unknown) {
    log.warn("Could not harvest build assets", { err });
  }
}

export class RunResultAccumulator {
  private sessionId?: string;
  private finalText = "";
  private agentEnded = false;
  private toolErrors = false;
  private maxStepsReached = false;
  private lastToolError?: { tool?: string; message: string };
  // Each tool's most recent result, by name: what `mustSucceed` checks.
  private lastByTool = new Map<string, { message: string } | null>();
  // True iff the MOST RECENT tool result errored. Distinct from a sticky
  // "some tool errored": a later successful tool clears it. Drives error_tool.
  private lastToolErrored = false;
  // True iff the last assistant turn ended with a tool call — i.e. the agent
  // asked for a tool and the loop terminated before it could respond to the
  // result. That's a truncated run (pi hit its internal step cap mid-task),
  // not a finished one. See `finalizeFromRunResult`'s truncation guard.
  private lastAssistantHadToolCall = false;
  private lastOutputCap: OutputCapStop = "none";
  private fatalError?: { name: string; message: string };
  private snapshotStats?: RunResult["stats"];
  private messages: unknown[] = [];

  // Per-message usage accumulation (the compaction-proof source).
  private assistantMessages = 0;
  private userMessages = 0;
  private toolCalls = 0;
  private toolResults = 0;
  private msgInput = 0;
  private msgOutput = 0;
  private msgCacheRead = 0;
  private msgCacheWrite = 0;
  private msgCost = 0;

  // Extension status events (file-search / github / web-search), keyed by
  // extension name. Emitted once each at run start; we keep the raw payload
  // (minus type/extension) so build() can map them onto the RunResult.
  private ext: Record<string, Record<string, unknown>> = {};

  // Skill-loading status. agentic-pi emits a single (gated) `skills_status`
  // event at run start; we keep the raw payload (minus type) so skills()
  // can normalize it onto the RunResult, mirroring `ext` above for tools.
  private skillsRaw?: Record<string, unknown>;

  feed(r: Record<string, unknown>): void {
    switch (r.type) {
      case "session":
        if (typeof r.id === "string") this.sessionId = r.id;
        break;
      case "extension_status": {
        if (typeof r.extension === "string") {
          const { type: _t, extension: _e, ...rest } = r;
          this.ext[r.extension] = rest;
        }
        break;
      }
      case "skills_status": {
        const { type: _t, ...rest } = r;
        this.skillsRaw = rest;
        break;
      }
      case "message_end": {
        const m = r.message as
          | {
              role?: string;
              content?: Array<{ type?: string; text?: string }>;
              usage?: Record<string, unknown>;
              stopReason?: string;
            }
          | undefined;
        if (m?.role === "assistant" && Array.isArray(m.content)) {
          const text = m.content
            .filter((c) => c.type === "text" && typeof c.text === "string")
            .map((c) => c.text as string)
            .join("");
          if (text) this.finalText = text;
          this.assistantMessages += 1;
          const toolCallsInTurn = m.content.filter((c) => c.type === "toolCall").length;
          this.toolCalls += toolCallsInTurn;
          // Track whether the *latest* assistant turn requested a tool. If the
          // run ends here (no synthesis turn follows the tool result), the
          // agent was cut off mid-task.
          this.lastAssistantHadToolCall = toolCallsInTurn > 0;
          // ...and whether it stopped at the provider's output-token cap. A
          // reasoning model can spend the whole cap thinking and stop with
          // "length" and no answer, while `finalText` still holds an EARLIER
          // turn's text — so the empty-answer guard alone cannot see it.
          this.lastOutputCap =
            m.stopReason !== "length" ? "none" : text.trim().length > 0 ? "partial" : "no-answer";
          this.accumulateUsage(m.usage);
        } else if (m?.role === "user") {
          this.userMessages += 1;
        }
        break;
      }
      case "tool_execution_end": {
        this.toolResults += 1;
        this.lastToolErrored = r.isError === true;
        const tool =
          typeof r.tool === "string"
            ? r.tool
            : typeof r.toolName === "string"
            ? r.toolName
            : undefined;
        if (r.isError === true) {
          this.toolErrors = true;
          // Keep the actual failure text (not just a boolean) so a run that
          // ends in `error_tool` can report which tool failed and why —
          // e.g. a provider `insufficient_quota` surfaced through an MCP
          // call, or a bash command's stderr. Last error wins (it's the
          // one that ended the run). truncate: tool output can be huge.
          const raw = r.error ?? r.result ?? r.output;
          const message = truncateForLog(
            typeof raw === "string" ? raw : safeStringify(raw),
            4096,
          );
          if (message) this.lastToolError = { tool, message };
          if (tool) this.lastByTool.set(tool, { message });
        } else {
          // The GitHub tools never throw: a failure comes back as an ordinary
          // result, `{ error, status, … }` (agentic-pi's `safeRun`), so a
          // required tool's failure is read from the result too.
          // A call nested in a codemode script (`parentToolCallId`) counts like
          // any other, on purpose: in codemode's `only` mode tools are reached
          // only from scripts, so skipping them would switch `mustSucceed`
          // off, and a failure the script caught still left the work undone.
          // A retry that succeeds clears it, as everywhere.
          if (tool) {
            const reported = reportedToolError(r.result);
            this.lastByTool.set(tool, reported === undefined ? null : { message: truncateForLog(reported, 4096) });
          }
          // A later successful tool means the run did NOT end on a failing tool.
          // Clear the stale error so toolError() names the LAST failing call
          // (or nothing), not one from earlier in the run.
          this.lastToolError = undefined;
        }
        break;
      }
      case "agent_end":
        this.agentEnded = true;
        if (Array.isArray(r.messages)) this.messages = r.messages;
        break;
      case "max_steps_reached":
        this.maxStepsReached = true;
        break;
      case "usage_snapshot":
        this.snapshotStats = r.stats as RunResult["stats"];
        break;
      case "fatal_error":
        this.fatalError = r.error as { name: string; message: string };
        break;
    }
  }

  private accumulateUsage(usage: Record<string, unknown> | undefined): void {
    if (!usage || typeof usage !== "object") return;
    const num = (v: unknown): number =>
      typeof v === "number" && Number.isFinite(v) ? v : 0;
    this.msgInput += num(usage.input);
    this.msgOutput += num(usage.output);
    this.msgCacheRead += num(usage.cacheRead);
    this.msgCacheWrite += num(usage.cacheWrite);
    const cost = usage.cost as { total?: unknown } | undefined;
    if (cost && typeof cost === "object") this.msgCost += num(cost.total);
  }

  /** Stats summed from per-message usage, or undefined if none was seen. */
  private accumulatedStats(): RunResult["stats"] | undefined {
    const total =
      this.msgInput + this.msgOutput + this.msgCacheRead + this.msgCacheWrite;
    if (this.assistantMessages === 0 && total === 0) return undefined;
    return {
      userMessages: this.userMessages,
      assistantMessages: this.assistantMessages,
      toolCalls: this.toolCalls,
      toolResults: this.toolResults,
      tokens: {
        input: this.msgInput,
        output: this.msgOutput,
        cacheRead: this.msgCacheRead,
        cacheWrite: this.msgCacheWrite,
        total,
      },
      cost: this.msgCost,
    };
  }

  /**
   * Prefer the per-message accumulation (compaction-proof) over pi's
   * terminal `usage_snapshot`. Fall back to the snapshot only when the
   * accumulation carries no token data — e.g. a provider that doesn't
   * report per-message usage — so a non-compacted snapshot still wins.
   */
  bestStats(): RunResult["stats"] | undefined {
    const acc = this.accumulatedStats();
    if (acc && acc.tokens.total > 0) return acc;
    return this.snapshotStats ?? acc;
  }

  build(exitCode: 0 | 1 | 2): RunResult {
    return {
      exitCode: exitCode as RunResult["exitCode"],
      ok: exitCode === 0 && !this.fatalError,
      agentEnded: this.agentEnded,
      toolErrors: this.toolErrors,
      lastToolErrored: this.lastToolErrored,
      maxStepsReached: this.maxStepsReached,
      fatalError: this.fatalError,
      sessionId: this.sessionId,
      finalText: this.finalText,
      messages: this.messages,
      stats: this.bestStats(),
      records: [],
      warnings: [],
    };
  }

  /**
   * Normalized extension status captured from `extension_status` events
   * (file-search / github / web-search), or undefined if none reported.
   * Decoupled from agentic-pi's `RunResult` type, which lags the runtime —
   * the docker sandbox's agentic-pi emits file-search even when the harness's
   * pinned `RunResult` type doesn't yet declare it.
   */
  extensions(): ExtensionStatusMap | undefined {
    const out: ExtensionStatusMap = {};
    for (const [name, v] of Object.entries(this.ext)) {
      if (v && typeof v.status === "string") {
        out[name] = {
          status: v.status,
          ...(typeof v.mode === "string" ? { mode: v.mode } : {}),
          ...(typeof v.provider === "string" ? { provider: v.provider } : {}),
          ...(typeof v.toolCount === "number" ? { toolCount: v.toolCount } : {}),
          ...(typeof v.reason === "string" ? { reason: v.reason } : {}),
          ...(Array.isArray(v.servers) ? { servers: mcpServerStatuses(v.servers) } : {}),
        };
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /**
   * Normalized skill-loading status from the gated `skills_status` event, or
   * undefined if none was reported (agentic-pi suppresses it on a run that
   * configured no skills and discovered none). The skill-loading counterpart
   * to {@link extensions}.
   */
  skills(): SkillsStatus | undefined {
    const s = this.skillsRaw;
    if (!s || typeof s.status !== "string") return undefined;
    const skills = Array.isArray(s.skills)
      ? s.skills
          .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
          .map((x) => ({
            name: typeof x.name === "string" ? x.name : "",
            source: typeof x.source === "string" ? x.source : "",
            modelInvocable: x.modelInvocable === true,
          }))
      : [];
    return {
      status: s.status,
      discovered: typeof s.discovered === "number" ? s.discovered : skills.length,
      skills,
      mappedPaths: Array.isArray(s.mappedPaths)
        ? s.mappedPaths.filter((p): p is string => typeof p === "string")
        : [],
      noSkills: s.noSkills === true,
    };
  }

  /**
   * The last tool result that came back with `isError: true`, including the
   * failure text — or undefined if no tool errored. This is what turns a
   * bare `error_tool` stop reason into a human-readable cause.
   */
  toolError(): { tool?: string; message: string } | undefined {
    return this.lastToolError;
  }

  /**
   * The first of `tools` whose LAST call in the turn errored, with its error —
   * or undefined. A later success clears an earlier failure, and a tool never
   * called is no failure (`AgentStepOptions.mustSucceed`, #634).
   */
  requiredToolFailure(tools: readonly string[] | undefined): { tool: string; message: string } | undefined {
    for (const tool of tools ?? []) {
      const last = this.lastByTool.get(tool);
      if (last) return { tool, message: last.message || "(no error text)" };
    }
    return undefined;
  }

  /**
   * True iff the run's final assistant turn ended on a tool call — meaning
   * the agent intended to keep going but the loop stopped before it could
   * respond to the tool result and write its answer. The signal a run was
   * truncated (step-limit) rather than genuinely finished.
   */
  endedOnToolCall(): boolean {
    return this.lastAssistantHadToolCall;
  }

  /**
   * Whether the run's final assistant turn stopped at the provider's
   * output-token cap (pi stop reason "length"): `"no-answer"` when that turn
   * wrote no text of its own (so whatever `finalText` holds is an earlier
   * turn's), `"partial"` when it did, `"none"` otherwise.
   */
  outputCapStop(): OutputCapStop {
    return this.lastOutputCap;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────

/** See {@link RunResultAccumulator.outputCapStop}. */
export type OutputCapStop = "none" | "partial" | "no-answer";

/** Provider account/billing/auth failures pi may surface as error text. */
const ACCOUNT_ERROR_MARKERS = [
  "credit balance",
  "insufficient_quota",
  "insufficient quota",
  "rate limit",
  "unauthorized",
  "invalid_api_key",
];

/**
 * Detect a provider account error (out of credit, quota, rate-limited, bad key)
 * that pi may have surfaced as plain text rather than a hard failure.
 *
 * Critically, on a **successful** run we scan ONLY the genuine provider-error
 * channel (`agentErrorMessage`, which `extractAgentError` already turns into a
 * non-success stopReason when set — so it's empty here). The agent's own output
 * (`finalText`) and tool results (`fatalError`, `toolError`) are NOT scanned on
 * success: a legitimate `verify`/`qa-test` report or a `curl` probing a 401
 * endpoint routinely contains "unauthorized" / "rate limit" as part of the task
 * itself, and folding that in would wrongly fail a genuinely successful run
 * (and drop its report). Only on a failed run do we fold those in to label why.
 */
export function detectAccountError(opts: {
  success: boolean;
  fatalErrorMessage?: string;
  agentErrorMessage?: string;
  finalText?: string;
  toolErrorText?: string;
}): boolean {
  const combined = [
    opts.success ? undefined : opts.fatalErrorMessage,
    opts.agentErrorMessage,
    opts.success ? undefined : opts.finalText,
    opts.success ? undefined : opts.toolErrorText,
  ]
    .filter((s): s is string => typeof s === "string" && s.length > 0)
    .join("\n")
    .toLowerCase();
  return ACCOUNT_ERROR_MARKERS.some((m) => combined.includes(m));
}

/** Most MCP servers one turn's status records; an execution row stays small. */
const MAX_MCP_SERVER_STATUSES = 50;

/**
 * agentic-pi's `mcp` extension_status `servers[]`, bounded for the execution
 * row: name, state, tool count and a short error — never the server's config.
 */
function mcpServerStatuses(raw: unknown[]): { name: string; state: string; tools?: number; error?: string }[] {
  return raw
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string")
    .slice(0, MAX_MCP_SERVER_STATUSES)
    .map((x) => ({
      name: String(x.name).slice(0, 100),
      state: typeof x.state === "string" ? x.state.slice(0, 40) : "unknown",
      ...(typeof x.tools === "number" ? { tools: x.tools } : {}),
      ...(typeof x.error === "string" ? { error: x.error.slice(0, 200) } : {}),
    }));
}

/**
 * The error a tool reported in an otherwise ordinary result: agentic-pi's
 * GitHub tools catch every failure and return `{ error, status, transient,
 * hint }` as their JSON text content. The text is read from pi's
 * `{ content: [{ type: "text", text }] }` result or from a result already
 * flattened to a string (the Claude Code transcript's form). Undefined for
 * any other result.
 */
export function reportedToolError(result: unknown): string | undefined {
  const texts: unknown[] = typeof result === "string" ? [result] : [];
  const content = (result as { content?: unknown } | null | undefined)?.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if ((part as { type?: unknown } | null)?.type === "text") texts.push((part as { text?: unknown }).text);
    }
  }
  for (const text of texts) {
    if (typeof text !== "string" || !text.trimStart().startsWith("{")) continue;
    try {
      const parsed = JSON.parse(text) as { error?: unknown; status?: unknown };
      if (typeof parsed?.error === "string" && parsed.error) {
        return typeof parsed.status === "number" ? `${parsed.error} (HTTP ${parsed.status})` : parsed.error;
      }
    } catch {
      // Not JSON: not the GitHub tools' error shape.
    }
  }
  return undefined;
}

export function finalizeFromRunResult(
  result: RunResult,
  _prompt: string,
  shim: AgenticShim,
  startTime: number,
  extensions?: ExtensionStatusMap,
  skills?: SkillsStatus,
  toolError?: { tool?: string; message: string },
  endedOnToolCall = false,
  outputCap: OutputCapStop = "none",
  requiredToolFailure?: { tool: string; message: string },
): ExecutionResult {
  const durationMs = Date.now() - startTime;
  const stats = result.stats;
  // pi-agent-core swallows provider API errors (insufficient_quota, rate
  // limit, auth) inside `handleRunFailure`: it synthesizes an assistant
  // message with stopReason "error" + errorMessage and emits a clean
  // agent_end. Without this check the run would map to "success" and the
  // workflow would silently advance with no output. See message scan below.
  const agentError = extractAgentError(result);
  const mappedStopReason = agentError?.stopReason ?? mapStopReason(result);
  const reclassified = reclassifySuccess(mappedStopReason, {
    hasAgentError: !!agentError,
    endedOnToolCall,
    // Only a capped turn with no text of its own is demoted: a long answer cut
    // at the cap still carries what it said, and passed before this check.
    endedOnOutputCap: outputCap === "no-answer",
    finalText: result.finalText,
  });
  // A turn that otherwise finished, but whose required tool's last call
  // errored (`mustSucceed`): the agent may have said so in its answer, but its
  // work didn't land, so the step fails (#634).
  const stopReason = reclassified === "success" && requiredToolFailure ? "error_required_tool" : reclassified;
  const requiredToolText = requiredToolFailure && stopReason === "error_required_tool"
    ? `Tool \`${requiredToolFailure.tool}\` failed, and wasn't retried successfully: ${requiredToolFailure.message}`
    : undefined;
  // `truncated` == cut off mid-tool-call (see reclassifySuccess) — drives the
  // step-limit message below.
  const truncated = stopReason === "error_truncated";
  const success = stopReason === "success";
  // A capped turn is named as such even when it also requested a tool: the cap,
  // not the step limit, is what the operator can change.
  const truncationMessage = outputCap !== "none"
    ? "The model hit its output-token cap (stop reason \"length\") before " +
      "finishing its last reply. No answer was delivered. Raise the provider's " +
      "`maxTokens`, or lower the phase's thinking level."
    : "Agent stopped mid-task before producing a final answer (hit the agent " +
      "step limit). No answer was delivered.";

  // A bare `error_tool` stop reason is useless on its own. Surface the
  // failing tool's actual error text so the executions row and dashboard
  // show *why* the run died (e.g. "Tool `bash` failed: insufficient_quota").
  const toolErrorText =
    toolError && stopReason === "error_tool"
      ? toolError.tool
        ? `Tool \`${toolError.tool}\` failed: ${toolError.message}`
        : toolError.message
      : undefined;

  const inputTokens = stats?.tokens.input ?? 0;
  const outputTokens = stats?.tokens.output ?? 0;
  const cacheRead = stats?.tokens.cacheRead ?? 0;
  const cacheWrite = stats?.tokens.cacheWrite ?? 0;
  const costUsd = stats?.cost ?? 0;
  const turns = stats?.assistantMessages ?? 0;

  log.info("Result", {
    stopReason,
    turns,
    durationSec: Math.round(durationMs / 1000),
    costUsd: costUsd > 0 ? costUsd : undefined,
    sessionId: result.sessionId,
  });

  shim.finalize({
    finalText: result.finalText,
    turns,
    costUsd,
    inputTokens,
    outputTokens,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    stopReason,
    durationMs,
    apiErrorMessage:
      agentError?.errorMessage ??
      (success ? undefined : (requiredToolText ?? toolErrorText ?? (truncated ? truncationMessage : undefined))),
  });
  void shim.flush();

  const accountError = detectAccountError({
    success,
    fatalErrorMessage: result.fatalError?.message,
    agentErrorMessage: agentError?.errorMessage,
    finalText: result.finalText,
    toolErrorText,
  });

  const errorText =
    result.fatalError?.message ||
    agentError?.errorMessage ||
    requiredToolText ||
    toolErrorText ||
    (truncated ? truncationMessage : result.finalText) ||
    // `unknown` means the agent exited cleanly but emitted no final text and no
    // agent_end event — the bare word is opaque in the dashboard, so spell it out.
    (stopReason === "unknown"
      ? "agent produced no final answer (empty completion — no usable output)"
      : stopReason);
  if (!success || accountError) {
    if (accountError) log.error("Account error", { errorText });
    else log.error("Run failed", { stopReason, errorText });
  }

  return {
    success: success && !accountError,
    output: result.finalText,
    turns,
    error: success && !accountError ? undefined : errorText,
    durationMs,
    sessionId: result.sessionId,
    costUsd: costUsd > 0 ? costUsd : undefined,
    inputTokens: inputTokens || undefined,
    outputTokens: outputTokens || undefined,
    cacheReadInputTokens: cacheRead || undefined,
    cacheCreationInputTokens: cacheWrite || undefined,
    stopReason,
    extensions,
    skills,
  };
}

export function mapStopReason(result: RunResult): string {
  if (result.fatalError) return "error_fatal";
  if (result.lastToolErrored && result.finalText.length === 0) return "error_tool";
  if (!result.ok) return `error_exit_${result.exitCode}`;
  if (result.agentEnded || result.finalText.length > 0) return "success";
  return "unknown";
}

/**
 * Reclassify a would-be "success" that produced no usable answer. `mapStopReason`
 * maps a terminal `agent_end` to "success" on its own — but an `agent_end`
 * (including agentic-pi's *synthesized* backstop, emitted when Pi resolves on an
 * empty completion) can arrive with no final text at all. Two degenerate shapes
 * hide behind that "success"; catch both so a run with no answer fails instead
 * of passing green with empty output:
 *
 *   - **Cut off mid-tool-call** (`endedOnToolCall`) — Pi hit its internal step
 *     cap right after requesting a tool; `finalText` is a "let me check X"
 *     preamble, not an answer. → `error_truncated` (hard).
 *   - **Cut off at the output cap** (`endedOnOutputCap`) — the last reply
 *     stopped with "length"; `finalText` is an earlier turn's text, if any.
 *     → `error_truncated`, the same class.
 *   - **Empty completion** — a terminal `agent_end`, NOT mid-tool-call, whose
 *     final answer is empty. The context-rot failure: the agent buries itself in
 *     tool output (e.g. giant lockfile file-lists in a dependabot sweep) and its
 *     final turn comes back empty. → `unknown` (soft: a plain phase still fails,
 *     but a loop can retry). This is the generic backstop behind per-workflow
 *     postconditions like `on_output.requires_marker`.
 *
 * Anything with a real answer, a real agent error, or an already-non-success
 * reason passes through untouched.
 */
export function reclassifySuccess(
  stopReason: string,
  opts: { hasAgentError: boolean; endedOnToolCall: boolean; endedOnOutputCap?: boolean; finalText: string },
): string {
  if (stopReason !== "success" || opts.hasAgentError) return stopReason;
  if (opts.endedOnToolCall || opts.endedOnOutputCap) return "error_truncated";
  if (opts.finalText.trim().length === 0) return "unknown";
  return stopReason;
}

/**
 * Scan agent_end's messages for a failed assistant turn. pi-agent-core's
 * `handleRunFailure` catches provider errors, synthesizes an assistant
 * message with stopReason "error"/"aborted" + errorMessage, and emits a
 * normal agent_end — so the only signal that the run actually failed
 * lives on the last assistant message.
 */
export function extractAgentError(
  result: RunResult,
): { stopReason: string; errorMessage: string } | undefined {
  if (!Array.isArray(result.messages)) return undefined;
  for (let i = result.messages.length - 1; i >= 0; i--) {
    const m = result.messages[i] as
      | { role?: string; stopReason?: string; errorMessage?: string }
      | undefined;
    if (m?.role !== "assistant") continue;
    if (m.stopReason === "error" || m.stopReason === "aborted") {
      return {
        stopReason: m.stopReason === "aborted" ? "error_aborted" : "error_agent",
        errorMessage: m.errorMessage || m.stopReason,
      };
    }
    return undefined;
  }
  return undefined;
}

export function coerceThinking(raw: string | undefined): ThinkingLevel | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (!THINKING_LEVELS.has(v)) {
    log.warn("Ignoring unknown thinking level", { value: raw, allowed: [...THINKING_LEVELS] });
    return undefined;
  }
  return v as ThinkingLevel;
}

export function resolveSessionsDir(config: ExecutorConfig): string {
  if (config.sessionsDir) return resolve(config.sessionsDir);
  const stateDir = config.stateDir || resolve("data");
  return process.env.LASTLIGHT_SESSIONS_DIR
    ? resolve(process.env.LASTLIGHT_SESSIONS_DIR)
    : resolve(stateDir, "agent-sessions");
}

export function emptyResult(stopReason: string, durationMs: number) {
  return {
    finalText: "",
    turns: 0,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    stopReason,
    durationMs,
  };
}

/**
 * The GitHub credential keys agentic-pi's github extension recognises. The
 * executor hands these to an in-process agent **as an argument**, never through
 * the shared `process.env`.
 *
 * `process.env` is one global for the whole harness, but up to
 * `concurrency.maxWorkflows` in-process runs (gondolin/none) are live in it at
 * once — so writing a run's repo-scoped, profile-downscoped token there let
 * another run read it (issue #215: `github_*` writes 403'd with "Resource not
 * accessible by integration"), and interleaved restores left the harness with a
 * dead token and a falsy `GITHUB_APP_ID` permanently. `GIT_TOKEN` is the
 * git-only alias of the same secret (it rides `GIT_CONFIG_*`, see
 * `agentGitIdentityEnv`), so it is listed here but not forwarded as a github
 * credential.
 */
const GITHUB_CREDENTIAL_ENV_KEYS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_INSTALLATION_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_TOKEN",
  // Not a credential: the PRs this run's merge tools may act on. Carried with
  // the credentials so an in-process run binds its merges to its own PRs.
  MERGE_TARGETS_ENV,
] as const;

/**
 * The run's GitHub credentials, pulled out of the sandbox env to hand agentic-pi
 * as `githubAuthEnv`. Always authoritative — an empty object means "this run has
 * no GitHub credential", NOT "fall back to `process.env`" (which is how a host
 * PAT or the App PEM would otherwise reach an agent whose profile was
 * downscoped). Empty-string values are dropped, matching agentic-pi's own
 * truthiness check.
 */
export function githubAuthEnvFrom(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of GITHUB_CREDENTIAL_ENV_KEYS) {
    if (env[k]) out[k] = env[k];
  }
  return out;
}
