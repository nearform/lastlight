/**
 * Publish a `claude-code` phase's handoff notes from the host (repo mode).
 *
 * An agentic-pi phase commits its `.lastlight/` notes itself with
 * `github_publish`. A Claude Code session has no GitHub tools and no GitHub
 * credential, so Last Light does it after the phase, as one signed commit
 * through GitHub's API, scoped to `.lastlight/` like the agent's own publish.
 *
 * The tree was written by the sandbox, so the host treats it as untrusted: it
 * runs no `git` in it, follows no link, and reads only regular, singly-linked
 * files, within a size and count cap.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { isBotOwnedBranch } from "agentic-pi/dist/bot-branches.js";
import { isSafeRelPath } from "../../sandbox/agent-fs.js";

const NOTES_DIR = ".lastlight";

export type NotesRefusal = "symlink" | "hardlink" | "not_regular" | "too_large" | "too_many" | "bad_name";

/** A note held a secret: nothing was published. */
export class NotesSecretError extends Error {
  constructor(readonly path: string) {
    super(`refusing to publish notes: ${path} holds a secret`);
    this.name = "NotesSecretError";
  }
}

/** A note could not be read safely (a link, a FIFO, too large…): nothing was published. */
export class NotesRefusedError extends Error {
  constructor(readonly refused: string[]) {
    super(`refusing to publish notes: ${refused.join(", ")}`);
    this.name = "NotesRefusedError";
  }
}

/** A run's notes dir: `.lastlight` or a plain path below it, never out of it. */
export function isNotesDir(dir: string): boolean {
  const parts = dir.split("/");
  return parts[0] === NOTES_DIR && parts.every((p) => p !== "" && p !== "." && p !== "..");
}

/**
 * A repo path a notes commit may write: a plain relative path ({@link isSafeRelPath}:
 * no `..`, `.`, empty segment, leading `/` or backslash) strictly below `dir`.
 * Checked on every walked name and again on every path handed to
 * `createCommitOnBranch`.
 */
export function isNotesPath(path: string, dir: string = NOTES_DIR): boolean {
  return isNotesDir(dir) && isSafeRelPath(path) && path.startsWith(`${dir}/`);
}

export interface NotesGitHub {
  getBranchTip(owner: string, repo: string, branch: string): Promise<string | null>;
  /** The repo's default branch name: never a notes target, and where a missing branch starts. */
  getDefaultBranch(owner: string, repo: string): Promise<string>;
  createBranchAt(owner: string, repo: string, branch: string, sha: string): Promise<unknown>;
  publishSignedCommit(opts: {
    owner: string;
    repo: string;
    branch: string;
    expectedHeadOid: string;
    headline: string;
    additions: { path: string; contents: string }[];
    deletions: { path: string }[];
  }): Promise<{ oid: string }>;
}

/** Where an open fd really points: `/proc/self/fd` on Linux (race-free), else realpath. */
function openedPath(fd: number, abs: string): string | null {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    try {
      return realpathSync(abs);
    } catch {
      return null;
    }
  }
}

/**
 * Read one note, or null. The walk's lstat can be stale by the time of the
 * open (a parent directory swapped for a link), so the decision is made on the
 * opened fd: it must be a regular, singly-linked file within the size cap, and
 * really inside `rootReal`.
 */
export function openNoteUnder(abs: string, rootReal: string, maxBytes: number): Buffer | null {
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO renamed over the note after the walk's lstat is
    // opened without waiting for a writer, then refused on its fstat.
    fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1 || st.size > maxBytes) return null;
    const real = openedPath(fd, abs);
    if (!real || !real.startsWith(rootReal + sep)) return null;
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * The canonical path of `<workspace>/<dir>`, or null unless it is exactly that
 * path with no link anywhere in `dir`. Resolved after the per-component lstat
 * walk, so a component swapped for a link in between is still caught; each
 * note's opened fd is then checked against this root.
 */
export function notesRootUnder(workspace: string, dirRel: string): string | null {
  try {
    const expected = join(realpathSync(workspace), ...dirRel.split("/"));
    return realpathSync(join(workspace, ...dirRel.split("/"))) === expected ? expected : null;
  } catch {
    return null;
  }
}

/**
 * The notes under `<workspace>/<dir>/` (default `.lastlight`), as repo-relative
 * paths, sorted. Every component of `dir` must be a real directory, not a link.
 */
export async function readNotesDir(
  workspace: string,
  opts: { maxFiles?: number; maxBytes?: number; dir?: string } = {},
): Promise<{ files: { path: string; contents: Buffer }[]; refused: { path: string; reason: NotesRefusal }[] }> {
  const maxFiles = opts.maxFiles ?? 50;
  const maxBytes = opts.maxBytes ?? 1_048_576;
  const dirRel = opts.dir ?? NOTES_DIR;
  if (!isNotesDir(dirRel)) throw new Error(`refusing to read notes: ${dirRel} is not a notes dir under ${NOTES_DIR}/`);
  const root = join(workspace, ...dirRel.split("/"));
  const files: { path: string; contents: Buffer }[] = [];
  const refused: { path: string; reason: NotesRefusal }[] = [];

  const parts = dirRel.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join("/");
    let st;
    try {
      st = lstatSync(join(workspace, ...parts.slice(0, i)));
    } catch {
      return { files, refused };
    }
    if (!st.isDirectory()) {
      refused.push({ path: prefix, reason: st.isSymbolicLink() ? "symlink" : "not_regular" });
      return { files, refused };
    }
  }

  const rootReal = notesRootUnder(workspace, dirRel);
  if (!rootReal) {
    refused.push({ path: dirRel, reason: "symlink" });
    return { files, refused };
  }
  // The repo path is built from the walked names, never by rewriting the host
  // path: a name is one path segment, and one holding a backslash (which a
  // rewrite would turn into `/`, so `..\..\x` escapes the notes dir) is refused.
  const stack: { abs: string; rel: string }[] = [{ abs: root, rel: dirRel }];
  while (stack.length > 0) {
    const { abs: dir, rel: dirPath } = stack.pop()!;
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = `${dirPath}/${name}`;
      if (!isNotesPath(rel, dirRel)) {
        refused.push({ path: rel, reason: "bad_name" });
        continue;
      }
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) refused.push({ path: rel, reason: "symlink" });
      else if (st.isDirectory()) stack.push({ abs, rel });
      else if (!st.isFile()) refused.push({ path: rel, reason: "not_regular" });
      else if (st.nlink > 1) refused.push({ path: rel, reason: "hardlink" });
      else if (st.size > maxBytes) refused.push({ path: rel, reason: "too_large" });
      else {
        if (files.length >= maxFiles) return { files: [], refused: [{ path: dirRel, reason: "too_many" }] };
        const contents = openNoteUnder(abs, rootReal, maxBytes);
        if (contents) files.push({ path: rel, contents });
        else refused.push({ path: rel, reason: "not_regular" });
      }
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, refused };
}

export async function publishClaudeNotes(opts: {
  gh: NotesGitHub;
  owner: string;
  repo: string;
  branch: string;
  /** The checkout root on the host; the notes are its `.lastlight/` tree. */
  workspace: string;
  message: string;
  /** The run's own notes dir (`.lastlight/<issue>`); the whole `.lastlight` when unset. */
  notesDir?: string;
  /** Checked on the exact bytes about to be sent; a hit publishes nothing. */
  holdsSecret?: (contents: Buffer) => boolean;
}): Promise<{ published: boolean; oid?: string; refused: string[] }> {
  if (isBotOwnedBranch(opts.branch)) {
    throw new Error(`refusing to publish notes to ${opts.branch}: a dependency bot owns that branch`);
  }
  if (opts.notesDir !== undefined && !isNotesDir(opts.notesDir)) {
    throw new Error(`refusing to publish notes: ${opts.notesDir} is not a notes dir under ${NOTES_DIR}/`);
  }
  const { files, refused } = await readNotesDir(opts.workspace, { dir: opts.notesDir });
  const refusedPaths = refused.map((r) => `${r.path} (${r.reason})`);
  // A note the agent wrote but the host would not read is a lost handoff.
  // Fail the phase rather than publish a partial set.
  if (refusedPaths.length > 0) throw new NotesRefusedError(refusedPaths);
  if (files.length === 0) return { published: false, refused: [] };
  const secret = opts.holdsSecret && files.find((f) => opts.holdsSecret!(f.contents));
  if (secret) throw new NotesSecretError(secret.path);

  // The commit is built server-side from these paths, so each one is checked
  // here too, whatever produced it.
  const scope = opts.notesDir ?? NOTES_DIR;
  const outOfScope = files.filter((f) => !isNotesPath(f.path, scope)).map((f) => `${f.path} (bad_name)`);
  if (outOfScope.length > 0) throw new NotesRefusedError(outOfScope);

  const { gh, owner, repo, branch } = opts;
  // Never the default branch, whatever the caller passed: notes belong on the
  // run's own branch, and an overlay workflow with repo-write on a PR whose
  // head is the default branch must not turn into a commit to it.
  // One call for the name; the default tip is only read when the run branch
  // is missing and has to start from it.
  const defaultBranch = await gh.getDefaultBranch(owner, repo);
  if (defaultBranch.toLowerCase() === branch.toLowerCase()) {
    throw new Error(`refusing to publish notes to ${branch}: it is the repo's default branch`);
  }
  let tip = await gh.getBranchTip(owner, repo, branch);
  if (tip === null) {
    tip = await gh.getBranchTip(owner, repo, defaultBranch);
    if (tip === null) throw new Error(`default branch ${defaultBranch} of ${owner}/${repo} has no tip`);
    await gh.createBranchAt(owner, repo, branch, tip);
  }
  const commit = await gh.publishSignedCommit({
    owner,
    repo,
    branch,
    expectedHeadOid: tip,
    headline: opts.message,
    additions: files.map((f) => ({ path: f.path, contents: f.contents.toString("base64") })),
    deletions: [],
  });
  return { published: true, oid: commit.oid, refused: [] };
}
