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
import { rebuildIndexFromHead, sanitizeAgentGitDir } from "#src/sandbox/host-git.js";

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
    execFileSync("chmod", ["-R", "u+rwx", root]);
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

  /**
   * An index entry the agent staged that the next head does not have: a host
   * `reset --hard` that read the agent's index would unlink it by name. It sits
   * under `node_modules/`, which the refresh's `git clean` keeps, so the file
   * surviving shows the host never consumed the planted index.
   */
  function plantIndexAndOperationState(): string {
    const kept = join(repoDir, "node_modules", "kept.txt");
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    writeFileSync(kept, "dependency\n");
    git(repoDir, "add", "-f", "node_modules/kept.txt");
    const gitDir = join(repoDir, ".git");
    const head = git(repoDir, "rev-parse", "HEAD");
    for (const f of ["CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE", "index.lock"]) {
      writeFileSync(join(gitDir, f), `${head}\n`);
    }
    for (const d of ["sequencer", "rebase-merge", "rebase-apply"]) {
      mkdirSync(join(gitDir, d, "inner"), { recursive: true });
      writeFileSync(join(gitDir, d, "inner", "todo"), "pick x\n");
      execFileSync("chmod", ["500", join(gitDir, d)]);
    }
    return kept;
  }

  function expectNoOperationState(): void {
    const gitDir = join(repoDir, ".git");
    for (const f of ["CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE", "index.lock", "sequencer", "rebase-merge", "rebase-apply"]) {
      expect(existsSync(join(gitDir, f)), f).toBe(false);
    }
  }

  it("sanitizing deletes the agent's index and in-progress operation state; the index is rebuilt from HEAD's tree", () => {
    provision("run-1");
    plantIndexAndOperationState();
    expect(git(repoDir, "ls-files")).toContain("node_modules/kept.txt");

    expect(sanitizeAgentGitDir(repoDir, { owner: OWNER, repo: REPO })).toMatchObject({ ok: true });

    expectNoOperationState();
    expect(existsSync(join(repoDir, ".git", "index"))).toBe(false);
    rebuildIndexFromHead(repoDir);
    expect(git(repoDir, "ls-files").split("\n")).toEqual(git(repoDir, "ls-tree", "-r", "--name-only", "HEAD").split("\n"));
  });

  it("a different run's refresh never resets through the index the agent left", () => {
    provision("run-1");
    const kept = plantIndexAndOperationState();
    const head = advance("pr-head", "second-push");

    provision("run-2");

    expect(git(repoDir, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(kept, "utf-8")).toBe("dependency\n");
    expectNoOperationState();
    // Tracked as the new head says; the dependency the agent staged is untracked.
    expect(git(repoDir, "status", "--porcelain")).toBe("?? node_modules/");
  });

  it("the same run's preserve path keeps the working tree and rebuilds the index from HEAD", () => {
    provision("run-1");
    const kept = plantIndexAndOperationState();
    writeFileSync(join(repoDir, "README.md"), "edited in an earlier phase\n");

    provision("run-1");

    expect(readFileSync(kept, "utf-8")).toBe("dependency\n");
    expect(readFileSync(join(repoDir, "README.md"), "utf-8")).toBe("edited in an earlier phase\n");
    expectNoOperationState();
    expect(git(repoDir, "status", "--porcelain")).toBe("M README.md\n?? node_modules/");
  });

  it("keeps a shallow clone and its base refspec working after sanitizing", () => {
    // Two commits on the head and no base handling at provision time, so the
    // depth-1 clone really is shallow when it is sanitized.
    advance("pr-head", "pr-commit");
    prePopulateWorkspace(workDir, { owner: OWNER, repo: REPO, branch: "pr-head", token: TOKEN, runId: "run-1", shallow: true });
    expect(existsSync(join(repoDir, ".git", "shallow"))).toBe(true);
    const res = sanitizeAgentGitDir(repoDir, { owner: OWNER, repo: REPO, baseBranch: "main" });
    expect(res).toMatchObject({ ok: true });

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

  it("replaces planted FETCH_HEAD, ORIG_HEAD and reflog links instead of writing through them", () => {
    provision("run-1");
    const outside = join(root, "outside");
    mkdirSync(join(outside, "logs"), { recursive: true });
    for (const f of ["fetch-head", "orig-head", "head-log"]) writeFileSync(join(outside, f), "harness data\n");
    const gitDir = join(repoDir, ".git");
    for (const [name, target] of [["FETCH_HEAD", "fetch-head"], ["ORIG_HEAD", "orig-head"]] as const) {
      rmSync(join(gitDir, name), { force: true });
      symlinkSync(join(outside, target), join(gitDir, name));
    }
    rmSync(join(gitDir, "logs"), { recursive: true, force: true });
    mkdirSync(join(gitDir, "logs"));
    symlinkSync(join(outside, "head-log"), join(gitDir, "logs", "HEAD"));
    symlinkSync(join(outside, "logs"), join(gitDir, "logs", "refs"));
    const head = advance("pr-head", "second-push");

    provision("run-2");

    expect(git(repoDir, "rev-parse", "HEAD")).toBe(head);
    for (const f of ["fetch-head", "orig-head", "head-log"]) {
      expect(readFileSync(join(outside, f), "utf-8")).toBe("harness data\n");
    }
    expect(readdirSync(join(outside, "logs"))).toEqual([]);
    for (const p of ["FETCH_HEAD", "ORIG_HEAD", "logs/HEAD", "logs/refs"]) {
      expect(() => execFileSync("test", ["!", "-L", join(gitDir, p)])).not.toThrow();
    }
  });

  it("refuses (and re-clones) a .git whose refs/ or objects/ hold a symlink at any depth", () => {
    for (const plantAt of ["refs/lastlight", "refs/heads/nested/x", "objects/ab"]) {
      provision("run-1");
      const outside = join(root, `outside-${plantAt.replaceAll("/", "-")}`);
      mkdirSync(outside, { recursive: true });
      const at = join(repoDir, ".git", plantAt);
      mkdirSync(join(at, ".."), { recursive: true });
      rmSync(at, { recursive: true, force: true });
      symlinkSync(outside, at);
      expect(sanitizeAgentGitDir(repoDir, { owner: OWNER, repo: REPO }).ok).toBe(false);

      provision(`run-${plantAt}`);

      expect(readdirSync(outside)).toEqual([]);
      expect(() => execFileSync("test", ["!", "-L", at])).not.toThrow();
      expect(git(repoDir, "rev-parse", "HEAD")).toBe(git(seed, "rev-parse", "pr-head"));
    }
  });

  it("refuses a .git whose HEAD, index, packed-refs or shallow is not a regular file", () => {
    for (const name of ["HEAD", "index", "packed-refs", "shallow"]) {
      provision("run-1");
      const target = join(root, `target-${name}`);
      writeFileSync(target, "x\n");
      const p = join(repoDir, ".git", name);
      rmSync(p, { force: true });
      symlinkSync(target, p);
      expect(sanitizeAgentGitDir(repoDir, { owner: OWNER, repo: REPO })).toMatchObject({ ok: false });
      rmSync(p);
      execFileSync("mkfifo", [p]);
      expect(sanitizeAgentGitDir(repoDir, { owner: OWNER, repo: REPO })).toMatchObject({ ok: false });
      rmSync(repoDir, { recursive: true, force: true });
    }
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
