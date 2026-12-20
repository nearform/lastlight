/**
 * The one way the harness runs `git` on the host.
 *
 * Every checkout the harness touches is also handed to an agent, and an agent
 * runs a repository's own code (installs, tests) as a user that can write the
 * checkout's `.git/`. So anything git reads from inside a checkout — hooks,
 * `.git/config`, `.git/info/attributes`, alternates — is untrusted input, and a
 * host-side git invocation must neither execute it nor let it steer where a
 * fetch goes. Two layers:
 *
 * 1. {@link hostGit} / {@link hostGitAsync}: every invocation gets
 *    {@link HOST_GIT_SAFE_ARGS} (no hooks, no fsmonitor, no `ext::`, no
 *    submodule recursion, no credential helpers, no signing programs) and a
 *    minimal environment with system and global config switched off — never
 *    the harness's own `process.env`, which holds its credentials.
 * 2. {@link sanitizeAgentGitDir}: before credentialed (or otherwise
 *    side-effecting) host git on a checkout an agent has had, rewrite
 *    `.git/config` from a harness template, empty `.git/hooks/` and drop
 *    `.git/info/attributes`. This removes what the flags above cannot reach by
 *    name: `url.*.insteadOf`, `http.*`, filter / diff / merge drivers,
 *    `remote.*.uploadpack` / `receivepack`, `include.*`. It also removes the
 *    metadata git would write through (`FETCH_HEAD`, `ORIG_HEAD`, linked
 *    reflogs) and refuses a symlink anywhere under `refs/` or `objects/`. A
 *    `.git` that is not a plain directory is refused, and the caller re-clones.
 *
 * `engine/github/git-auth.ts` is the one exemption: it writes the harness's own
 * (opt-in) global config and never runs inside a checkout.
 * `tests/sandbox/host-git-guard.test.ts` fails on any other `exec*`/`spawn*` of
 * `"git"` under `src/`.
 */

import { execFile, execFileSync } from "child_process";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { dirname, join, resolve } from "path";
import { promisify } from "util";
import { AgentFsError, readAgentText, removeAgentTree } from "./agent-fs.js";

const execFileAsync = promisify(execFile);

/**
 * Prepended to every host git invocation. `-c` is command-line scope, which
 * outranks repository config and counts as "protected" config.
 */
export const HOST_GIT_SAFE_ARGS: readonly string[] = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  // Transports: https (github.com) and, for a top-level command only, local
  // paths (the test and eval mirrors). Every other protocol — ext::, ssh,
  // git://, plain http — is refused, whatever a URL rewrite points at.
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  "-c", "protocol.ext.allow=never",
  "-c", "protocol.file.allow=user",
  // No attributes file outside the checkout. Attributes can only name a
  // filter / diff / merge driver; drivers come from config, which host git
  // never takes from a checkout (sanitized here, a shadow config in agentic-pi).
  "-c", "core.attributesFile=/dev/null",
  // An empty value resets the helper list, so a repository-level helper is never run.
  "-c", "credential.helper=",
  "-c", "core.askPass=",
  "-c", "core.sshCommand=ssh",
  // A fetch would otherwise recurse into submodules whose own config is
  // agent-written, carrying the one-shot auth header with it.
  "-c", "fetch.recurseSubmodules=false",
  "-c", "submodule.recurse=false",
  // `checkpoint.ts` runs `commit-tree`, which honours commit.gpgSign.
  "-c", "commit.gpgSign=false",
  "-c", "tag.gpgSign=false",
  "-c", "safe.bareRepository=explicit",
];

/**
 * Operator-environment keys passed through to host git. They come from the
 * harness's own environment (never from a checkout) and only shape how git
 * reaches the network: proxies and the CA bundle.
 */
const PASSTHROUGH_ENV = [
  "TMPDIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH",
] as const;

/**
 * Global git config for host git — `/dev/null` unless the operator (or a test
 * harness) names a file. Never read from a checkout. The e2e and provisioning
 * tests point it at a config that maps `https://github.com/<o>/<r>.git` onto a
 * local bare repository.
 */
export const HOST_GIT_GLOBAL_CONFIG_ENV = "LASTLIGHT_HOST_GIT_CONFIG_GLOBAL";

export interface HostGitOptions {
  /** Extra environment (e.g. a fixed identity, `GIT_INDEX_FILE`). */
  extraEnv?: Record<string, string>;
  timeout?: number;
  stdio?: "pipe" | "ignore" | Array<"pipe" | "ignore" | "inherit">;
  maxBuffer?: number;
}

/** The environment every host git invocation runs with. */
export function hostGitEnv(cwd: string, extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  env.PATH = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  if (process.env.HOME) env.HOME = process.env.HOME;
  for (const k of PASSTHROUGH_ENV) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  Object.assign(env, extraEnv);
  // Applied last: a caller cannot re-enable system/global config or prompts.
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.env[HOST_GIT_GLOBAL_CONFIG_ENV] || "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
  // Never discover a repository ABOVE the directory git was pointed at (e.g. a
  // `.git` planted in the workspace root around a missing checkout).
  env.GIT_CEILING_DIRECTORIES = dirname(resolve(cwd));
  return env;
}

/**
 * Run `git <args>` in `cwd` (synchronously) with the safe prefix and a minimal
 * environment. Returns stdout as a string. Throws like `execFileSync`.
 */
export function hostGit(cwd: string, args: string[], opts: HostGitOptions = {}): string {
  const out = execFileSync("git", [...HOST_GIT_SAFE_ARGS, ...args], {
    cwd,
    env: hostGitEnv(cwd, opts.extraEnv),
    encoding: "utf-8",
    stdio: opts.stdio ?? "pipe",
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
  });
  return typeof out === "string" ? out : out == null ? "" : String(out);
}

/** Async twin of {@link hostGit}. Resolves to stdout. */
export async function hostGitAsync(cwd: string, args: string[], opts: HostGitOptions = {}): Promise<string> {
  const { stdout } = await execFileAsync("git", [...HOST_GIT_SAFE_ARGS, ...args], {
    cwd,
    env: hostGitEnv(cwd, opts.extraEnv),
    encoding: "utf-8",
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
  });
  return String(stdout);
}

// ── Sanitizing an agent-written .git ─────────────────────────────────────────

export interface SanitizeOptions {
  /** The repository the checkout belongs to: origin is pinned to its plain GitHub URL. */
  owner?: string;
  repo?: string;
  /** Kept in `remote.origin.fetch` (what `remote set-branches --add` adds). */
  baseBranch?: string;
  /**
   * `"always"` (provisioning): the template always carries origin.
   * `"if-present"`: only when the checkout already had one (a handler that
   * never configured a remote must not gain one that would reach the network).
   */
  origin?: "always" | "if-present";
  /**
   * Keep a `file:///` origin found in the checkout (when owner/repo are not
   * given). Off by default: an agent-chosen local path would point a later
   * host fetch at another repository on the host. Only eval/test harnesses,
   * whose origins are local mirrors, turn it on.
   */
  allowFileOrigin?: boolean;
  /**
   * Keep the index and operation state ({@link AGENT_OPERATION_STATE}) as the
   * agent left them. Only for a caller whose host git never reads them and
   * never updates the working tree: a snapshot taken through its own
   * `GIT_INDEX_FILE`, a tree-to-tree diff. Every path that runs a host
   * `checkout`, `reset` or `read-tree -u` sanitizes without it, so an index
   * kept here is deleted before one does.
   */
  keepWorkState?: boolean;
}

export type SanitizeResult = { ok: true } | { ok: false; reason: string };

/** A branch name safe to write unquoted into a config value and a refspec. */
const SAFE_REF_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)(?!\/)(?!.*\/$)[A-Za-z0-9._/-]{1,200}$/;
const SAFE_OWNER_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const BOOL = /^(true|false)$/i;

/**
 * Parse a git config file into `[key, value]` pairs, keys lower-cased in the
 * section and variable parts (subsections keep their case). Deliberately
 * small: anything it does not understand is dropped, and the sanitizer only
 * keeps values that pass a strict per-key check, so a misparse can only lose
 * a key — never smuggle one through.
 */
export function parseGitConfig(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let section: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = line.match(/^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]\s*(?:[#;].*)?$/);
    if (header) {
      const [name, ...rest] = header[1].split(".");
      const sub = header[2] !== undefined ? header[2].replace(/\\(.)/g, "$1") : rest.length ? rest.join(".") : undefined;
      section = sub !== undefined ? `${name.toLowerCase()}.${sub}` : name.toLowerCase();
      continue;
    }
    if (line.startsWith("[")) {
      section = null; // an unparseable header: drop its whole body
      continue;
    }
    if (section === null) continue;
    const kv = line.match(/^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/);
    if (!kv) continue;
    let value = kv[2] ?? "true";
    // Plain values only: no quoting, escapes, continuations or inline comments.
    if (/["\\]/.test(value)) continue;
    value = value.replace(/\s+[#;].*$/, "").trim();
    out.push([`${section}.${kv[1].toLowerCase()}`, value]);
  }
  return out;
}

function isPlainDir(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function lstatOrUndefined(p: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

/** Most entries {@link findLinkOrSpecial} visits before it refuses the tree. */
const MAX_GIT_TREE_ENTRIES = 500_000;

/**
 * The first symlink or special file (FIFO, socket, device) under `dir`, by an
 * lstat walk that never descends a link, as a reason string; or `undefined`.
 * A missing `dir` is fine (git makes it). Over {@link MAX_GIT_TREE_ENTRIES}
 * entries is refused too.
 */
function findLinkOrSpecial(dir: string, label: string): string | undefined {
  const top = lstatOrUndefined(dir);
  if (!top) return undefined;
  if (top.isSymbolicLink() || !top.isDirectory()) return `.git/${label} is not a plain directory`;
  let seen = 0;
  const stack: Array<[string, string]> = [[dir, label]];
  while (stack.length) {
    const [abs, rel] = stack.pop()!;
    for (const name of readdirSync(abs)) {
      if (++seen > MAX_GIT_TREE_ENTRIES) return `.git/${label} holds more than ${MAX_GIT_TREE_ENTRIES} entries`;
      const st = lstatSync(join(abs, name));
      if (st.isDirectory()) stack.push([join(abs, name), `${rel}/${name}`]);
      else if (!st.isFile()) return `.git/${rel}/${name} is a symlink or special file`;
    }
  }
  return undefined;
}

/**
 * Make `.git/logs` safe to append to: a link or non-directory at it (or at any
 * directory below it) is removed, as is every entry that is not a regular,
 * singly-linked file. `rmSync` unlinks a link, never follows it.
 */
function scrubLogs(dir: string): void {
  const top = lstatOrUndefined(dir);
  if (!top) return;
  if (top.isSymbolicLink() || !top.isDirectory()) {
    rmSync(dir, { recursive: true, force: true });
    return;
  }
  let seen = 0;
  const stack = [dir];
  while (stack.length) {
    const abs = stack.pop()!;
    for (const name of readdirSync(abs)) {
      const p = join(abs, name);
      if (++seen > MAX_GIT_TREE_ENTRIES) {
        rmSync(dir, { recursive: true, force: true });
        return;
      }
      const st = lstatSync(p);
      if (st.isDirectory()) stack.push(p);
      else if (!st.isFile() || st.nlink > 1) rmSync(p, { force: true });
    }
  }
}

function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** `+refs/heads/<x>:refs/remotes/origin/<x>` for a safe `<x>` (or `*`). */
function isSafeOriginRefspec(spec: string): boolean {
  const m = spec.match(/^\+?refs\/heads\/(.+):refs\/remotes\/origin\/(.+)$/);
  if (!m || m[1] !== m[2]) return false;
  return m[1] === "*" || SAFE_REF_NAME.test(m[1]);
}

function isSafeOriginUrl(url: string, allowFile: boolean): boolean {
  if (/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(\.git)?$/.test(url)) return true;
  return allowFile && /^file:\/\/\/[A-Za-z0-9._/-]+$/.test(url) && !url.includes("/../");
}

/** Cap on the agent-written `.git/config` read back by {@link sanitizeAgentGitDir}. */
const MAX_GIT_CONFIG_BYTES = 1024 * 1024;

/**
 * Make a checkout's `.git/` safe for host git: config from a template, empty
 * hooks, no `info/attributes`. Returns `{ ok: false }` (and changes nothing
 * the caller relies on) when the git directory itself cannot be trusted — a
 * `.git` file or symlink, a symlinked config / objects / refs, a `commondir`
 * or object alternates. The caller then discards the checkout and re-clones.
 *
 * What the template keeps, and why:
 * - `core.repositoryformatversion/filemode/bare=false/logallrefupdates`
 *   (+ `ignorecase`/`precomposeunicode`/`symlinks` when present — they
 *   describe the filesystem the checkout was made on);
 * - `extensions.objectformat` (a sha256 repository is unreadable without it)
 *   and `extensions.partialclone=origin` with `remote.origin.promisor` /
 *   `partialclonefilter` (a partial clone cannot fetch missing objects
 *   without them);
 * - `remote.origin.url` — pinned to `https://github.com/<owner>/<repo>.git`
 *   when the repository is known;
 * - `remote.origin.fetch` refspecs of the plain
 *   `+refs/heads/<b>:refs/remotes/origin/<b>` shape (a single-branch clone's
 *   own refspec, and the base `set-branches --add` added), plus the base;
 * - `remote.origin.tagopt=--no-tags`;
 * - `branch.<b>.remote=origin` / `branch.<b>.merge=refs/heads/<b>` (the
 *   tracking a clone sets up, which the agent's own `git pull` relies on).
 *
 * `.git/shallow` is data, not config, and is left alone (as a regular file).
 *
 * Beyond config, the metadata git writes BY PATH: `HEAD`, `index`,
 * `packed-refs` and `shallow` must be regular, singly-linked files, and no
 * symlink or special file may sit anywhere under `refs/` or `objects/` (git
 * creates locks, refs and loose objects inside them) — either is refused.
 * `FETCH_HEAD` and `ORIG_HEAD` are deleted, and `logs/` keeps only regular,
 * singly-linked files in real directories. So a later fetch, `update-ref` or
 * reflog append lands in the checkout, never through a link the agent left.
 *
 * The index and any in-progress operation state ({@link AGENT_OPERATION_STATE}:
 * merge / cherry-pick / revert / rebase / bisect files, `sequencer/`, locks)
 * are deleted too. A host `checkout` or `reset --hard` unlinks every index
 * entry the target tree lacks, by the entry's name, so an index the agent
 * wrote must never reach one. After this the checkout has no index: a host
 * `checkout -f` / `reset --hard` builds a fresh one from its target tree, and
 * a caller handing the checkout back unchanged calls
 * {@link rebuildIndexFromHead}. (`keepWorkState` skips this for a caller
 * whose host git never reads the index.)
 */
/**
 * Files and directories in `.git/` that record git state an agent may have
 * left: the index (and a split index's shared part, matched by prefix), an
 * operation in progress, and lock files. {@link sanitizeAgentGitDir} deletes
 * them all.
 */
export const AGENT_OPERATION_STATE: readonly string[] = [
  "index",
  "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "AUTO_MERGE",
  "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "MERGE_RR", "SQUASH_MSG",
  "sequencer", "rebase-merge", "rebase-apply",
];
/** Prefixes / suffixes of more such names (`sharedindex.<sha>`, `BISECT_*`, `*.lock`). */
function isAgentOperationState(name: string): boolean {
  return AGENT_OPERATION_STATE.includes(name) || name.startsWith("sharedindex.") || name.startsWith("BISECT_") || name.endsWith(".lock");
}

/**
 * Give a sanitized checkout an index again, read from HEAD's tree (`git
 * read-tree HEAD`: the working tree is not touched; changes the agent staged
 * become unstaged). For a checkout handed back to an agent with no host
 * checkout in between. Best effort: an unborn HEAD leaves no index, which git
 * reads as an empty one.
 */
export function rebuildIndexFromHead(repoDir: string): void {
  try {
    hostGit(repoDir, ["read-tree", "HEAD"], {
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
      // A partial clone must not go to the network for a missing tree here.
      extraEnv: { GIT_NO_LAZY_FETCH: "1" },
    });
  } catch {
    /* unborn HEAD or unreadable tree: no index */
  }
}

export function sanitizeAgentGitDir(repoDir: string, opts: SanitizeOptions = {}): SanitizeResult {
  // The checkout itself first: a symlinked `<workspace>/<repo>` would aim every
  // check below, and the host git after it, at whatever the link names.
  if (!isPlainDir(repoDir)) return { ok: false, reason: "the checkout is not a plain directory" };
  const gitDir = join(repoDir, ".git");
  if (!isPlainDir(gitDir)) return { ok: false, reason: ".git is not a plain directory" };
  const configPath = join(gitDir, "config");
  for (const p of ["config", "objects", "refs"]) {
    try {
      if (lstatSync(join(gitDir, p)).isSymbolicLink()) return { ok: false, reason: `.git/${p} is a symlink` };
    } catch { /* missing — handled below / by git */ }
  }
  if (lexists(join(gitDir, "commondir"))) return { ok: false, reason: ".git/commondir present" };
  // Files git reads in place: a link or FIFO there would be followed, or would
  // block the git child. (Git replaces them by rename, never writes through.)
  for (const name of ["HEAD", "index", "packed-refs", "shallow"]) {
    const st = lstatOrUndefined(join(gitDir, name));
    if (st && (!st.isFile() || st.nlink > 1)) return { ok: false, reason: `.git/${name} is not a regular file` };
  }
  // Git creates lock files, refs and loose objects INSIDE refs/ and objects/,
  // following any symlinked directory on the way: one anywhere is refused.
  for (const top of ["refs", "objects"]) {
    const bad = findLinkOrSpecial(join(gitDir, top), top);
    if (bad) return { ok: false, reason: bad };
  }
  for (const alt of ["alternates", "http-alternates"]) {
    // The harness never creates alternates (no `--reference` clones).
    if (lexists(join(gitDir, "objects", "info", alt))) return { ok: false, reason: `.git/objects/info/${alt} present` };
  }

  let existing: Array<[string, string]> = [];
  try {
    // Through agent-fs: a FIFO, device, hard link or oversize file at
    // .git/config is refused before it is opened for a blocking read.
    const text = readAgentText(repoDir, ".git/config", { maxBytes: MAX_GIT_CONFIG_BYTES });
    if (text !== undefined) existing = parseGitConfig(text);
  } catch (err: unknown) {
    if (err instanceof AgentFsError) return { ok: false, reason: `.git/config refused (${err.code})` };
    /* unreadable: rebuilt from the template */
  }
  const get = (k: string): string[] => existing.filter(([key]) => key === k).map(([, v]) => v);
  const first = (k: string): string | undefined => get(k)[0];

  const lines: string[] = ["[core]"];
  const fmt = first("core.repositoryformatversion");
  const objectFormat = first("extensions.objectformat");
  const keepObjectFormat = objectFormat === "sha1" || objectFormat === "sha256";
  const partial = first("extensions.partialclone") === "origin";
  const needsV1 = keepObjectFormat || partial || fmt === "1";
  lines.push(`\trepositoryformatversion = ${needsV1 ? "1" : "0"}`);
  const filemode = first("core.filemode");
  lines.push(`\tfilemode = ${filemode && BOOL.test(filemode) ? filemode.toLowerCase() : "true"}`);
  lines.push("\tbare = false");
  lines.push("\tlogallrefupdates = true");
  for (const k of ["ignorecase", "precomposeunicode", "symlinks"]) {
    const v = first(`core.${k}`);
    if (v && BOOL.test(v)) lines.push(`\t${k} = ${v.toLowerCase()}`);
  }
  if (keepObjectFormat || partial) {
    lines.push("[extensions]");
    if (keepObjectFormat) lines.push(`\tobjectformat = ${objectFormat}`);
    if (partial) lines.push("\tpartialclone = origin");
  }

  const known = opts.owner && opts.repo && SAFE_OWNER_REPO.test(opts.owner) && SAFE_OWNER_REPO.test(opts.repo);
  const hadOrigin = existing.some(([k]) => k.startsWith("remote.origin."));
  const writeOrigin = (opts.origin ?? "always") === "always" || hadOrigin;
  if (writeOrigin) {
    let url: string | undefined;
    if (known) url = `https://github.com/${opts.owner}/${opts.repo}.git`;
    else {
      const prior = first("remote.origin.url");
      if (prior && isSafeOriginUrl(prior, opts.allowFileOrigin === true)) url = prior;
    }
    const refspecs = get("remote.origin.fetch").filter(isSafeOriginRefspec);
    if (opts.baseBranch && SAFE_REF_NAME.test(opts.baseBranch)) {
      const baseSpec = `+refs/heads/${opts.baseBranch}:refs/remotes/origin/${opts.baseBranch}`;
      if (hadOrigin && !refspecs.includes(baseSpec)) refspecs.push(baseSpec);
    }
    if (url || refspecs.length) {
      lines.push('[remote "origin"]');
      if (url) lines.push(`\turl = ${url}`);
      for (const spec of [...new Set(refspecs)]) lines.push(`\tfetch = ${spec}`);
      if (first("remote.origin.tagopt") === "--no-tags") lines.push("\ttagopt = --no-tags");
      if (partial) {
        lines.push("\tpromisor = true");
        const filter = first("remote.origin.partialclonefilter");
        if (filter && /^(blob:none|tree:0|blob:limit=\d+[kmg]?)$/.test(filter)) {
          lines.push(`\tpartialclonefilter = ${filter}`);
        }
      }
    }
  }

  // Branch tracking, as clone wrote it.
  const branches = new Map<string, { remote?: string; merge?: string }>();
  for (const [key, value] of existing) {
    const m = key.match(/^branch\.(.+)\.(remote|merge)$/);
    if (!m || !SAFE_REF_NAME.test(m[1])) continue;
    const b = branches.get(m[1]) ?? {};
    if (m[2] === "remote" && value === "origin") b.remote = value;
    if (m[2] === "merge" && /^refs\/heads\//.test(value) && SAFE_REF_NAME.test(value.slice("refs/heads/".length))) {
      b.merge = value;
    }
    branches.set(m[1], b);
  }
  for (const [name, b] of branches) {
    if (!b.remote || !b.merge) continue;
    lines.push(`[branch "${name}"]`, `\tremote = ${b.remote}`, `\tmerge = ${b.merge}`);
  }

  // Replace, never edit in place: a rename swaps the directory entry.
  const tmp = join(gitDir, `config.lastlight-${process.pid}-${Date.now()}`);
  writeFileSync(tmp, lines.join("\n") + "\n", { mode: 0o644, flag: "wx" }); // O_EXCL: never through a planted link
  renameSync(tmp, configPath);
  rmSync(join(gitDir, "config.worktree"), { force: true });

  // Files git (re)writes or appends to by path: FETCH_HEAD and ORIG_HEAD are
  // transient and simply go; reflogs are kept, but only as regular,
  // singly-linked files in real directories.
  for (const name of ["FETCH_HEAD", "ORIG_HEAD"]) rmSync(join(gitDir, name), { force: true });
  scrubLogs(join(gitDir, "logs"));

  // The index and operation state: never read by host git (see the doc above).
  // removeAgentTree unlinks a link and empties a directory the agent locked.
  if (!opts.keepWorkState) {
    for (const name of readdirSync(gitDir)) {
      if (isAgentOperationState(name)) removeAgentTree(join(gitDir, name));
    }
  }

  // Hooks: an empty directory, whatever was there (a dir, a file, a symlink).
  removeAgentTree(join(gitDir, "hooks"));
  mkdirSync(join(gitDir, "hooks"));

  // info/: keep `exclude` (patterns only); drop `attributes` (names drivers).
  const info = join(gitDir, "info");
  if (lexists(info) && !isPlainDir(info)) rmSync(info, { recursive: true, force: true });
  mkdirSync(info, { recursive: true });
  rmSync(join(info, "attributes"), { force: true });
  // `exclude` is kept (patterns only), but only as a regular, singly-linked
  // file: a link, FIFO or hard link there would be followed by the next
  // `excludeFromGit`, so it goes.
  const exclude = join(info, "exclude");
  try {
    const st = lstatSync(exclude);
    if (!st.isFile() || st.nlink > 1) rmSync(exclude, { force: true });
  } catch { /* none */ }
  return { ok: true };
}
