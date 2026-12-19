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
 * - reads at most a byte cap.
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
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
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
  const segs = assertSafeRelPath(rel);
  const realRoot = realRootOf(root);
  if (!walkParents(root, segs)) return undefined;
  const abs = join(root, ...segs);
  const pre = lstatOrUndefined(abs);
  if (!pre) return undefined;
  // Decided before any open, so a FIFO or device is never opened at all.
  if (pre.isSymbolicLink()) refuse("symlink", abs);
  if (!pre.isFile()) refuse("not_regular", abs);
  const { fd, st } = openLeaf(realRoot, abs, constants.O_RDONLY);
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

/** {@link readAgentFile} decoded as UTF-8. */
export function readAgentText(root: string, rel: string, opts: ReadAgentFileOptions): string | undefined {
  return readAgentFile(root, rel, opts)?.toString("utf8");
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
 * refused, or with `replace` unlinked and replaced. The result is checked to
 * resolve inside `root`.
 */
export function ensureAgentDir(root: string, rel: string, opts: EnsureAgentDirOptions = {}): string {
  const segs = assertSafeRelPath(rel);
  realRootOf(root);
  let cur = root;
  for (const seg of segs) {
    cur = join(cur, seg);
    const st = lstatOrUndefined(cur);
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      if (!opts.replace) refuse(st.isSymbolicLink() ? "symlink" : "not_directory", cur);
      log.warn("Replacing a non-directory at a harness path", { path: cur, kind: st.isSymbolicLink() ? "symlink" : "file" });
      unlinkSync(cur);
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      try {
        mkdirSync(cur);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const after = lstatSync(cur);
      if (after.isSymbolicLink() || !after.isDirectory()) refuse("symlink", cur);
    }
  }
  assertInsideRoot(root, cur);
  return cur;
}

export interface WriteAgentFileOptions {
  /** File mode for the new file (default 0o644). */
  mode?: number;
  /** Create missing parent directories (default true). An existing symlinked parent is still refused. */
  mkdirs?: boolean;
}

/** Parent dir of `<root>/<segs>`, every component a real directory inside root. */
function parentFor(root: string, segs: string[], mkdirs: boolean): string {
  if (segs.length === 1) {
    realRootOf(root);
    return root;
  }
  const parentRel = segs.slice(0, -1).join("/");
  if (mkdirs) return ensureAgentDir(root, parentRel);
  realRootOf(root);
  if (!walkParents(root, segs)) {
    const err = new Error(`ENOENT: no such directory ${join(root, parentRel)}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }
  const parent = join(root, ...segs.slice(0, -1));
  assertInsideRoot(root, parent);
  return parent;
}

/** Write `data` to a fresh temp file in `parent` (never through a link), then rename it to `abs`. */
function writeReplacing(parent: string, abs: string, data: string | Uint8Array, mode: number): void {
  const st = lstatOrUndefined(abs);
  if (st?.isDirectory()) rmSync(abs, { recursive: true, force: true });
  const tmp = join(parent, `.lastlight-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    const buf = typeof data === "string" ? Buffer.from(data) : data;
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } catch (err) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    // rename replaces whatever sits at `abs` (a link is replaced, never followed).
    renameSync(tmp, abs);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Create or replace `<root>/<rel>` with `data`. Parent components must be
 * real directories (missing ones are created; a symlinked one is refused).
 * Whatever sits at the leaf — a symlink, a FIFO, a hard link — is replaced,
 * never written through: the data goes to a new temp file that is renamed
 * over it.
 */
export function writeAgentFile(root: string, rel: string, data: string | Uint8Array, opts: WriteAgentFileOptions = {}): void {
  const segs = assertSafeRelPath(rel);
  const parent = parentFor(root, segs, opts.mkdirs ?? true);
  writeReplacing(parent, join(parent, segs[segs.length - 1]), data, opts.mode ?? 0o644);
}

/**
 * Append `data` to `<root>/<rel>`, creating it when missing. Parent rules as
 * {@link writeAgentFile}; the leaf is opened `O_APPEND | O_NOFOLLOW` and must
 * be a regular, singly-linked file (anything else is refused, not replaced).
 */
export function appendAgentFile(root: string, rel: string, data: string | Uint8Array, opts: WriteAgentFileOptions = {}): void {
  const segs = assertSafeRelPath(rel);
  const parent = parentFor(root, segs, opts.mkdirs ?? true);
  const abs = join(parent, segs[segs.length - 1]);
  const pre = lstatOrUndefined(abs);
  if (pre?.isSymbolicLink()) refuse("symlink", abs);
  if (pre && !pre.isFile()) refuse("not_regular", abs);
  const { fd } = openLeaf(realpathSync(root), abs, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
  try {
    const buf = typeof data === "string" ? Buffer.from(data) : data;
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally {
    closeSync(fd);
  }
}

/**
 * Remove `<root>/<rel>` without following a link anywhere: a symlinked parent
 * is refused, a symlink (or file, FIFO…) leaf is unlinked, and a directory is
 * removed recursively by `rmSync`, which unlinks the links inside it rather
 * than descending into them. Returns whether something was removed.
 */
export function removeAgentPath(root: string, rel: string): boolean {
  const segs = assertSafeRelPath(rel);
  realRootOf(root);
  if (!walkParents(root, segs)) return false;
  const abs = join(root, ...segs);
  const st = lstatOrUndefined(abs);
  if (!st) return false;
  assertInsideRoot(root, dirname(abs));
  if (st.isDirectory() && !st.isSymbolicLink()) rmSync(abs, { recursive: true, force: true });
  else unlinkSync(abs);
  return true;
}

export interface CopyAgentTreeOptions {
  /** Most regular files copied; more is `too_many`. */
  maxFiles: number;
  /** Most bytes copied in total; more is `too_large`. */
  maxBytes: number;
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
 * past the caps, before writing the file that crosses one.
 */
export function copyAgentTree(src: string, dst: string, opts: CopyAgentTreeOptions): CopyAgentTreeResult {
  const realSrc = realRootOf(src);
  const dstSt = lstatOrUndefined(dst);
  if (dstSt?.isSymbolicLink()) refuse("symlink", dst);
  if (dstSt && !dstSt.isDirectory()) refuse("not_directory", dst);
  if (!dstSt) mkdirSync(dst, { recursive: true });
  realRootOf(dst);
  const out: CopyAgentTreeResult = { files: 0, bytes: 0, skipped: [] };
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
}

/**
 * Every regular, singly-linked file under `root` (which must not be a
 * symlink), by `lstat` walk: a symlinked subdirectory is never descended —
 * unlike Node's `readdirSync(dir, { recursive: true })`, which follows one —
 * and links, FIFOs, sockets, devices and hard links are left out. Keys are
 * `/`-joined paths relative to `root`, values the entry's `lstat`. Throws
 * `too_many` past `maxFiles`.
 */
export function walkAgentFiles(root: string, opts: WalkAgentFilesOptions): Map<string, Stats> {
  realRootOf(root);
  const out = new Map<string, Stats>();
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs).sort()) {
      const childRel = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(abs, name));
      if (st.isDirectory()) walk(join(abs, name), childRel);
      else if (st.isFile() && st.nlink === 1) {
        if (out.size >= opts.maxFiles) refuse("too_many", root, `refusing to list more than ${opts.maxFiles} files under ${root}`);
        out.set(childRel, st);
      }
    }
  };
  walk(root, "");
  return out;
}
