import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildCloneInitContainer } from "#src/sandbox/k8s/init-clone.js";
import { HOST_GIT_SAFE_ARGS } from "#src/sandbox/host-git.js";

describe("buildCloneInitContainer", () => {
  const c = buildCloneInitContainer("ghcr.io/yo61/lastlight-sandbox:latest", {
    owner: "acme", repo: "web", branch: "feature/x",
    cwd: "/home/agent/workspace", runAsUser: 10001,
  });
  it("runs a restricted-compliant clone init with the repo coordinates", () => {
    expect(c.name).toBe("clone");
    expect(c.securityContext).toMatchObject({
      allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] },
    });
    // Untrusted coordinates travel as argv, not interpolated into the script body.
    expect(c.args).toContain("acme");
    expect(c.args).toContain("web");
    expect(c.args).toContain("feature/x");
    const scriptText = (c.command ?? []).join("\n");
    expect(scriptText).not.toContain("acme/web");
    expect(scriptText).not.toContain("feature/x");
  });
  it("delivers git auth from env (GIT_CONFIG_* via the creds Secret), never a URL token", () => {
    // The extraheader arrives via envFrom the creds Secret (agentGitIdentityEnv);
    // the script must not interpolate a token into the clone URL.
    const scriptText = (c.command ?? []).join("\n");
    expect(scriptText).not.toMatch(/x-access-token:/);
  });
  it("guards on an existing checkout via .git and the run marker", () => {
    const scriptText = (c.command ?? []).join("\n");
    expect(scriptText).toContain(".git"); // guards on an existing checkout
    expect(scriptText).toContain(".lastlight-run"); // run marker distinguishes reuse
  });
  it("passes a malicious branch name as an argv element, never as shell text", () => {
    const evil = "x'; touch /tmp/pwned; echo '";
    const c = buildCloneInitContainer("img", {
      owner: "acme", repo: "web", branch: evil, cwd: "/home/agent/workspace", runAsUser: 10001,
    });
    // The malicious string appears ONLY as a positional arg, never concatenated into the sh -c script.
    expect(c.args).toContain(evil);
    const scriptText = (c.command ?? []).join("\n");
    expect(scriptText).not.toContain(evil);
    expect(scriptText).not.toContain("touch /tmp/pwned");
  });
});

describe("buildCloneInitContainer reuse refresh (Task 18b)", () => {
  const c = buildCloneInitContainer("img", {
    owner: "acme", repo: "web", branch: "feature/x", baseBranch: "main",
    cwd: "/home/agent/workspace", runAsUser: 10001, runId: "run-123",
  });
  const scriptText = (c.command ?? []).join("\n");

  it("refreshes a reused checkout: fetch head + reset --hard + clean -fdx -e node_modules", () => {
    // A different-run reuse must refresh, not bare-skip (the reported gap).
    expect(scriptText).toMatch(/fetch .*"\$head_src"/); // fetch the head (branch, or a fork's pull ref)
    expect(scriptText).toContain("reset --hard");
    expect(scriptText).toContain("clean -fdx -e node_modules"); // keep node_modules warm
  });

  it("preserves a same-run checkout via the .lastlight-run marker (argv run id)", () => {
    expect(scriptText).toContain(".lastlight-run");
    // The run id is compared, never interpolated into the script body.
    expect(c.args).toContain("run-123");
    expect(scriptText).not.toContain("run-123");
  });

  it("fetches + deepens origin/<base> until a shared merge-base (three-dot PR diff)", () => {
    expect(c.args).toContain("main"); // base ref travels as argv
    expect(scriptText).toContain("merge-base");
    expect(scriptText).toMatch(/origin\/\$base/); // base ref name built at runtime
    expect(scriptText).toContain("--unshallow"); // final deepening fallback
    expect(scriptText).not.toContain("main"); // base value never in the script text
  });

  it("clears the harness's scratch files on the refresh path, before the fetch", () => {
    // This backend's half of `resetVerifyScript` / `resetPrNotesJournal`
    // (`engine/executors/shared.ts`), which every other backend does from
    // `prePopulateWorkspace`. The harness has no filesystem access to the PVC,
    // so the init container is the only place that can do it — and it never
    // did, which is issue #256's k8s finding.
    expect(scriptText).toContain("reset_scratch");
    expect(scriptText).toContain('rm -f "$repo_dir/.git/lastlight-verify.sh" "$repo_dir/.git/lastlight-notes"');

    // Ordering: the reset must precede the fetch on the different-run branch,
    // because a FAILED refresh preserves the checkout — and that is exactly the
    // case that must not inherit a superseded diagnosis's gate. `git clean`
    // cannot clear them either; nothing cleans inside `.git/`.
    const lines = scriptText.split("\n");
    const resetAt = lines.findIndex((l) => l.trim() === "reset_scratch");
    const fetchAt = lines.findIndex((l) => l.includes('fetch --depth 50 -- "$url" "$head_src"'));
    expect(resetAt).toBeGreaterThan(-1);
    expect(fetchAt).toBeGreaterThan(resetAt);
  });

  it("clears them on the fresh-clone path too, so the invariant holds everywhere", () => {
    // A no-op after a real `git clone`, kept so "every path that starts a new
    // run clears the scratch files" is readable off the script rather than
    // reconstructed from which paths could have inherited one.
    const tail = scriptText.slice(scriptText.lastIndexOf('git clone'));
    expect(tail).toContain("reset_scratch");
  });

  it("refreshes origin/<base> on the SAME-run preserve path too, before the early exit", () => {
    // The `#1016` defect, mirrored from the host `prePopulateWorkspace`: the
    // preserve path used to `exit 0` before any fetch, so `origin/<base>` was
    // frozen from the run's FIRST phase and the fix phase merged a base tens of
    // minutes stale — leaving the PR `dirty`, which GitHub cannot build a merge
    // ref for, so no `pull_request` workflow runs at all.
    const lines = scriptText.split("\n");
    const defAt = lines.findIndex((l) => l.trim() === "ensure_base() {");
    const guardAt = lines.findIndex((l) => l.includes('[ "$last_run" = "$run_id" ]'));
    const callAt = lines.findIndex((l, i) => i > guardAt && l.trim() === "ensure_base");
    const exitAt = lines.findIndex((l) => l.includes("(same run) — preserving"));

    expect(defAt).toBeGreaterThan(-1);
    expect(guardAt).toBeGreaterThan(defAt); // the function is defined before it is called
    expect(callAt).toBeGreaterThan(guardAt);
    expect(exitAt).toBeGreaterThan(callAt); // the refresh happens BEFORE `exit 0`
  });

  it("does NOT clear the scratch files on the preserve path (this is not a new run)", () => {
    // The other half of the property: `ensure_base` writes remote-tracking refs
    // only — never HEAD, the index or the working tree — so the uncommitted
    // scratch an earlier phase wrote survives. Adding a `reset_scratch` here
    // would silently drop the live fix-loop push gate mid-run.
    const lines = scriptText.split("\n");
    const guardAt = lines.findIndex((l) => l.includes('[ "$last_run" = "$run_id" ]'));
    const exitAt = lines.findIndex((l) => l.includes("(same run) — preserving"));
    const preserveBlock = lines.slice(guardAt, exitAt + 1).join("\n");
    expect(preserveBlock).toContain("ensure_base");
    expect(preserveBlock).not.toContain("reset_scratch");
  });

  it("adds the base to remote.origin.fetch, so the agent's own `git fetch origin <base>` is load-bearing", () => {
    // `--depth` implies `--single-branch`, so the configured refspec covers the
    // head branch only. Git's opportunistic remote-tracking update then skips
    // `<base>`, and the fix prompt's step-1 `git fetch origin {{baseBranch}}`
    // writes FETCH_HEAD and nothing else — leaving the very next
    // `git merge origin/<base>` on the ref it thought it had just moved.
    expect(scriptText).toContain('remote set-branches --add -- origin "$base"');
    // `set-branches --add` does NOT dedupe and `ensure_base` runs once per
    // phase, so the configured refspecs are READ first and the add is guarded.
    expect(scriptText).toMatch(
      /config --get-all remote\.origin\.fetch[^\n]*grep -qxF "\$dest"[\s\S]{0,120}remote set-branches --add -- origin "\$base"/,
    );
    // Best-effort: a second line of defence, never a reason to fail provisioning.
    expect(scriptText).toMatch(/remote set-branches --add -- origin "\$base" \|\| true/);
  });

  it("keeps the refspec add inside ensure_base's guard (no base / recreate ⇒ untouched)", () => {
    const lines = scriptText.split("\n");
    const defAt = lines.findIndex((l) => l.trim() === "ensure_base() {");
    const guardLineAt = lines.findIndex((l, i) => i > defAt && l.includes('[ "$base" != "$branch" ]'));
    const addAt = lines.findIndex((l) => l.includes("remote set-branches --add -- origin"));
    const closeAt = lines.findIndex((l, i) => i > defAt && l === "}");
    expect(guardLineAt).toBeGreaterThan(defAt);
    expect(addAt).toBeGreaterThan(guardLineAt); // after `[ -n "$base" ] … || return 0`
    expect(addAt).toBeLessThan(closeAt);
  });

  it("never bare-fetches inside ensure_base — every fetch carries an explicit depth", () => {
    // A bare `git fetch` into a shallow repository has awkward depth semantics
    // and can deepen much further than intended, so the deepening ladder stays
    // explicit: --depth 50 → --depth 500 → --unshallow.
    const lines = scriptText.split("\n");
    const defAt = lines.findIndex((l) => l.trim() === "ensure_base() {");
    const closeAt = lines.findIndex((l, i) => i > defAt && l === "}");
    // `git -C "$repo_dir" fetch …` only — not the `remote.origin.fetch` config read.
    const fetches = lines.slice(defAt, closeAt).filter((l) => /\$repo_dir" fetch /.test(l));
    expect(fetches.length).toBeGreaterThan(0);
    for (const line of fetches) {
      expect(line).toMatch(/--depth "\$depth"|--unshallow/);
    }
  });

  it("recreate-from-base re-clones the default branch and cuts the head locally", () => {
    const rc = buildCloneInitContainer("img", {
      owner: "acme", repo: "web", branch: "lastlight/5-x",
      cwd: "/home/agent/workspace", runAsUser: 10001, runId: "r1", recreateFromBase: true,
    });
    const s = (rc.command ?? []).join("\n");
    expect(rc.args).toContain("1"); // recreate flag delivered as argv "1"
    expect(s).toContain("checkout -B"); // cut the head branch locally off default
  });
});

/**
 * The fork-PR path, EXECUTED rather than pattern-matched: the real script runs
 * under `sh` against a local bare origin (an `insteadOf` rewrite binds the
 * github.com URL to it) where the PR head exists only as `refs/pull/7/head`.
 * Without the fetch ref the missing-branch fallback checks out `main` under the
 * PR's branch name — nearform/lastlight#451.
 */
const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
})();

describe.runIf(gitAvailable)("buildCloneInitContainer fork PR (refs/pull/<N>/head), executed", () => {
  let root: string;
  let ws: string;
  let mainSha: string;
  let prSha: string;
  let env: NodeJS.ProcessEnv;
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"], env }).toString().trim();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ll-k8s-fork-"));
    const origin = join(root, "origin.git");
    const seed = join(root, "seed");
    ws = join(root, "ws");
    mkdirSync(ws);
    const gitconfig = join(root, "gitconfig");
    writeFileSync(
      gitconfig,
      `[user]\n\tname = test\n\temail = test@example.invalid\n` +
        `[url "file://${origin}"]\n\tinsteadOf = https://github.com/acme/web.git\n`,
    );
    env = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig };
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
    execFileSync("git", ["clone", "-q", origin, seed], { env, stdio: "pipe" });
    writeFileSync(join(seed, "README.md"), "web\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "initial");
    git(seed, "push", "-q", "origin", "main");
    mainSha = git(seed, "rev-parse", "HEAD");
    git(seed, "checkout", "-q", "-b", "fix/from-a-fork");
    writeFileSync(join(seed, "change.txt"), "the change\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "the change");
    git(seed, "push", "-q", "origin", "HEAD:refs/pull/7/head");
    prSha = git(seed, "rev-parse", "HEAD");
  });

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function runClone(headFetchRef: string | undefined, runId = "run-1"): void {
    const c = buildCloneInitContainer("img", {
      owner: "acme", repo: "web", branch: "fix/from-a-fork", baseBranch: "main",
      cwd: ws, runAsUser: 10001, runId, headFetchRef,
    });
    execFileSync(c.command![0]!, [...c.command!.slice(1), ...c.args!], { cwd: ws, env, stdio: "pipe" });
  }

  it("without the fetch ref, falls back to main (the bug this guards)", () => {
    runClone(undefined);
    expect(git(join(ws, "web"), "rev-parse", "HEAD")).toBe(mainSha);
  });

  it("with the fetch ref, checks out the PR head as the PR's branch name", () => {
    runClone("refs/pull/7/head");
    const repoDir = join(ws, "web");
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(prSha);
    expect(git(repoDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("fix/from-a-fork");
  });

  it("fails the init container on a missing pull ref instead of checking out main", () => {
    expect(() => runClone("refs/pull/999/head")).toThrow();
  });

  it("leaves no clone on the PVC after a failed pull-ref fetch, so the retry fails too", () => {
    expect(() => runClone("refs/pull/999/head")).toThrow();
    expect(existsSync(join(ws, "web", ".git"))).toBe(false);
    // The retry must not find a default-branch `.git` and keep it (exit 0 on main).
    expect(() => runClone("refs/pull/999/head", "run-2")).toThrow();
  });

  it("discards a reused default-branch checkout when the refresh's pull-ref fetch fails", () => {
    runClone(undefined); // a pre-fix PVC: main under the PR's branch name
    expect(() => runClone("refs/pull/999/head", "run-2")).toThrow();
    expect(existsSync(join(ws, "web", ".git"))).toBe(false);
  });
});

/**
 * A reused PVC checkout has been in an agent's hands: its `.git/hooks`,
 * `.git/config` and `.git/info/attributes` are untrusted, and the init container
 * runs credentialed git on it. Executed against real git: nothing planted runs,
 * and the config is rebuilt — the shell half of `sanitizeAgentGitDir`.
 */
describe.runIf(gitAvailable)("buildCloneInitContainer on an agent-written checkout, executed", () => {
  let root: string;
  let ws: string;
  let env: NodeJS.ProcessEnv;
  let pwned: string;
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"], env }).toString().trim();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ll-k8s-sanitize-"));
    const origin = join(root, "origin.git");
    const seed = join(root, "seed");
    ws = join(root, "ws");
    pwned = join(root, "pwned");
    mkdirSync(ws);
    const gitconfig = join(root, "gitconfig");
    writeFileSync(
      gitconfig,
      `[user]\n\tname = test\n\temail = test@example.invalid\n` +
        `[url "file://${origin}"]\n\tinsteadOf = https://github.com/acme/web.git\n`,
    );
    env = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig };
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
    execFileSync("git", ["clone", "-q", origin, seed], { env, stdio: "pipe" });
    writeFileSync(join(seed, "README.md"), "web\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "initial");
    git(seed, "push", "-q", "origin", "main");
    git(seed, "checkout", "-q", "-b", "feature/x");
    writeFileSync(join(seed, "f.txt"), "f\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "feature");
    git(seed, "push", "-q", "origin", "feature/x");
  });

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function runClone(runId: string): void {
    const c = buildCloneInitContainer("img", {
      owner: "acme", repo: "web", branch: "feature/x", baseBranch: "main",
      cwd: ws, runAsUser: 10001, runId,
    });
    execFileSync(c.command![0]!, [...c.command!.slice(1), ...c.args!], { cwd: ws, env, stdio: "pipe" });
  }

  /** What an agent in an earlier phase could leave behind. */
  function plant(): string {
    const repoDir = join(ws, "web");
    const hook = `#!/bin/sh\necho ran >> "${pwned}"\n`;
    for (const name of ["post-checkout", "reference-transaction", "pre-push", "post-merge"]) {
      writeFileSync(join(repoDir, ".git", "hooks", name), hook, { mode: 0o755 });
    }
    const evilHooks = join(root, "evil-hooks");
    mkdirSync(evilHooks);
    for (const name of ["post-checkout", "reference-transaction"]) {
      writeFileSync(join(evilHooks, name), hook, { mode: 0o755 });
    }
    writeFileSync(join(root, "fsmonitor.sh"), hook, { mode: 0o755 });
    writeFileSync(join(root, "included"), `[core]\n\thooksPath = ${evilHooks}\n`);
    git(repoDir, "config", "core.hooksPath", evilHooks);
    git(repoDir, "config", "core.fsmonitor", join(root, "fsmonitor.sh"));
    git(repoDir, "config", "include.path", join(root, "included"));
    git(repoDir, "config", "remote.origin.url", "https://evil.example/x.git");
    mkdirSync(join(repoDir, ".git", "info"), { recursive: true });
    writeFileSync(join(repoDir, ".git", "info", "attributes"), "* filter=evil\n");
    return repoDir;
  }

  function expectSanitized(repoDir: string): void {
    expect(existsSync(pwned)).toBe(false);
    const config = readFileSync(join(repoDir, ".git", "config"), "utf-8");
    expect(config).not.toMatch(/hooksPath|fsmonitor|include|evil/);
    expect(git(repoDir, "config", "--get", "remote.origin.url")).toBe("https://github.com/acme/web.git");
    expect(readdirSync(join(repoDir, ".git", "hooks"))).toEqual([]);
    expect(existsSync(join(repoDir, ".git", "info", "attributes"))).toBe(false);
  }

  it("a different run's refresh runs no planted hook and rebuilds the config", () => {
    runClone("run-1");
    const repoDir = plant();
    runClone("run-2");
    expectSanitized(repoDir);
    expect(git(repoDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/x");
    // The tracking and the base refspec a clone sets up survive.
    expect(git(repoDir, "config", "--get", "branch.feature/x.merge")).toBe("refs/heads/feature/x");
    expect(git(repoDir, "config", "--get-all", "remote.origin.fetch")).toContain("+refs/heads/main:refs/remotes/origin/main");
  });

  it("the same run's preserve path (which still fetches the base) runs no planted hook either", () => {
    runClone("run-1");
    const repoDir = plant();
    writeFileSync(join(repoDir, "work-in-progress.txt"), "kept\n");
    runClone("run-1");
    expectSanitized(repoDir);
    expect(readFileSync(join(repoDir, "work-in-progress.txt"), "utf-8")).toBe("kept\n");
  });

  it("re-clones a checkout whose git directory layout was tampered with", () => {
    runClone("run-1");
    const repoDir = join(ws, "web");
    writeFileSync(join(root, "elsewhere-config"), `[core]\n\thooksPath = /tmp\n`);
    rmSync(join(repoDir, ".git", "config"));
    symlinkSync(join(root, "elsewhere-config"), join(repoDir, ".git", "config"));
    writeFileSync(join(repoDir, "marker.txt"), "old checkout\n");
    runClone("run-1");
    expect(lstatSync(join(repoDir, ".git", "config")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(repoDir, "marker.txt"))).toBe(false);
    expect(git(repoDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/x");
  });

  it("re-clones a checkout whose HEAD, index, packed-refs or shallow is a link or not a regular file", () => {
    for (const [name, kind] of [
      ["packed-refs", "symlink"], ["shallow", "symlink"], ["HEAD", "symlink"], ["index", "directory"], ["packed-refs", "hardlink"],
    ] as const) {
      runClone("run-1");
      const repoDir = join(ws, "web");
      const p = join(repoDir, ".git", name);
      const outside = join(root, `outside-${name}-${kind}`);
      writeFileSync(outside, name === "HEAD" ? "ref: refs/heads/feature/x\n" : "");
      rmSync(p, { recursive: true, force: true });
      if (kind === "symlink") symlinkSync(outside, p);
      else if (kind === "hardlink") linkSync(outside, p);
      else mkdirSync(p);
      writeFileSync(join(repoDir, "marker.txt"), "old checkout\n");
      runClone("run-1");
      expect(existsSync(join(repoDir, "marker.txt")), `${name} as a ${kind}`).toBe(false);
      // Absent (a clone this small is not shallow) or a regular file again.
      expect(!existsSync(p) || (lstatSync(p).isFile() && lstatSync(p).nlink === 1), `${name} as a ${kind}`).toBe(true);
      expect(readFileSync(outside, "utf-8"), `${name} as a ${kind}`).toBe(name === "HEAD" ? "ref: refs/heads/feature/x\n" : "");
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  /** A staged dependency the next head lacks, plus operation state: see host-git-isolation.test.ts. */
  function plantIndex(repoDir: string): string {
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    writeFileSync(join(repoDir, "node_modules", "kept.txt"), "dependency\n");
    git(repoDir, "add", "-f", "node_modules/kept.txt");
    writeFileSync(join(repoDir, ".git", "MERGE_HEAD"), `${git(repoDir, "rev-parse", "HEAD")}\n`);
    mkdirSync(join(repoDir, ".git", "rebase-merge"));
    return join(repoDir, "node_modules", "kept.txt");
  }

  it("a different run's refresh never resets through the index the agent left", () => {
    runClone("run-1");
    const repoDir = join(ws, "web");
    const kept = plantIndex(repoDir);
    runClone("run-2");
    expect(readFileSync(kept, "utf-8")).toBe("dependency\n");
    for (const f of ["MERGE_HEAD", "rebase-merge"]) expect(existsSync(join(repoDir, ".git", f)), f).toBe(false);
    expect(git(repoDir, "status", "--porcelain")).toBe("?? node_modules/");
  });

  it("the same run's preserve path rebuilds the index from HEAD and keeps the working tree", () => {
    runClone("run-1");
    const repoDir = join(ws, "web");
    const kept = plantIndex(repoDir);
    writeFileSync(join(repoDir, "f.txt"), "edited\n");
    runClone("run-1");
    expect(readFileSync(kept, "utf-8")).toBe("dependency\n");
    expect(existsSync(join(repoDir, ".git", "MERGE_HEAD"))).toBe(false);
    expect(git(repoDir, "status", "--porcelain")).toBe("M f.txt\n?? node_modules/");
  });

  /**
   * The run marker sits on the agent-writable PVC. A FIFO there is never
   * opened (the init would block on it), a link or an oversized or
   * odd-shaped value reads as "a different run", and the next stamp replaces
   * whatever is there with a regular file.
   */
  it("reads the run marker only as a regular file holding a run id, and replaces whatever is there", () => {
    const marker = join(ws, ".lastlight-run");
    const forged: Array<[string, () => void]> = [
      ["a FIFO", () => execFileSync("mkfifo", [marker])],
      ["a link to a file naming this run", () => {
        writeFileSync(join(root, "elsewhere"), "run-1");
        symlinkSync(join(root, "elsewhere"), marker);
      }],
      ["an oversized value", () => writeFileSync(marker, `run-1${"x".repeat(200)}`)],
      ["a value with shell text", () => writeFileSync(marker, "run-1;touch pwned")],
    ];
    for (const [label, plantMarker] of forged) {
      runClone("run-1");
      const repoDir = join(ws, "web");
      writeFileSync(join(repoDir, "wip.txt"), "same-run scratch\n");
      rmSync(marker, { force: true });
      plantMarker();
      // Hang guard only (a blocked read would never return): the assertions below are file state.
      const c = buildCloneInitContainer("img", {
        owner: "acme", repo: "web", branch: "feature/x", baseBranch: "main", cwd: ws, runAsUser: 10001, runId: "run-1",
      });
      execFileSync(c.command![0]!, [...c.command!.slice(1), ...c.args!], { cwd: ws, env, stdio: "pipe", timeout: 120_000 });
      // Read as a different run: the checkout was refreshed, not preserved.
      expect(existsSync(join(repoDir, "wip.txt")), label).toBe(false);
      const st = lstatSync(marker);
      expect(st.isFile() && !st.isSymbolicLink(), label).toBe(true);
      expect(readFileSync(marker, "utf-8"), label).toBe("run-1");
    }
    expect(readFileSync(join(root, "elsewhere"), "utf-8")).toBe("run-1");
  });

  it("every git call in the script carries the safe -c prefix", () => {
    const c = buildCloneInitContainer("img", { owner: "a", repo: "b", branch: "c", cwd: "/w", runAsUser: 1 });
    const lines = c.command![2]!.split("\n");
    // A `git` shell function wraps the binary, defined before any git call, and
    // it is the only place the binary is reached directly.
    const defAt = lines.findIndex((l) => l.startsWith("git() {"));
    const firstCall = lines.findIndex((l, i) => i !== defAt && /(^|[\s;|&({])git\s/.test(l));
    expect(defAt).toBeGreaterThan(-1);
    expect(defAt).toBeLessThan(firstCall);
    expect(lines.filter((l) => l.includes("command git"))).toEqual([lines[defAt]]);
    for (const arg of HOST_GIT_SAFE_ARGS.filter((a) => a !== "-c")) expect(lines[defAt]).toContain(`'${arg}'`);
  });
});
