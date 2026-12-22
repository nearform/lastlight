import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { __prePopulateWorkspaceForTest as prePopulateWorkspaceRaw } from "#src/sandbox/index.js";

/**
 * Host git fetches and clones in workspace provisioning end their options with
 * `--`, so a branch or ref name is only ever a positional. A real git round
 * trip against a local bare origin (bound to the github.com URL through an
 * `insteadOf` in a throwaway global config, as base-freshness.test.ts does):
 * the proof is that the option-shaped name never ran as an option, read off a
 * marker file the option would have created.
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

describe.runIf(gitAvailable)("host fetches treat branch names as positionals", () => {
  let root: string;
  let origin: string;
  let workDir: string;
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL;

  const provision = (runId: string, branch: string, baseBranch?: string): void =>
    prePopulateWorkspaceRaw(
      workDir,
      { owner: OWNER, repo: REPO, branch, ...(baseBranch ? { baseBranch } : {}), token: "ghs_test_token", runId, shallow: false },
      `${workDir}.harness`,
    );

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ll-fetch-pos-"));
    origin = join(root, "origin.git");
    const seed = join(root, "seed");
    workDir = join(root, "work");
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
    const git = (...args: string[]) => execFileSync("git", ["-C", seed, ...args], { stdio: "pipe" });
    git("add", "-A");
    git("commit", "-q", "-m", "initial");
    git("branch", "pr-head");
    git("push", "-q", "origin", "main", "pr-head");
  });

  afterEach(() => {
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    delete process.env.LASTLIGHT_HOST_GIT_CONFIG_GLOBAL;
    rmSync(root, { recursive: true, force: true });
  });

  it("never reads an option-shaped head branch as an option on the reuse refresh", () => {
    provision("run-1", "pr-head");
    const marker = join(root, "marker-head");
    provision("run-2", `--upload-pack=touch ${marker}`);
    expect(existsSync(marker)).toBe(false);
  });

  it("never reads an option-shaped base branch as an option on the base fetch", () => {
    provision("run-1", "pr-head");
    const marker = join(root, "marker-base");
    provision("run-1", "pr-head", `--upload-pack=touch ${marker}`);
    expect(existsSync(marker)).toBe(false);
  });
});
