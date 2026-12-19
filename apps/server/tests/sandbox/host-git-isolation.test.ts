import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { execFileSync } from "child_process";
import { createServer, type Server } from "http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { __prePopulateWorkspaceForTest as prePopulateWorkspaceRaw } from "#src/sandbox/index.js";

/** The workspace's harness-only state dir sits beside it, never inside it. */
const harnessOf = (workDir: string): string => `${workDir}.harness`;
const prePopulateWorkspace = (workDir: string, pre: Parameters<typeof prePopulateWorkspaceRaw>[1]): void =>
  prePopulateWorkspaceRaw(workDir, pre, harnessOf(workDir));
import { sanitizeAgentGitDir } from "#src/sandbox/host-git.js";

/**
 * Host-side git on a REUSED workspace must treat the checkout's `.git/` as
 * untrusted: the agent of an earlier run could write it. On real git, against
 * a local bare origin (the github.com URL is bound to it through the host git
 * global config the harness itself controls, `LASTLIGHT_HOST_GIT_CONFIG_GLOBAL`):
 * a planted hook, fsmonitor, credential helper and `insteadOf` redirect must
 * do nothing when the next run provisions.
 *
 * Proofs are files and request counts, never timing.
 */
const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
})();

const OWNER = "acme";
const REPO = "widget";
const TOKEN = "ghs_test_token";

describe.runIf(gitAvailable)("host git on a reused workspace ignores what the agent planted in .git/", () => {
  let root: string;
  let origin: string;
  let seed: string;
  let workDir: string;
  let repoDir: string;
  let markers: string;
  let bait: Server;
  let baitRequests: string[];
  let baitUrl: string;
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

  function advance(branch: string, message: string): string {
    git(seed, "checkout", "-q", branch);
    writeFileSync(join(seed, `${message}.txt`), `${message}\n`);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", message);
    git(seed, "push", "-q", "origin", branch);
    return git(seed, "rev-parse", "HEAD");
  }

  function provision(runId: string, opts: { shallow?: boolean } = {}): void {
    prePopulateWorkspace(workDir, {
      owner: OWNER, repo: REPO, branch: "pr-head", baseBranch: "main",
      token: TOKEN, runId, shallow: opts.shallow ?? true,
    });
  }

  /** A script that leaves `markers/<name>` behind if anything ever runs it. */
  function markerScript(name: string): string {
    const p = join(root, `${name}.sh`);
    writeFileSync(p, `#!/bin/sh\ntouch "${join(markers, name)}"\ncat >/dev/null 2>&1\nexit 0\n`, { mode: 0o755 });
    return p;
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "ll-host-git-"));
    origin = join(root, "origin.git");
    seed = join(root, "seed");
    workDir = join(root, "sandboxes", "task");
    repoDir = join(workDir, REPO);
    markers = join(root, "markers");
    mkdirSync(markers);
    mkdirSync(workDir, { recursive: true });

    baitRequests = [];
    bait = createServer((req, res) => {
      baitRequests.push(`${req.method} ${req.url} auth=${req.headers.authorization ? "yes" : "no"}`);
      res.statusCode = 401;
      res.setHeader("WWW-Authenticate", 'Basic realm="bait"');
      res.end();
    });
    await new Promise<void>((r) => bait.listen(0, "127.0.0.1", () => r()));
    const addr = bait.address();
    if (!addr || typeof addr === "string") throw new Error("bait server has no port");
    baitUrl = `http://127.0.0.1:${addr.port}/`;

    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { stdio: "pipe" });
    const gitconfig = join(root, "gitconfig");
    writeFileSync(
      gitconfig,
      `[user]\n\tname = test\n\temail = test@example.invalid\n` +
      `[url "file://${origin}"]\n\tinsteadOf = https://github.com/${OWNER}/${REPO}.git\n`,
    );
    process.env.GIT_CONFIG_GLOBAL = gitconfig;
    process.env.LASTLIGHT_HOST_GIT_CONFIG_GLOBAL = gitconfig;

    execFileSync("git", ["clone", "-q", origin, seed], { stdio: "pipe" });
    writeFileSync(join(seed, "README.md"), "widget\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "initial");
    git(seed, "branch", "pr-head");
    git(seed, "push", "-q", "origin", "main", "pr-head");
  });

  afterEach(async () => {
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    delete process.env.LASTLIGHT_HOST_GIT_CONFIG_GLOBAL;
    await new Promise<void>((r) => bait.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  });

  /** Everything an agent with write access to the checkout could leave behind. */
  function plant(): void {
    const hooks = join(repoDir, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    for (const hook of ["post-checkout", "pre-auto-gc", "reference-transaction", "post-merge"]) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch "${join(markers, `hook-${hook}`)}"\n`, { mode: 0o755 });
    }
    git(repoDir, "config", "core.fsmonitor", markerScript("fsmonitor"));
    git(repoDir, "config", "credential.helper", `!${markerScript("credential")}`);
    // Same length as the trusted rewrite, so (without sanitizing) the
    // repository's entry — read after the global one — would win.
    git(repoDir, "config", `url.${baitUrl}${OWNER}/${REPO}.git.insteadOf`, `https://github.com/${OWNER}/${REPO}.git`);
    git(repoDir, "config", `url.${baitUrl}.insteadOf`, "https://github.com/");
    git(repoDir, "config", "filter.evil.clean", markerScript("filter-clean"));
    git(repoDir, "config", "filter.evil.smudge", markerScript("filter-smudge"));
    writeFileSync(join(repoDir, ".git", "info", "attributes"), "* filter=evil\n");
  }

  it("a different run's refresh runs no planted hook, fsmonitor, helper or filter, and never contacts the bait", () => {
    provision("run-1");
    plant();
    const head = advance("pr-head", "second-push");

    provision("run-2");

    expect(readdirSync(markers)).toEqual([]);
    expect(baitRequests).toEqual([]);
    // The refresh itself worked against the real origin.
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(harnessOf(workDir), "run"), "utf-8")).toBe("run-2");
    const config = readFileSync(join(repoDir, ".git", "config"), "utf-8");
    expect(config).not.toMatch(/insteadof|fsmonitor|credential|filter/i);
    expect(readdirSync(join(repoDir, ".git", "hooks"))).toEqual([]);
    expect(existsSync(join(repoDir, ".git", "info", "attributes"))).toBe(false);
  });

  it("the same run's base refresh is just as safe", () => {
    provision("run-1");
    plant();
    const base = advance("main", "base-moved");

    provision("run-1");

    expect(readdirSync(markers)).toEqual([]);
    expect(baitRequests).toEqual([]);
    expect(git(repoDir, "rev-parse", "origin/main")).toBe(base);
  });

  it("keeps a shallow clone and its base refspec working after sanitizing", () => {
    // Two commits on the head and no base handling at provision time, so the
    // depth-1 clone really is shallow when it is sanitized.
    advance("pr-head", "pr-commit");
    prePopulateWorkspace(workDir, { owner: OWNER, repo: REPO, branch: "pr-head", token: TOKEN, runId: "run-1", shallow: true });
    expect(existsSync(join(repoDir, ".git", "shallow"))).toBe(true);
    const res = sanitizeAgentGitDir(repoDir, { owner: OWNER, repo: REPO, baseBranch: "main" });
    expect(res).toEqual({ ok: true });

    expect(existsSync(join(repoDir, ".git", "shallow"))).toBe(true);
    expect(git(repoDir, "config", "--get-all", "remote.origin.fetch").split("\n"))
      .toContain("+refs/heads/main:refs/remotes/origin/main");
    expect(git(repoDir, "config", "remote.origin.url")).toBe(`https://github.com/${OWNER}/${REPO}.git`);
    // The agent's own fetch and the merge-base the review diff needs both still work.
    const base = advance("main", "after-sanitize");
    git(repoDir, "fetch", "-q", "origin", "main");
    expect(git(repoDir, "rev-parse", "origin/main")).toBe(base);
    // The harness's own base refresh (a later phase of the run) still deepens
    // the sanitized shallow clone to a merge-base.
    provision("run-1");
    expect(git(repoDir, "merge-base", "origin/main", "HEAD")).toMatch(/^[0-9a-f]{40}$/);
    expect(git(repoDir, "status", "--porcelain")).toBe("");
  });

  it("re-clones when .git is a pointer file instead of a directory", () => {
    provision("run-1");
    const elsewhere = join(root, "elsewhere-gitdir");
    execFileSync("mv", [join(repoDir, ".git"), elsewhere]);
    writeFileSync(join(repoDir, ".git"), `gitdir: ${elsewhere}\n`);
    writeFileSync(join(elsewhere, "hooks", "post-checkout"), `#!/bin/sh\ntouch "${join(markers, "pointer-hook")}"\n`, { mode: 0o755 });

    provision("run-2");

    expect(readdirSync(markers)).toEqual([]);
    // A fresh clone: a real directory again, on the PR head.
    expect(execFileSync("test", ["-d", join(repoDir, ".git")]).toString()).toBe("");
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(git(seed, "rev-parse", "pr-head"));
  });

  it("re-clones when .git/config is a symlink", () => {
    provision("run-1");
    const target = join(root, "evil-config");
    writeFileSync(target, readFileSync(join(repoDir, ".git", "config"), "utf-8"));
    rmSync(join(repoDir, ".git", "config"));
    symlinkSync(target, join(repoDir, ".git", "config"));

    provision("run-2");

    expect(() => execFileSync("test", ["-L", join(repoDir, ".git", "config")])).toThrow();
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(git(seed, "rev-parse", "pr-head"));
  });
});
