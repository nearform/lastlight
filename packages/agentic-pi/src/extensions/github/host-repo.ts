/**
 * Host git on a checkout the agent can write, without reading what it wrote.
 *
 * Under the in-process backends `github_publish` runs git in the harness
 * process while the agent (or the repository code it runs) can write the
 * checkout's `.git/`. {@link GIT_SAFE_ARGS} switches off what can be switched
 * off by name, but a repository's `.git/config` can also name a filter driver
 * (`filter.<any>.clean`, run by `git add` for every file `.gitattributes`
 * assigns it), `remote.<name>.uploadpack` (run by a local fetch), an
 * `include.path`, a `url.*.insteadOf` — keys with agent-chosen names that no
 * `-c` can reset. And git writes `FETCH_HEAD`, reflogs and refs BY PATH,
 * following a link the agent left there.
 *
 * So no host git command here reads the checkout's git directory as its
 * repository. A {@link HostRepo} is a SHADOW git directory in a private temp
 * dir: its config is written here (format keys, plus an `origin` URL taken
 * from the checkout only when it is a GitHub URL — normalised to https — or a
 * plain local path), its `HEAD` is the checkout's HEAD commit, and the
 * checkout's object store is reached read-only as an alternate. Every command
 * runs with `GIT_DIR` set to it and `GIT_WORK_TREE` set to the checkout, so
 * `git add` reads the working tree but no attributes can name a driver that
 * exists, and a fetch writes into the shadow.
 *
 * The checkout itself is read only through plain files — `HEAD`, a loose ref
 * or `packed-refs`, `.git/config` for the origin URL, `info/exclude` and
 * `shallow` — each opened no-follow and non-blocking, refused unless it is a
 * regular, singly-linked file under a size cap. It is written only by
 * {@link HostRepo.moveBranchTo}: objects through `git index-pack` into its
 * `objects/pack` (run against the shadow, so still no checkout config), then
 * the branch ref and the index replaced by rename, never written through.
 *
 * Refused outright: a `.git` that is not a plain directory (a gitdir pointer
 * file, a symlink), `commondir`, object alternates, a reftable ref store, and
 * a symlink or special file anywhere under `refs/` or `objects/`.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { safeGit, type GitOptions } from "./host-git.js";

/** A git directory (or file in it) host git refuses to work with. */
export class UnsafeGitDirError extends Error {
  constructor(message: string) {
    super(`refusing to run git on this checkout: ${message}`);
    this.name = "UnsafeGitDirError";
  }
}

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)(?!\/)(?!.*\/$)[A-Za-z0-9._/-]{1,200}$/;
const MAX_SMALL_FILE = 1024 * 1024;
const MAX_PACKED_REFS = 64 * 1024 * 1024;
const MAX_TREE_ENTRIES = 500_000;

function lstatOrUndefined(p: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

/**
 * Read a file the agent could have replaced: a regular, singly-linked file
 * opened no-follow and non-blocking (a FIFO is never waited on), at most
 * `max` bytes. `undefined` when it does not exist.
 */
export function readCheckoutFile(path: string, max: number): Buffer | undefined {
  const pre = lstatOrUndefined(path);
  if (!pre) return undefined;
  if (!pre.isFile() || pre.nlink > 1) throw new UnsafeGitDirError(`${path} is not a regular file`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) throw new UnsafeGitDirError(`${path} is not a regular file`);
    if (st.size > max) throw new UnsafeGitDirError(`${path} is over ${max} bytes`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/** The first symlink or special file under `dir` (never descending a link), or `undefined`. */
function findLinkOrSpecial(dir: string): string | undefined {
  const top = lstatOrUndefined(dir);
  if (!top) return undefined;
  if (top.isSymbolicLink() || !top.isDirectory()) return dir;
  let seen = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    for (const name of readdirSync(d)) {
      if (++seen > MAX_TREE_ENTRIES) return `${dir} (more than ${MAX_TREE_ENTRIES} entries)`;
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory()) stack.push(p);
      else if (!st.isFile()) return p;
    }
  }
  return undefined;
}

/** The checkout's top: the nearest directory at or above `cwd` holding a `.git` entry. */
function findTop(cwd: string): string {
  let dir = resolve(cwd);
  for (;;) {
    if (lstatOrUndefined(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new UnsafeGitDirError(`${cwd} is not inside a git checkout`);
    dir = up;
  }
}

/**
 * `remote.origin.url` from a git config text, by a deliberately small parser:
 * plain `[remote "origin"]` sections and plain `url = value` lines only.
 */
export function originUrlFromConfig(text: string): string | undefined {
  let inOrigin = false;
  let url: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      inOrigin = /^\[\s*remote\s+"origin"\s*\]$/i.test(line);
      continue;
    }
    const m = inOrigin ? line.match(/^url\s*=\s*(\S+)$/i) : null;
    if (m) url = m[1];
  }
  return url;
}

/**
 * The origin a shadow repository may fetch from: a GitHub URL (https, ssh or
 * scp form) normalised to `https://github.com/<owner>/<repo>.git`, or a plain
 * absolute local path / `file:///` URL (test and eval mirrors). Anything else
 * gets no origin, and a fetch fails as it would with none.
 */
export function shadowOriginUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const gh = url.match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[/:]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i);
  if (gh) return `https://github.com/${gh[1]}/${gh[2]}.git`;
  if (/^(?:file:\/\/)?\/[A-Za-z0-9._/+-]+$/.test(url) && !url.split("/").includes("..")) return url;
  return undefined;
}

/** The checkout's `owner/repo` on github.com from its `.git/config` origin, or null. */
export function checkoutGithubOrigin(cwd: string): { owner: string; repo: string } | null {
  const top = findTop(cwd);
  const text = readCheckoutFile(join(top, ".git", "config"), MAX_SMALL_FILE)?.toString("utf8");
  const url = text ? originUrlFromConfig(text) : undefined;
  const m = url?.match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? { owner: m[1]!, repo: m[2]! } : null;
}

/** HEAD of the checkout read from its files: the branch it names (or null, detached) and the commit (or null, unborn). */
export function readCheckoutHead(gitDir: string): { branch: string | null; oid: string | null } {
  const head = readCheckoutFile(join(gitDir, "HEAD"), 4096)?.toString("utf8").trim();
  if (!head) throw new UnsafeGitDirError(".git/HEAD is missing");
  if (OID.test(head)) return { branch: null, oid: head };
  const m = head.match(/^ref:\s*refs\/heads\/(.+)$/);
  if (!m || !BRANCH.test(m[1]!)) throw new UnsafeGitDirError(".git/HEAD names no plain branch");
  return { branch: m[1]!, oid: readCheckoutRef(gitDir, `refs/heads/${m[1]!}`) };
}

/** A ref's commit from its loose file or `packed-refs`, or null. */
function readCheckoutRef(gitDir: string, ref: string): string | null {
  const loose = readCheckoutFile(join(gitDir, ...ref.split("/")), 4096)?.toString("utf8").trim();
  if (loose !== undefined) {
    if (!OID.test(loose)) throw new UnsafeGitDirError(`${ref} is not a commit id`);
    return loose;
  }
  const packed = readCheckoutFile(join(gitDir, "packed-refs"), MAX_PACKED_REFS)?.toString("utf8") ?? "";
  for (const line of packed.split("\n")) {
    const [oid, name] = line.trim().split(" ");
    if (name === ref && oid && OID.test(oid)) return oid;
  }
  return null;
}

export interface HostRepo {
  /** The checkout's top directory (`GIT_WORK_TREE`). */
  readonly top: string;
  /** The checkout's HEAD branch, or null when detached. */
  readonly branch: string | null;
  /** Run git against the shadow repository, the checkout as the work tree. */
  git(args: string[], opts?: Omit<GitOptions, "cwd">): Buffer;
  /**
   * Point the checkout's `branch` at `oid` (a commit in the shadow) and reset
   * its index to that tree — what `git reset --mixed <oid>` does — without
   * running git in the checkout: the objects go in by `index-pack`, the ref
   * and index are replaced by rename. Refused when the branch moved since the
   * shadow was opened.
   */
  moveBranchTo(oid: string): void;
  close(): void;
}

/**
 * Open a shadow repository over the checkout that contains `cwd` (see the
 * module header). Throws {@link UnsafeGitDirError} for a git directory it
 * will not work with. The caller must {@link HostRepo.close} it.
 */
export function openHostRepo(cwd: string): HostRepo {
  const top = findTop(cwd);
  const gitDir = join(top, ".git");
  const gst = lstatSync(gitDir);
  if (gst.isSymbolicLink() || !gst.isDirectory()) throw new UnsafeGitDirError(".git is not a plain directory");
  for (const bad of ["commondir", join("objects", "info", "alternates"), join("objects", "info", "http-alternates")]) {
    if (lstatOrUndefined(join(gitDir, bad))) throw new UnsafeGitDirError(`.git/${bad} is present`);
  }
  for (const sub of ["refs", "objects"]) {
    const bad = findLinkOrSpecial(join(gitDir, sub));
    if (bad) throw new UnsafeGitDirError(`${bad} is a symlink or special file`);
  }
  const configText = readCheckoutFile(join(gitDir, "config"), MAX_SMALL_FILE)?.toString("utf8") ?? "";
  if (/^\s*refstorage\s*=/im.test(configText)) throw new UnsafeGitDirError("a non-default ref store is configured");
  const sha256 = /^\s*objectformat\s*=\s*sha256\s*$/im.test(configText);
  const head = readCheckoutHead(gitDir);
  const origin = shadowOriginUrl(originUrlFromConfig(configText));

  const shadow = mkdtempSync(join(tmpdir(), "agentic-pi-git-"));
  try {
    const lines = [
      "[core]",
      `\trepositoryformatversion = ${sha256 ? 1 : 0}`,
      "\tbare = false",
      "\tlogallrefupdates = false",
    ];
    if (sha256) lines.push("[extensions]", "\tobjectformat = sha256");
    if (origin) lines.push('[remote "origin"]', `\turl = ${origin}`);
    writeFileSync(join(shadow, "config"), lines.join("\n") + "\n");
    writeFileSync(join(shadow, "HEAD"), head.oid ? `${head.oid}\n` : "ref: refs/heads/unborn\n");
    mkdirSync(join(shadow, "refs", "heads"), { recursive: true });
    mkdirSync(join(shadow, "refs", "tags"));
    mkdirSync(join(shadow, "objects", "info"), { recursive: true });
    mkdirSync(join(shadow, "objects", "pack"));
    writeFileSync(join(shadow, "objects", "info", "alternates"), `${join(gitDir, "objects")}\n`);
    mkdirSync(join(shadow, "info"));
    // Patterns only: which untracked files `add -A` leaves out.
    const exclude = readCheckoutFile(join(gitDir, "info", "exclude"), MAX_SMALL_FILE);
    if (exclude) writeFileSync(join(shadow, "info", "exclude"), exclude);
    const shallow = readCheckoutFile(join(gitDir, "shallow"), MAX_PACKED_REFS);
    if (shallow) writeFileSync(join(shadow, "shallow"), shallow);
  } catch (err) {
    rmSync(shadow, { recursive: true, force: true });
    throw err;
  }

  const env = (extra: Record<string, string> = {}) => ({ ...extra, GIT_DIR: shadow, GIT_WORK_TREE: top });
  const git = (args: string[], opts: Omit<GitOptions, "cwd"> = {}): Buffer =>
    safeGit(args, { ...opts, cwd: top, extraEnv: env(opts.extraEnv) });

  return {
    top,
    branch: head.branch,
    git,
    moveBranchTo(oid: string): void {
      if (!OID.test(oid)) throw new Error(`not a commit id: ${oid}`);
      if (!head.branch) throw new Error("HEAD is detached");
      const now = readCheckoutHead(gitDir);
      if (now.branch !== head.branch || now.oid !== head.oid) {
        throw new Error(`${head.branch} moved in the checkout while publishing`);
      }
      // 1. The objects `oid` needs that the checkout lacks, packed in the
      //    shadow and indexed into the checkout's object store.
      const revs = head.oid ? `${oid}\n^${head.oid}\n` : `${oid}\n`;
      const pack = git(["pack-objects", "--revs", "--stdout", "-q"], { input: revs });
      for (const sub of ["objects", join("objects", "pack")]) {
        const st = lstatOrUndefined(join(gitDir, sub));
        if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new UnsafeGitDirError(`.git/${sub} is not a plain directory`);
      }
      git(["index-pack", "--stdin"], {
        input: pack,
        extraEnv: { GIT_OBJECT_DIRECTORY: join(gitDir, "objects") },
      });
      // 2. The index: `oid`'s tree, built in the shadow, then renamed in.
      const index = join(shadow, "sync-index");
      git(["read-tree", oid], { extraEnv: { GIT_INDEX_FILE: index } });
      replaceInGitDir(gitDir, "index", readCheckoutFile(index, Number.MAX_SAFE_INTEGER)!);
      // 3. The branch ref, a loose file replaced by rename.
      replaceInGitDir(gitDir, `refs/heads/${head.branch}`, Buffer.from(`${oid}\n`));
    },
    close(): void {
      rmSync(shadow, { recursive: true, force: true });
    },
  };
}

/**
 * Replace `<gitDir>/<rel>` with `data`: a fresh `O_EXCL` temp file renamed
 * over it, so a link there is replaced, never written through. Every parent
 * below `gitDir` must be (or is made) a real directory.
 */
function replaceInGitDir(gitDir: string, rel: string, data: Buffer): void {
  const segs = rel.split("/");
  let dir = gitDir;
  for (const seg of segs.slice(0, -1)) {
    dir = join(dir, seg);
    const st = lstatOrUndefined(dir);
    if (!st) mkdirSync(dir);
    else if (st.isSymbolicLink() || !st.isDirectory()) throw new UnsafeGitDirError(`${dir} is not a plain directory`);
  }
  const tmp = join(dir, `.agentic-pi-${process.pid}-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
  } catch (err) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    renameSync(tmp, join(dir, segs[segs.length - 1]!));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
