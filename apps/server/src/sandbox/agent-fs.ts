/**
 * The one way host code touches a path under an agent-writable root.
 *
 * A sandbox workspace (and a PR checkout in it) is a host directory the agent,
 * or the PR's author, can write. Anything there may be a symlink to a host
 * path, a FIFO, a device node, a hard link to a host file or simply huge. A
 * plain `fs.readFileSync`/`writeFileSync`/`appendFileSync`/`cpSync`/`rmSync`
 * on such a path follows the link or blocks on the FIFO in the harness
 * process. Every function here instead:
 *
 * - takes a trusted `root` plus a relative path, and validates the relative
 *   path segment by segment ({@link assertSafeRelPath}: no `..`, `.`, empty
 *   segment, leading `/`, backslash or NUL);
 * - walks every component from `root` to the leaf with `lstat` and refuses a
 *   symlink anywhere (the root itself included);
 * - opens a leaf with `O_NOFOLLOW | O_NONBLOCK` and decides on the opened
 *   fd's `fstat` — a regular file with one link — not on a path `stat`;
 * - checks by `realpath` (or `/proc/self/fd` on Linux) that what it touched
 *   is really inside `root`;
 * - reads at most a byte cap;
 * - writes, creates and removes inside a PINNED parent directory (opened
 *   no-follow, addressed through `/proc/self/fd` on Linux), so a sandbox
 *   process still running cannot swap a checked parent for a link between
 *   the check and the operation (see "Pinned directories" below);
 * - caps the directories and depth of every tree walk, which is synchronous.
 *
 * A refusal throws an {@link AgentFsError} with a `code` and logs a `warn`;
 * whether that fails the phase is the caller's decision. A missing file is not
 * a refusal: reads answer `undefined`, removes answer `false`.
 *
 * `tests/sandbox/agent-fs-guard.test.ts` keeps callers from going back to raw
 * `fs` on workspace paths.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { logger } from "../logging/logger.js";

const log = logger("agent-fs");

export type AgentFsErrorCode =
  | "bad_path" // the relative path is not a plain path under the root
  | "symlink" // a component (or the root) is a symlink
  | "not_directory" // a parent component is not a directory
  | "not_regular" // the leaf is a FIFO, socket, device or directory
  | "hardlink" // the leaf has more than one link
  | "too_large" // the leaf (or a copied tree) is over its byte cap
  | "too_many" // a copied tree is over its file cap
  | "outside_root"; // the path resolves outside the root

/** A path under an agent-writable root the harness refused to touch. */
export class AgentFsError extends Error {
  constructor(
    readonly code: AgentFsErrorCode,
    readonly path: string,
    message?: string,
  ) {
    super(message ?? `refusing ${path}: ${code}`);
    this.name = "AgentFsError";
  }
}

function refuse(code: AgentFsErrorCode, path: string, message?: string): never {
  log.warn("Refused an agent-writable path", { code, path });
  throw new AgentFsError(code, path, message);
}

/** Whether `rel` is a plain relative path: no `..`, `.`, empty segment, leading `/`, `\` or NUL. */
export function isSafeRelPath(rel: string): boolean {
  if (typeof rel !== "string" || rel === "" || isAbsolute(rel) || rel.includes("\\") || rel.includes("\0")) return false;
  return rel.split("/").every((p) => p !== "" && p !== "." && p !== "..");
}

/** The segments of `rel`, or an {@link AgentFsError} `bad_path` when it is not {@link isSafeRelPath}. */
export function assertSafeRelPath(rel: string): string[] {
  if (!isSafeRelPath(rel)) refuse("bad_path", String(rel));
  return rel.split("/");
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function isInside(realRoot: string, real: string): boolean {
  return real === realRoot || real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
}

/** The root, which must exist, must not itself be a symlink, and is returned canonical. */
function realRootOf(root: string): string {
  const st = lstatSync(root);
  if (st.isSymbolicLink()) refuse("symlink", root);
  if (!st.isDirectory()) refuse("not_directory", root);
  return realpathSync(root);
}

/**
 * `realpath(path)` must be `root` or below it. Returns the canonical path.
 * Throws `outside_root` otherwise (and lets ENOENT through).
 */
export function assertInsideRoot(root: string, path: string): string {
  const realRoot = realpathSync(root);
  const real = realpathSync(path);
  if (!isInside(realRoot, real)) refuse("outside_root", path, `refusing ${path}: it resolves to ${real}, outside ${root}`);
  return real;
}

/**
 * Walk the parent components of `segs` under `root` with `lstat`. Returns
 * false when one is missing (nothing to read there); refuses a symlink or a
 * non-directory.
 */
function walkParents(root: string, segs: string[]): boolean {
  let cur = root;
  for (const seg of segs.slice(0, -1)) {
    cur = join(cur, seg);
    const st = lstatOrUndefined(cur);
    if (!st) return false;
    if (st.isSymbolicLink()) refuse("symlink", cur);
    if (!st.isDirectory()) refuse("not_directory", cur);
  }
  return true;
}

/** Where an open fd really points: `/proc/self/fd` on Linux (race-free), else realpath. */
function openedPath(fd: number, abs: string): string {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return realpathSync(abs);
  }
}

/** Open a leaf without following it or blocking on it, and check what was opened. */
function openLeaf(realRoot: string, abs: string, flags: number): { fd: number; st: Stats } {
  let fd: number;
  try {
    fd = openSync(abs, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") refuse("symlink", abs);
    if (code === "ENXIO" || code === "EISDIR") refuse("not_regular", abs);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) refuse("not_regular", abs);
    if (st.nlink > 1) refuse("hardlink", abs);
    if (!isInside(realRoot, openedPath(fd, abs))) refuse("outside_root", abs);
    return { fd, st };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function readFd(fd: number, length: number, position: number): Buffer {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const n = readSync(fd, buf, off, length - off, position + off);
    if (n === 0) break;
    off += n;
  }
  return buf.subarray(0, off);
}

export interface ReadAgentFileOptions {
  /** Most bytes read into the harness. */
  maxBytes: number;
  /**
   * What to do with a file over `maxBytes`: refuse it (`too_large`, the
   * default), or keep only its first (`"head"`) or last (`"tail"`) `maxBytes`.
   */
  oversize?: "refuse" | "head" | "tail";
}

/**
 * Read `<root>/<rel>`, or `undefined` when it (or a parent) does not exist.
 * Refuses a symlink anywhere from `root` to the leaf, a leaf that is not a
 * regular file or has more than one link, a path that resolves outside
 * `root`, and (by default) a file over `maxBytes`. Never reads more than
 * `maxBytes`.
 */
export function readAgentFile(root: string, rel: string, opts: ReadAgentFileOptions): Buffer | undefined {
  const opened = openAgentFile(root, rel);
  if (!opened) return undefined;
  const { fd, st, abs } = opened;
  try {
    const cap = Math.max(0, opts.maxBytes);
    if (st.size <= cap) return readFd(fd, cap, 0).subarray(0, cap);
    const mode = opts.oversize ?? "refuse";
    if (mode === "refuse") refuse("too_large", abs, `refusing ${abs}: ${st.size} bytes is over the ${cap}-byte cap`);
    return readFd(fd, cap, mode === "head" ? 0 : st.size - cap);
  } finally {
    closeSync(fd);
  }
}

/**
 * Open `<root>/<rel>` read-only for a caller that reads it itself (a byte
 * range, a stream), with every check {@link readAgentFile} makes, or
 * `undefined` when it (or a parent) does not exist. The caller closes `fd`.
 */
export function openAgentFile(root: string, rel: string): { fd: number; st: Stats; abs: string } | undefined {
  const segs = assertSafeRelPath(rel);
  const realRoot = realRootOf(root);
  if (!walkParents(root, segs)) return undefined;
  const abs = join(root, ...segs);
  const pre = lstatOrUndefined(abs);
  if (!pre) return undefined;
  // Decided before any open, so a FIFO or device is never opened at all.
  if (pre.isSymbolicLink()) refuse("symlink", abs);
  if (!pre.isFile()) refuse("not_regular", abs);
  return { ...openLeaf(realRoot, abs, constants.O_RDONLY), abs };
}

/** {@link readAgentFile} decoded as UTF-8. */
export function readAgentText(root: string, rel: string, opts: ReadAgentFileOptions): string | undefined {
  return readAgentFile(root, rel, opts)?.toString("utf8");
}

// ── Pinned directories ──────────────────────────────────────────────────────
//
// A sandbox can still be running while the harness stages files into its
// workspace (the docker run container is reused across phases), so a
// directory checked with lstat can be swapped for a symlink before the write
// that follows. Every write, create and remove therefore works on a PINNED
// directory: opened `O_DIRECTORY | O_NOFOLLOW`, its real path checked from
// the fd, and on Linux every child addressed as `/proc/self/fd/<fd>/<name>` —
// the kernel resolves that to the opened directory whatever its path names
// now (an `openat`). Elsewhere (macOS dev) there is no such path: the
// directory's inode is re-checked by path before and after the operation, a
// change is refused, and a file created through a swapped path is unlinked.

/** Whether `/proc/self/fd/<n>/<name>` addresses an opened directory (Linux). */
const PROC_FD = (() => {
  try {
    return lstatSync("/proc/self/fd").isDirectory();
  } catch {
    return false;
  }
})();

let raceHook: ((dir: string) => void) | undefined;

/**
 * Test seam: `fn(dirAbs)` runs after a directory is checked and pinned and
 * before the operation on it, so a test can swap it for a link at exactly
 * the moment a live sandbox could. Never set outside tests.
 */
export function __setAgentFsRaceHookForTest(fn: ((dir: string) => void) | undefined): void {
  raceHook = fn;
}

interface PinnedDir {
  fd: number;
  /** The directory's path as the caller named it. */
  abs: string;
  /** Where its children are addressed: `/proc/self/fd/<fd>` on Linux, else `abs`. */
  at: string;
  ino: number;
  dev: number;
}

/** Open `openPath` as a directory without following a link, and check it is inside `realRoot`. */
function pinDir(realRoot: string, openPath: string, abs: string): PinnedDir {
  let fd: number;
  try {
    fd = openSync(openPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") refuse("symlink", abs);
    if (code === "ENOTDIR") refuse("not_directory", abs);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory()) refuse("not_directory", abs);
    if (!isInside(realRoot, openedPath(fd, abs))) refuse("outside_root", abs);
    return { fd, abs, at: PROC_FD ? `/proc/self/fd/${fd}` : abs, ino: st.ino, dev: st.dev };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** On a platform without `/proc/self/fd`: refuse if the pinned dir's path no longer names it. */
function assertStillPinned(dir: PinnedDir): void {
  if (PROC_FD) return;
  const st = lstatOrUndefined(dir.abs);
  if (!st || st.isSymbolicLink() || !st.isDirectory() || st.ino !== dir.ino || st.dev !== dir.dev) {
    refuse("symlink", dir.abs, `refusing ${dir.abs}: it changed while the harness was using it`);
  }
}

/**
 * Pin the directory `<root>/<segs>`, every component a real directory inside
 * `root`, each opened relative to the last. `create` makes missing ones;
 * `replace` unlinks a link or non-directory at a component and makes a real
 * directory there. Returns `undefined` when a component is missing and
 * `create` is off. The caller closes the result.
 */
function pinAgentDir(root: string, segs: string[], opts: { create: boolean; replace?: boolean }): PinnedDir | undefined {
  const realRoot = realRootOf(root);
  let cur = pinDir(realRoot, root, root);
  try {
    for (const seg of segs) {
      raceHook?.(cur.abs);
      assertStillPinned(cur);
      const child = join(cur.at, seg);
      const abs = join(cur.abs, seg);
      const st = lstatOrUndefined(child);
      if (st && (st.isSymbolicLink() || !st.isDirectory())) {
        if (!opts.replace) refuse(st.isSymbolicLink() ? "symlink" : "not_directory", abs);
        log.warn("Replacing a non-directory at a harness path", { path: abs, kind: st.isSymbolicLink() ? "symlink" : "file" });
        unlinkSync(child);
      }
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        if (!opts.create) {
          if (!st) {
            closeSync(cur.fd);
            return undefined;
          }
        }
        try {
          mkdirSync(child);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
        assertStillPinned(cur);
      }
      const next = pinDir(realRoot, child, abs);
      closeSync(cur.fd);
      cur = next;
    }
    return cur;
  } catch (err) {
    try {
      closeSync(cur.fd);
    } catch {
      /* already closed */
    }
    throw err;
  }
}

/** Most nested directories {@link removeTreeAt} descends before it refuses. */
const MAX_REMOVE_DEPTH = 256;

/**
 * Give the real directory at `path` owner read, write and search permission,
 * so its entries can be listed and unlinked. An agent can leave a directory
 * at 0500 (or 0000), and a recursive rm then fails on everything inside it.
 *
 * Never through a link: the directory is opened `O_NOFOLLOW` and changed by
 * its fd when it is readable. One with no owner read bit cannot be opened, so
 * it is changed by path after an `lstat` says it is a real directory; a link
 * swapped in between would have its target given owner bits only, on
 * something the harness's own uid already owns. Best effort: a directory the
 * harness does not own is left as it is (the removal then reports it).
 */
function grantOwnerAccess(path: string, st: Stats): void {
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o700) === 0o700) return;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const fst = fstatSync(fd);
      if (fst.ino === st.ino && fst.dev === st.dev) fchmodSync(fd, (fst.mode & 0o7777) | 0o700);
    } finally {
      closeSync(fd);
    }
    return;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EACCES") return;
  }
  try {
    const again = lstatSync(path);
    if (again.isDirectory() && !again.isSymbolicLink() && again.ino === st.ino) {
      chmodSync(path, (again.mode & 0o7777) | 0o700);
    }
  } catch {
    /* gone, or not ours: the removal reports it */
  }
}

/** Entries a recursive remove may still visit; past zero it refuses. */
interface EntryBudget {
  left: number;
  /** The tree's top, for the refusal message. */
  top: string;
}

/**
 * Open `name` inside the pinned `dir` as a directory, never through a link,
 * and pin it. `undefined` when it is gone, or is (now) a link or not a
 * directory.
 */
function pinChild(dir: PinnedDir, name: string): PinnedDir | undefined {
  let fd: number;
  try {
    fd = openSync(join(dir.at, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") return undefined;
    throw err;
  }
  try {
    const st = fstatSync(fd);
    const abs = join(dir.abs, name);
    return { fd, abs, at: PROC_FD ? `/proc/self/fd/${fd}` : abs, ino: st.ino, dev: st.dev };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** rmdir `name` in `dir`; one swapped for a link since it was emptied is unlinked instead. */
function rmdirAt(dir: PinnedDir, name: string): void {
  assertStillPinned(dir);
  const child = join(dir.at, name);
  try {
    rmdirSync(child);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code !== "ENOTDIR") throw err;
    unlinkSync(child);
  }
}

/**
 * Remove `name` inside the pinned `dir`: a directory recursively, each level
 * opened `O_NOFOLLOW` and emptied through its own fd (a subdirectory swapped
 * for a link is unlinked, never descended); anything else unlinked. Each
 * directory is given owner rwx first ({@link grantOwnerAccess}). On Linux
 * every child is addressed through `/proc/self/fd`, so a level swapped for a
 * link after it was opened is still the directory that was opened. Without
 * `/proc` each level's inode is re-checked by path before every unlink and a
 * change is refused.
 */
function removeTreeAt(dir: PinnedDir, name: string, depth = 0, budget?: EntryBudget): void {
  assertStillPinned(dir);
  const child = join(dir.at, name);
  const pre = lstatOrUndefined(child);
  if (!pre) return;
  // rm -r unlinks a link (or file) rather than descending it.
  if (!pre.isDirectory()) {
    unlinkSync(child);
    return;
  }
  const abs = join(dir.abs, name);
  if (depth > MAX_REMOVE_DEPTH) refuse("too_many", abs, `refusing to remove ${abs}: deeper than ${MAX_REMOVE_DEPTH}`);
  grantOwnerAccess(child, pre);
  const pinned = pinChild(dir, name);
  if (!pinned) {
    // Swapped for a link or file since the lstat: unlink that, never follow it.
    const now = lstatOrUndefined(child);
    if (now && !now.isDirectory()) unlinkSync(child);
    else if (now) refuse("symlink", abs, `refusing ${abs}: it changed while the harness was removing it`);
    return;
  }
  try {
    raceHook?.(abs);
    // A few passes: a level swapped for a link below leaves the directory it
    // replaced (renamed beside it, emptied) to be removed on the next pass.
    for (let pass = 0; pass < REMOVE_PASSES; pass++) {
      const entries = readdirSync(pinned.at);
      if (entries.length === 0) break;
      for (const entry of entries) {
        if (budget && --budget.left < 0) refuse("too_many", budget.top, `refusing to remove ${budget.top}: too many entries`);
        assertStillPinned(pinned);
        const st = lstatOrUndefined(join(pinned.at, entry));
        if (!st) continue;
        if (st.isDirectory()) removeTreeAt(pinned, entry, depth + 1, budget);
        else unlinkSync(join(pinned.at, entry));
      }
    }
  } finally {
    closeSync(pinned.fd);
  }
  rmdirAt(dir, name);
}

/** Times {@link removeTreeAt} re-lists a directory that is still not empty. */
const REMOVE_PASSES = 3;

/** Most entries {@link removeAgentTree} visits before it refuses the tree. */
export const MAX_REMOVE_TREE_ENTRIES = 1_000_000;

export interface RemoveAgentTreeOptions {
  /** Most entries the removal visits (default {@link MAX_REMOVE_TREE_ENTRIES}); past it the tree is refused (`too_many`). */
  maxEntries?: number;
}

/**
 * Pin the directory at the absolute path `abs`, the parent of a tree the
 * harness removes. Every caller's parent is the harness's own (the sandboxes
 * root, a workspace root no sandbox can replace, its scratch dir), which an
 * operator may reach through a link (a symlinked `sandboxDir`), so it is
 * resolved as named; everything below it is opened no-follow. `undefined`
 * when it does not exist.
 */
function pinAbsDir(abs: string): PinnedDir | undefined {
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ENOTDIR") refuse("not_directory", abs);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    // Canonical, so the no-/proc re-check (an lstat of the path) sees the directory, not a link to it.
    const real = openedPath(fd, abs);
    return { fd, abs: real, at: PROC_FD ? `/proc/self/fd/${fd}` : real, ino: st.ino, dev: st.dev };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/**
 * Remove the tree at `path` (an absolute path the harness chose: a workspace,
 * a checkout, a directory under `.git`), whatever modes an agent or an archive
 * left on its directories. A symlink at `path` is unlinked, never followed.
 *
 * The parent directory is pinned (opened `O_DIRECTORY`, see {@link pinAbsDir})
 * and the tree removed through {@link removeTreeAt}, level by level through no-follow
 * fds, so a sandbox process still running cannot redirect the removal by
 * swapping a directory in the tree for a link. Every real directory is given
 * owner rwx before it is emptied ({@link grantOwnerAccess}). Refuses
 * (`too_many`) past `maxEntries` entries or {@link MAX_REMOVE_DEPTH} levels,
 * and throws when the tree cannot be removed.
 */
export function removeAgentTree(path: string, opts: RemoveAgentTreeOptions = {}): void {
  const parent = pinAbsDir(dirname(path));
  if (!parent) return;
  try {
    removeTreeAt(parent, basename(path), 0, { left: opts.maxEntries ?? MAX_REMOVE_TREE_ENTRIES, top: path });
  } finally {
    closeSync(parent.fd);
  }
}

export interface EnsureAgentDirOptions {
  /**
   * Replace a symlink or non-directory found at a component (unlink it, never
   * follow it, then `mkdir`) rather than refuse it. For paths the harness
   * owns (its staging dirs), where whatever sits there is not the agent's.
   */
  replace?: boolean;
}

/**
 * Make every component of `<root>/<rel>` a real directory, creating missing
 * ones, and return its absolute path. A symlink or non-directory component is
 * refused, or with `replace` unlinked and replaced. Each component is created
 * and opened relative to the one before it (see "Pinned directories"), and
 * the result is checked to resolve inside `root`.
 */
export function ensureAgentDir(root: string, rel: string, opts: EnsureAgentDirOptions = {}): string {
  const segs = assertSafeRelPath(rel);
  const dir = pinAgentDir(root, segs, { create: true, replace: opts.replace })!;
  closeSync(dir.fd);
  // The caller goes on by path: that path must still name what was made.
  try {
    assertInsideRoot(root, dir.abs);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") refuse("outside_root", dir.abs, `refusing ${dir.abs}: it changed while the harness was creating it`);
    throw err;
  }
  return dir.abs;
}

export interface WriteAgentFileOptions {
  /** File mode for the new file (default 0o644). */
  mode?: number;
  /** Create missing parent directories (default true). An existing symlinked parent is still refused. */
  mkdirs?: boolean;
}

/** The pinned parent dir of `<root>/<segs>`; throws ENOENT when it is missing and `mkdirs` is off. */
function parentFor(root: string, segs: string[], mkdirs: boolean): PinnedDir {
  const dir = pinAgentDir(root, segs.slice(0, -1), { create: mkdirs });
  if (!dir) {
    const err = new Error(`ENOENT: no such directory ${join(root, ...segs.slice(0, -1))}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }
  return dir;
}

/** Write `data` to a fresh temp file in the pinned `dir` (never through a link), then rename it to `leaf`. */
function writeReplacing(dir: PinnedDir, leaf: string, data: string | Uint8Array, mode: number): void {
  raceHook?.(dir.abs);
  assertStillPinned(dir);
  const at = (name: string) => join(dir.at, name);
  const st = lstatOrUndefined(at(leaf));
  if (st?.isDirectory()) removeTreeAt(dir, leaf);
  const tmpName = `.lastlight-tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const fd = openSync(at(tmpName), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    const buf = typeof data === "string" ? Buffer.from(data) : data;
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    // Without /proc: the path may have named another directory by the time
    // the temp file was created; the file is unlinked where it landed.
    assertStillPinned(dir);
  } catch (err) {
    closeSync(fd);
    rmSync(at(tmpName), { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    // rename replaces whatever sits at the leaf (a link is replaced, never followed).
    renameSync(at(tmpName), at(leaf));
  } catch (err) {
    rmSync(at(tmpName), { force: true });
    throw err;
  }
}

/**
 * Create or replace `<root>/<rel>` with `data`. Parent components must be
 * real directories (missing ones are created; a symlinked one is refused).
 * Whatever sits at the leaf — a symlink, a FIFO, a hard link — is replaced,
 * never written through: the data goes to a new temp file in the pinned
 * parent that is renamed over it.
 */
export function writeAgentFile(root: string, rel: string, data: string | Uint8Array, opts: WriteAgentFileOptions = {}): void {
  const segs = assertSafeRelPath(rel);
  const dir = parentFor(root, segs, opts.mkdirs ?? true);
  try {
    writeReplacing(dir, segs[segs.length - 1], data, opts.mode ?? 0o644);
  } finally {
    closeSync(dir.fd);
  }
}

/**
 * Append `data` to `<root>/<rel>`, creating it when missing. Parent rules as
 * {@link writeAgentFile}; the leaf is opened `O_APPEND | O_NOFOLLOW` in the
 * pinned parent and must be a regular, singly-linked file (anything else is
 * refused, not replaced).
 */
export function appendAgentFile(root: string, rel: string, data: string | Uint8Array, opts: WriteAgentFileOptions = {}): void {
  const segs = assertSafeRelPath(rel);
  const dir = parentFor(root, segs, opts.mkdirs ?? true);
  try {
    raceHook?.(dir.abs);
    assertStillPinned(dir);
    const leaf = join(dir.at, segs[segs.length - 1]);
    const abs = join(dir.abs, segs[segs.length - 1]);
    const pre = lstatOrUndefined(leaf);
    if (pre?.isSymbolicLink()) refuse("symlink", abs);
    if (pre && !pre.isFile()) refuse("not_regular", abs);
    const { fd } = openLeaf(realpathSync(root), leaf, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
    try {
      assertStillPinned(dir);
      const buf = typeof data === "string" ? Buffer.from(data) : data;
      let off = 0;
      while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(dir.fd);
  }
}

/**
 * Remove `<root>/<rel>` without following a link anywhere: a symlinked parent
 * is refused, a symlink (or file, FIFO…) leaf is unlinked, and a directory is
 * removed recursively through pinned fds, unlinking the links inside it
 * rather than descending them. Returns whether something was removed.
 */
export function removeAgentPath(root: string, rel: string): boolean {
  const segs = assertSafeRelPath(rel);
  const dir = pinAgentDir(root, segs.slice(0, -1), { create: false });
  if (!dir) return false;
  try {
    raceHook?.(dir.abs);
    assertStillPinned(dir);
    const leaf = segs[segs.length - 1];
    const st = lstatOrUndefined(join(dir.at, leaf));
    if (!st) return false;
    if (st.isDirectory() && !st.isSymbolicLink()) removeTreeAt(dir, leaf);
    else unlinkSync(join(dir.at, leaf));
    return true;
  } finally {
    closeSync(dir.fd);
  }
}

/** Refuse `name` unless it is one plain path segment. */
function assertSegment(name: string): void {
  if (!isSafeRelPath(name) || name.includes("/")) refuse("bad_path", String(name));
}

export interface ScrubAgentTreeOptions {
  /** Most entries visited; past it the whole tree is removed instead. */
  maxEntries: number;
  /** Whether a non-directory entry stays (it is unlinked otherwise). */
  keep: (st: Stats) => boolean;
}

/**
 * A directory under an agent-writable root, pinned once ({@link openAgentDir}):
 * every operation addresses its children through the pinned fd, so swapping
 * the directory (or a level below it) for a link after it was opened cannot
 * redirect a write or a removal. Close it when done.
 */
export interface AgentDir {
  /** The directory's path as the caller named it. */
  readonly abs: string;
  /** `lstat` of a child, or `undefined` when there is none. */
  lstat(name: string): Stats | undefined;
  /** The child names. */
  list(): string[];
  /** Create or replace the child file `name` (temp file + rename in this directory; a link there is replaced, never written through). */
  writeFile(name: string, data: string | Uint8Array, mode?: number): void;
  /** Remove the child `name`: a directory recursively through no-follow fds, anything else unlinked. Whether something was there. */
  remove(name: string): boolean;
  /** Pin the child directory `name`, making it (and replacing a link or file there) when needed. */
  subdir(name: string): AgentDir;
  /**
   * Keep the child tree `name` to real directories and the entries `keep`
   * accepts: a link or non-directory at `name` is removed, every other
   * non-directory entry below it that `keep` rejects is unlinked, and a tree
   * over `maxEntries` entries is removed whole. Walked through no-follow fds.
   */
  scrub(name: string, opts: ScrubAgentTreeOptions): void;
  close(): void;
}

function agentDirHandle(dir: PinnedDir, realRoot: string): AgentDir {
  let closed = false;
  const at = (name: string): string => {
    assertSegment(name);
    raceHook?.(dir.abs);
    assertStillPinned(dir);
    return join(dir.at, name);
  };
  return {
    abs: dir.abs,
    lstat: (name) => lstatOrUndefined(at(name)),
    list: () => {
      raceHook?.(dir.abs);
      assertStillPinned(dir);
      return readdirSync(dir.at);
    },
    writeFile: (name, data, mode = 0o644) => {
      assertSegment(name);
      writeReplacing(dir, name, data, mode);
    },
    remove: (name) => {
      const p = at(name);
      if (!lstatOrUndefined(p)) return false;
      removeTreeAt(dir, name);
      return true;
    },
    subdir: (name) => {
      const p = at(name);
      const st = lstatOrUndefined(p);
      if (st && !st.isDirectory()) {
        log.warn("Replacing a non-directory at a harness path", { path: join(dir.abs, name), kind: st.isSymbolicLink() ? "symlink" : "file" });
        unlinkSync(p);
      }
      if (!st || !st.isDirectory()) {
        try {
          mkdirSync(p);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
        assertStillPinned(dir);
      }
      return agentDirHandle(pinDir(realRoot, p, join(dir.abs, name)), realRoot);
    },
    scrub: (name, opts) => {
      const p = at(name);
      const st = lstatOrUndefined(p);
      if (!st) return;
      if (!st.isDirectory()) {
        unlinkSync(p);
        return;
      }
      const budget = { left: opts.maxEntries };
      if (!scrubTreeAt(dir, name, opts.keep, budget, 0)) removeTreeAt(dir, name);
    },
    close: () => {
      if (closed) return;
      closed = true;
      closeSync(dir.fd);
    },
  };
}

/**
 * Scrub the directory `name` in `dir` (see {@link AgentDir.scrub}). False when
 * the entry budget or the depth cap ran out (the caller removes the tree).
 */
function scrubTreeAt(dir: PinnedDir, name: string, keep: (st: Stats) => boolean, budget: { left: number }, depth: number): boolean {
  if (depth > MAX_REMOVE_DEPTH) return false;
  const pinned = pinChild(dir, name);
  if (!pinned) {
    // Swapped for a link or file since the caller's lstat: not ours to follow.
    const now = lstatOrUndefined(join(dir.at, name));
    if (now && !now.isDirectory()) unlinkSync(join(dir.at, name));
    return true;
  }
  try {
    raceHook?.(pinned.abs);
    for (const entry of readdirSync(pinned.at)) {
      if (--budget.left < 0) return false;
      assertStillPinned(pinned);
      const p = join(pinned.at, entry);
      const st = lstatOrUndefined(p);
      if (!st) continue;
      if (st.isDirectory()) {
        if (!scrubTreeAt(pinned, entry, keep, budget, depth + 1)) return false;
      } else if (!keep(st)) unlinkSync(p);
    }
    return true;
  } finally {
    closeSync(pinned.fd);
  }
}

/**
 * Pin the directory `<root>/<rel>` (`rel` `""` for `root` itself), every
 * component a real directory inside `root` (a link at any of them is
 * refused), and return it as an {@link AgentDir}; `undefined` when a component
 * is missing.
 */
export function openAgentDir(root: string, rel: string): AgentDir | undefined {
  const segs = rel === "" ? [] : assertSafeRelPath(rel);
  const realRoot = realRootOf(root);
  const dir = pinAgentDir(root, segs, { create: false });
  return dir ? agentDirHandle(dir, realRoot) : undefined;
}

export interface CopyAgentTreeOptions {
  /** Most regular files copied; more is `too_many`. */
  maxFiles: number;
  /** Most bytes copied in total; more is `too_large`. */
  maxBytes: number;
  /** Most directories walked; more is `too_many` (default {@link DEFAULT_MAX_DIRS}). */
  maxDirs?: number;
  /** Deepest directory level walked below the root; deeper is `too_many` (default {@link DEFAULT_MAX_DEPTH}). */
  maxDepth?: number;
}

/** Default directory cap for {@link copyAgentTree} / {@link walkAgentFiles}: the walk is synchronous. */
export const DEFAULT_MAX_DIRS = 10_000;
/** Default depth cap for {@link copyAgentTree} / {@link walkAgentFiles}. */
export const DEFAULT_MAX_DEPTH = 64;

/** Counts directories and depth for a walk, refusing past either cap. */
function dirBudget(root: string, maxDirs = DEFAULT_MAX_DIRS, maxDepth = DEFAULT_MAX_DEPTH): (depth: number) => void {
  let dirs = 0;
  return (depth: number) => {
    if (depth > maxDepth) refuse("too_many", root, `refusing ${root}: deeper than ${maxDepth} directories`);
    if (++dirs > maxDirs) refuse("too_many", root, `refusing ${root}: more than ${maxDirs} directories`);
  };
}

export interface CopyAgentTreeResult {
  files: number;
  bytes: number;
  /** Paths (relative to `src`) not copied: symlinks, FIFOs, sockets, devices, hard links. */
  skipped: string[];
}

/**
 * Copy the tree at `src` into `dst` (created as needed), either of which may
 * be agent-writable. Copies only regular, singly-linked files and real
 * directories; skips (and reports) everything else, and never follows a link
 * on either side: `src` and `dst` must not be symlinks, a file is read through
 * a no-follow fd, and each destination file is written by
 * {@link writeAgentFile}'s replace-by-rename. Throws `too_many` / `too_large`
 * past the caps (files, bytes, directories, depth), before writing the file
 * or making the directory that crosses one.
 */
export function copyAgentTree(src: string, dst: string, opts: CopyAgentTreeOptions): CopyAgentTreeResult {
  const realSrc = realRootOf(src);
  const dstSt = lstatOrUndefined(dst);
  if (dstSt?.isSymbolicLink()) refuse("symlink", dst);
  if (dstSt && !dstSt.isDirectory()) refuse("not_directory", dst);
  if (!dstSt) mkdirSync(dst, { recursive: true });
  realRootOf(dst);
  const out: CopyAgentTreeResult = { files: 0, bytes: 0, skipped: [] };
  const enterDir = dirBudget(src, opts.maxDirs, opts.maxDepth);
  const walk = (relDir: string): void => {
    const absDir = relDir ? join(src, ...relDir.split("/")) : src;
    for (const name of readdirSync(absDir).sort()) {
      const rel = relDir ? `${relDir}/${name}` : name;
      if (!isSafeRelPath(rel)) {
        out.skipped.push(rel);
        continue;
      }
      const abs = join(absDir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()) || (st.isFile() && st.nlink > 1)) {
        out.skipped.push(rel);
        continue;
      }
      if (st.isDirectory()) {
        enterDir(rel.split("/").length);
        ensureAgentDir(dst, rel);
        walk(rel);
        continue;
      }
      if (out.files + 1 > opts.maxFiles) refuse("too_many", src, `refusing to copy ${src}: more than ${opts.maxFiles} files`);
      const { fd, st: fst } = openLeaf(realSrc, abs, constants.O_RDONLY);
      let data: Buffer;
      try {
        if (out.bytes + fst.size > opts.maxBytes) {
          refuse("too_large", src, `refusing to copy ${src}: more than ${opts.maxBytes} bytes`);
        }
        data = readFd(fd, fst.size, 0);
      } finally {
        closeSync(fd);
      }
      writeAgentFile(dst, rel, data, { mode: fst.mode & 0o777 });
      out.files += 1;
      out.bytes += data.length;
    }
  };
  walk("");
  if (out.skipped.length > 0) log.warn("Skipped non-regular entries while copying an agent-writable tree", { src, skipped: out.skipped.slice(0, 20), count: out.skipped.length });
  return out;
}

/**
 * The entry names in the directory `<root>/<rel>` (or `root` itself when `rel`
 * is `""`), sorted, or `undefined` when it does not exist. Every component —
 * the root and the listed directory included — must be a real directory, so
 * a symlinked one is refused rather than listed through.
 */
export function listAgentDir(root: string, rel: string): string[] | undefined {
  realRootOf(root);
  if (rel === "") return readdirSync(root).sort();
  const segs = assertSafeRelPath(rel);
  let cur = root;
  for (const seg of segs) {
    cur = join(cur, seg);
    const st = lstatOrUndefined(cur);
    if (!st) return undefined;
    if (st.isSymbolicLink()) refuse("symlink", cur);
    if (!st.isDirectory()) refuse("not_directory", cur);
  }
  assertInsideRoot(root, cur);
  return readdirSync(cur).sort();
}

export interface WalkAgentFilesOptions {
  /** Most regular files listed; more is `too_many`. */
  maxFiles: number;
  /** Most directories walked; more is `too_many` (default {@link DEFAULT_MAX_DIRS}). */
  maxDirs?: number;
  /** Deepest directory level walked below the root (default {@link DEFAULT_MAX_DEPTH}). */
  maxDepth?: number;
}

/**
 * Every regular, singly-linked file under `root` (which must not be a
 * symlink), by `lstat` walk: a symlinked subdirectory is never descended —
 * unlike Node's `readdirSync(dir, { recursive: true })`, which follows one —
 * and links, FIFOs, sockets, devices and hard links are left out. Keys are
 * `/`-joined paths relative to `root`, values the entry's `lstat`. Throws
 * `too_many` past `maxFiles`, `maxDirs` or `maxDepth`.
 */
export function walkAgentFiles(root: string, opts: WalkAgentFilesOptions): Map<string, Stats> {
  realRootOf(root);
  const out = new Map<string, Stats>();
  const enterDir = dirBudget(root, opts.maxDirs, opts.maxDepth);
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs).sort()) {
      const childRel = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(abs, name));
      if (st.isDirectory()) {
        enterDir(childRel.split("/").length);
        walk(join(abs, name), childRel);
      }
      else if (st.isFile() && st.nlink === 1) {
        if (out.size >= opts.maxFiles) refuse("too_many", root, `refusing to list more than ${opts.maxFiles} files under ${root}`);
        out.set(childRel, st);
      }
    }
  };
  walk(root, "");
  return out;
}
