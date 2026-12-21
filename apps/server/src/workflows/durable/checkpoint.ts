/**
 * Workspace checkpoints (#435, decision 17).
 *
 * The workspace is a cache: a parked run must survive losing it (reaped, a
 * redeploy, another replica). A checkpoint is what rebuilds it.
 *
 * **Format.** A snapshot commit of the WHOLE working tree (tracked edits,
 * staged or not, plus untracked non-ignored files), whose parent is the
 * branch tip, built with a temporary index (`GIT_INDEX_FILE`, `add -A`,
 * `write-tree`, `commit-tree`) so HEAD, the real index and the branch are
 * never touched. It is kept on `refs/lastlight/checkpoint` and shipped as a
 * `git bundle` of that ref against the run's base commit, so the local
 * commits since the base travel with it. The checkout's `.lastlight/`
 * directory (build artifacts, usually git-ignored) is stored beside it.
 *
 * **Restore** into a fresh checkout that has the base commit: fetch the
 * bundle, move the branch to the snapshot's parent, check the snapshot's tree
 * out into the working tree, then reset the index to the branch tip. The
 * edits come back uncommitted, as they were; deleted files stay deleted.
 *
 * **Manifest.** A small JSON file records the run, the base commit and the
 * checkpoint a checkout reflects. It is harness state, kept in the
 * workspace's harness-only dir (`sandbox/workspace-state.ts`), which no
 * sandbox mounts, so the agent can neither forge it nor turn it into a link.
 * A pre-upgrade copy at `.git/lastlight-manifest.json` is read once through
 * agent-fs and deleted.
 *
 * Everything else here touches the agent's checkout only through
 * `sandbox/agent-fs.ts` (reads and the restored `.lastlight/` writes) and
 * `sandbox/host-git.ts` (git, after the `.git/` is sanitized).
 *
 * Wiring (when a checkpoint is taken, the rebuild before a step): `workspace.ts`.
 */

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostGitAsync, sanitizeAgentGitDir } from "../../sandbox/host-git.js";
import {
  AgentFsError,
  ensureAgentDir,
  isSafeRelPath,
  readAgentFile,
  walkAgentFiles,
  writeAgentFile,
} from "../../sandbox/agent-fs.js";
import { readManifestText, writeManifestText } from "../../sandbox/workspace-state.js";
import type { BlobStore } from "../../storage/blob-store.js";
import { RunBlobs } from "../../storage/namespaces.js";

export const CHECKPOINT_REF = "refs/lastlight/checkpoint";
const ARTIFACT_DIR = ".lastlight";
/** `.lastlight/` is build hand-off docs and screenshots, never a dependency tree. */
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_ARTIFACT_FILES = 50_000;
/**
 * The checkpoint bundle is the agent's whole working tree, read into harness
 * memory and stored as one blob: a tree that bundles to more than this is
 * refused (the park then goes ahead without a checkpoint, as on any failure).
 */
export const MAX_CHECKPOINT_BUNDLE_BYTES = 256 * 1024 * 1024;

export interface WorkspaceManifest {
  runId: string;
  baseCommit: string;
  /** The checkpoint this workspace reflects; null before the first one. */
  checkpoint: string | null;
}

export interface CheckpointMeta {
  id: string;
  baseCommit: string;
  /** The branch tip the snapshot sits on (its parent). */
  head: string;
  /** The snapshot commit. */
  snapshot: string;
  /** The checked-out branch, or null when HEAD was detached. */
  branch: string | null;
}

export interface Checkpoint {
  meta: CheckpointMeta;
  bundle: Buffer;
  /** `.lastlight/` files by path relative to it. */
  artifacts: Record<string, Buffer>;
}

export class CheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckpointError";
  }
}

/** A fixed identity: the snapshot is plumbing, and the host may have no git identity at all. */
const IDENTITY = {
  GIT_AUTHOR_NAME: "lastlight-checkpoint",
  GIT_AUTHOR_EMAIL: "checkpoint@lastlight.invalid",
  GIT_COMMITTER_NAME: "lastlight-checkpoint",
  GIT_COMMITTER_EMAIL: "checkpoint@lastlight.invalid",
};

async function git(dir: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  try {
    const stdout = await hostGitAsync(dir, args, { extraEnv: { ...IDENTITY, ...env } });
    return stdout.trim();
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new CheckpointError(`git ${args[0]} failed in ${dir}: ${(e.stderr || e.message).trim()}`);
  }
}

const tryGit = (dir: string, args: string[]) => git(dir, args).then((s) => s, () => null);

/**
 * The agent has had this checkout, and `add -A` / `checkout` / `read-tree -u`
 * run whatever filter driver its `.git/config` names. Rewrite that config from
 * the harness template first (`sandbox/host-git.ts`), which also deletes the
 * agent's index and operation state, so the restore's `checkout --force`
 * builds its index from the target tree alone; a git directory that cannot be
 * made safe is refused rather than used.
 */
function sanitize(dir: string, allowFileOrigin = false, extra: { keepWorkState?: boolean } = {}): string {
  const res = sanitizeAgentGitDir(dir, { origin: "if-present", allowFileOrigin, ...extra });
  if (!res.ok) throw new CheckpointError(`refusing to use the git directory in ${dir}: ${res.reason}`);
  return res.config;
}

/** Cap on the checkout's `.git/info/exclude` copied into the snapshot's git dir. */
const MAX_EXCLUDE_BYTES = 1024 * 1024;

/**
 * A git directory the harness owns, for the snapshot's working-tree reads
 * (`read-tree`, `add -A`, `write-tree`, `commit-tree`): the config the
 * sanitizer just wrote (never re-read from the checkout, which a sandbox
 * process could rewrite after the sanitize), HEAD detached at `head`, the
 * checkout's `info/exclude` patterns, and no `info/attributes`. Objects go to
 * the checkout's own object directory (`GIT_OBJECT_DIRECTORY`). So whatever
 * the checkout's `.git/config` says by the time `add -A` runs, no filter,
 * textconv or diff driver it defines is known to that git: an attribute naming
 * one names nothing.
 */
function shadowGitDir(tmp: string, dir: string, config: string, head: string): Record<string, string> {
  const ownDir = join(tmp, "git");
  for (const sub of ["refs", "objects", "info"]) mkdirSync(join(ownDir, sub), { recursive: true });
  writeFileSync(join(ownDir, "config"), config);
  writeFileSync(join(ownDir, "HEAD"), `${head}\n`);
  let exclude: Buffer | undefined;
  try {
    exclude = readAgentFile(dir, ".git/info/exclude", { maxBytes: MAX_EXCLUDE_BYTES, oversize: "head" });
  } catch (err: unknown) {
    if (!(err instanceof AgentFsError)) throw err; // a link or special file there: no patterns
  }
  if (exclude) writeFileSync(join(ownDir, "info", "exclude"), exclude);
  return { GIT_DIR: ownDir, GIT_WORK_TREE: dir, GIT_OBJECT_DIRECTORY: join(dir, ".git", "objects") };
}

// ── Manifest ─────────────────────────────────────────────────────────────────

/**
 * Which checkout a manifest was written for: the `.git` directory's inode and
 * birth time. The manifest no longer lives inside the checkout, so a checkout
 * deleted and re-cloned at the same path (by anything but the pre-clone and
 * the reaper, which clear the manifests themselves) must not inherit it.
 */
function checkoutIdentity(dir: string): string | null {
  try {
    const st = lstatSync(join(dir, ".git"));
    return `${st.ino}:${st.birthtimeMs}`;
  } catch {
    return null;
  }
}

/** The manifest of the checkout at `dir`, kept in its workspace's harness-only `stateDir`. */
export function readManifest(dir: string, stateDir: string): WorkspaceManifest | null {
  const text = readManifestText(stateDir, dir);
  if (text === undefined) return null;
  try {
    const { checkout, ...m } = JSON.parse(text) as WorkspaceManifest & { checkout?: string };
    if (typeof m.runId !== "string" || typeof m.baseCommit !== "string") return null;
    // A pre-upgrade manifest carries no identity: it lived inside this very `.git`.
    if (checkout !== undefined && checkout !== checkoutIdentity(dir)) return null;
    return m;
  } catch {
    return null;
  }
}

export function writeManifest(dir: string, stateDir: string, m: WorkspaceManifest): void {
  writeManifestText(stateDir, dir, JSON.stringify({ ...m, checkout: checkoutIdentity(dir) ?? undefined }));
}

/**
 * Is this workspace usable as is for a run whose latest checkpoint is
 * `latest`? Anything else (no checkout, no manifest, another run's, an older
 * checkpoint) means rebuild.
 */
export function workspaceIsCurrent(dir: string, stateDir: string, runId: string, latest: string | null): boolean {
  const m = readManifest(dir, stateDir);
  return !!m && m.runId === runId && m.checkpoint === latest;
}

// ── Take ─────────────────────────────────────────────────────────────────────

/**
 * The `.lastlight/` docs of the checkout at `dir`, by `/`-joined relative path.
 * The checkout is the agent's, so the walk is agent-fs's: `.lastlight` itself
 * must be a real directory (a symlinked one holds nothing of ours and is
 * skipped, never followed out of the workspace), no symlinked subdirectory is
 * descended, and only regular, singly-linked files are read, each through a
 * no-follow open.
 */
function readArtifacts(dir: string): Record<string, Buffer> {
  const root = join(dir, ARTIFACT_DIR);
  const out: Record<string, Buffer> = {};
  let rootSt;
  try {
    rootSt = lstatSync(root);
  } catch {
    return out;
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return out;
  let files;
  try {
    files = walkAgentFiles(root, { maxFiles: MAX_ARTIFACT_FILES });
  } catch (err: unknown) {
    if (err instanceof AgentFsError) throw new CheckpointError(`${ARTIFACT_DIR}/ could not be read: ${err.message}`);
    throw err;
  }
  let total = 0;
  for (const [rel, st] of files) {
    if (total + st.size > MAX_ARTIFACT_BYTES) throw new CheckpointError(`${ARTIFACT_DIR}/ is over ${MAX_ARTIFACT_BYTES} bytes`);
    let data: Buffer | undefined;
    try {
      data = readAgentFile(dir, `${ARTIFACT_DIR}/${rel}`, { maxBytes: MAX_ARTIFACT_BYTES - total });
    } catch (err: unknown) {
      if (!(err instanceof AgentFsError)) throw err;
      if (err.code === "too_large") throw new CheckpointError(`${ARTIFACT_DIR}/ is over ${MAX_ARTIFACT_BYTES} bytes`);
      continue; // swapped for a link or special file since the walk: skipped (agent-fs logged it)
    }
    if (!data) continue;
    total += data.length;
    out[rel] = data;
  }
  return out;
}

/**
 * Snapshot the checkout at `dir` against `baseCommit`. Leaves HEAD, the index,
 * the branch and the working tree exactly as they were: the snapshot is built
 * in its own index file, so host git never reads the agent's index here and
 * the sanitizer keeps it (`keepWorkState`).
 */
export async function takeCheckpoint(
  dir: string,
  req: { id: string; baseCommit: string; /** Test seam; default {@link MAX_CHECKPOINT_BUNDLE_BYTES}. */ maxBundleBytes?: number },
): Promise<Checkpoint> {
  const maxBundleBytes = req.maxBundleBytes ?? MAX_CHECKPOINT_BUNDLE_BYTES;
  const config = sanitize(dir, false, { keepWorkState: true });
  const head = await git(dir, ["rev-parse", "HEAD"]);
  const branch = await tryGit(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const tmp = mkdtempSync(join(tmpdir(), "ll-checkpoint-"));
  try {
    const index = join(tmp, "index");
    // The working-tree reads run against a harness-owned git dir (see shadowGitDir).
    const env = { ...shadowGitDir(tmp, dir, config, head), GIT_INDEX_FILE: index };
    await git(dir, ["read-tree", head], env); // a warm start: `add -A` then only hashes what changed
    await git(dir, ["add", "-A"], env);
    const tree = await git(dir, ["write-tree"], env);
    const snapshot = await git(dir, ["commit-tree", tree, "-p", head, "-m", `lastlight checkpoint ${req.id}`], env);
    await git(dir, ["update-ref", CHECKPOINT_REF, snapshot]);
    const file = join(tmp, "checkpoint.bundle");
    // The snapshot is always a new commit on top of head, so the bundle is never empty.
    await git(dir, ["bundle", "create", file, CHECKPOINT_REF, `^${req.baseCommit}`]);
    // Our own temp file, but its size is the agent's to choose.
    const size = statSync(file).size;
    if (size > maxBundleBytes) {
      throw new CheckpointError(`the checkpoint bundle is ${size} bytes, over the ${maxBundleBytes}-byte cap`);
    }
    return {
      meta: { id: req.id, baseCommit: req.baseCommit, head, snapshot, branch: branch || null },
      bundle: readFileSync(file),
      artifacts: readArtifacts(dir),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── Restore ──────────────────────────────────────────────────────────────────

/**
 * Apply `cp` to a fresh checkout at `dir` that has (or can fetch) the base
 * commit, then write the manifest. Overwrites the working tree.
 */
export async function restoreCheckpoint(
  dir: string,
  /** The workspace's harness-only state dir, where the manifest goes. */
  stateDir: string,
  runId: string,
  cp: Checkpoint,
  /** Test seam: keep a local `file:///` origin (see `SanitizeOptions.allowFileOrigin`). */
  opts: { allowFileOrigin?: boolean } = {},
): Promise<void> {
  const { meta } = cp;
  sanitize(dir, opts.allowFileOrigin);
  if ((await tryGit(dir, ["cat-file", "-e", `${meta.baseCommit}^{commit}`])) === null) {
    // A shallow clone of a branch that has since moved may not reach the base.
    await git(dir, ["fetch", "--quiet", "--depth=1", "origin", meta.baseCommit]).catch((err: unknown) => {
      throw new CheckpointError(`base commit ${meta.baseCommit} is not in ${dir} and could not be fetched: ${(err as Error).message}`);
    });
  }
  const tmp = mkdtempSync(join(tmpdir(), "ll-restore-"));
  try {
    const file = join(tmp, "checkpoint.bundle");
    writeFileSync(file, cp.bundle);
    await git(dir, ["fetch", "--quiet", file, `+${CHECKPOINT_REF}:${CHECKPOINT_REF}`]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const got = await git(dir, ["rev-parse", CHECKPOINT_REF]);
  if (got !== meta.snapshot) throw new CheckpointError(`bundle holds ${got}, expected snapshot ${meta.snapshot}`);

  if (meta.branch) await git(dir, ["checkout", "--quiet", "--force", "-B", meta.branch, meta.head]);
  else await git(dir, ["checkout", "--quiet", "--force", "--detach", meta.head]);
  // A preserved checkout (not a fresh clone) may hold untracked files the
  // snapshot never saw; dependencies stay, as the per-PR reuse path keeps them.
  await git(dir, ["clean", "-fdq", "-e", "node_modules"]);
  // Working tree and index to the snapshot (removing what it deleted), then
  // the index back to the tip: the edits are uncommitted again.
  await git(dir, ["read-tree", "-u", "--reset", meta.snapshot]);
  await git(dir, ["reset", "--quiet"]);

  // `.lastlight/` may be git-ignored, so `clean` (no -x) left whatever the
  // agent put there, links included. Each artifact goes through agent-fs: a
  // symlink or file at any parent is unlinked and replaced by a real
  // directory, a link at the leaf is replaced by rename, never written through.
  for (const [rel, body] of Object.entries(cp.artifacts)) {
    if (!isSafeRelPath(rel)) throw new CheckpointError(`artifact path escapes ${ARTIFACT_DIR}/: ${rel}`);
    const segs = rel.split("/");
    try {
      ensureAgentDir(dir, [ARTIFACT_DIR, ...segs.slice(0, -1)].join("/"), { replace: true });
      writeAgentFile(dir, `${ARTIFACT_DIR}/${rel}`, body);
    } catch (err: unknown) {
      if (err instanceof AgentFsError) throw new CheckpointError(`could not restore ${ARTIFACT_DIR}/${rel}: ${err.message}`);
      throw err;
    }
  }
  writeManifest(dir, stateDir, { runId, baseCommit: meta.baseCommit, checkpoint: meta.id });
}

// ── Storage ──────────────────────────────────────────────────────────────────

const cpDir = (id: string) => `checkpoints/${encodeURIComponent(id)}`;

/** Store under `runs/<runId>/checkpoints/<id>/`: the bundle, its meta, and `.lastlight/`. */
export async function saveCheckpoint(store: BlobStore, runId: string, cp: Checkpoint): Promise<void> {
  const blobs = new RunBlobs(store, runId);
  const d = cpDir(cp.meta.id);
  await blobs.put(`${d}/bundle`, cp.bundle);
  const artifacts = Object.fromEntries(Object.entries(cp.artifacts).map(([k, v]) => [k, v.toString("base64")]));
  await blobs.put(`${d}/artifacts.json`, Buffer.from(JSON.stringify(artifacts)));
  // Meta last, with the bundle's hash: a checkpoint whose meta exists is complete.
  const sha256 = createHash("sha256").update(cp.bundle).digest("hex");
  await blobs.put(`${d}/meta.json`, Buffer.from(JSON.stringify({ ...cp.meta, bundleSha256: sha256 })));
}

/** Load a checkpoint. A miss or a corrupt bundle throws (a run cannot resume without it). */
export async function loadCheckpoint(store: BlobStore, runId: string, id: string): Promise<Checkpoint> {
  const blobs = new RunBlobs(store, runId);
  const d = cpDir(id);
  const { bundleSha256, ...meta } = JSON.parse((await blobs.read(`${d}/meta.json`)).toString("utf-8")) as CheckpointMeta & {
    bundleSha256: string;
  };
  const bundle = await blobs.read(`${d}/bundle`);
  if (createHash("sha256").update(bundle).digest("hex") !== bundleSha256) {
    throw new CheckpointError(`run ${runId}: checkpoint ${id}'s bundle does not match its hash`);
  }
  const raw = JSON.parse((await blobs.read(`${d}/artifacts.json`)).toString("utf-8")) as Record<string, string>;
  const artifacts = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Buffer.from(v, "base64")]));
  return { meta, bundle, artifacts };
}
