/**
 * `sanitizeAgentGitDir` on a checkout a sandbox process may still be
 * changing: `.git` (or a directory in it) swapped for a link to another
 * repository's git directory after the checks. Every rewrite and removal goes
 * through the `.git` the sanitizer pinned, so the other directory is never
 * written or emptied; the sanitize either finishes in the pinned directory
 * (Linux, `/proc/self/fd`) or refuses.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setAgentFsRaceHookForTest } from "#src/sandbox/agent-fs.js";
import { sanitizeAgentGitDir } from "#src/sandbox/host-git.js";

let root: string;
let repoDir: string;
let other: string;

/** Another repository's git directory the harness can write: what must survive. */
function plantOther(): void {
  mkdirSync(join(other, "hooks"), { recursive: true });
  mkdirSync(join(other, "info"));
  mkdirSync(join(other, "logs", "refs"), { recursive: true });
  writeFileSync(join(other, "config"), "[core]\n\tother = true\n");
  writeFileSync(join(other, "hooks", "pre-commit"), "#!/bin/sh\n");
  writeFileSync(join(other, "info", "attributes"), "* -text\n");
  writeFileSync(join(other, "FETCH_HEAD"), "x\n");
  symlinkSync(join(other, "config"), join(other, "logs", "refs", "link"));
}

function expectOtherUntouched(): void {
  expect(readFileSync(join(other, "config"), "utf8")).toBe("[core]\n\tother = true\n");
  expect(readdirSync(join(other, "hooks"))).toEqual(["pre-commit"]);
  expect(readFileSync(join(other, "info", "attributes"), "utf8")).toBe("* -text\n");
  expect(readFileSync(join(other, "FETCH_HEAD"), "utf8")).toBe("x\n");
  expect(readdirSync(join(other, "logs", "refs"))).toEqual(["link"]);
  expect(readdirSync(other).sort()).toEqual(["FETCH_HEAD", "config", "hooks", "info", "logs"]);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ll-sanitize-live-")));
  repoDir = join(root, "repo");
  other = join(root, "other.git");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", "-b", "main", repoDir], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  writeFileSync(join(repoDir, ".git", "FETCH_HEAD"), "agent\n");
  writeFileSync(join(repoDir, ".git", "hooks", "post-checkout"), "#!/bin/sh\n");
  mkdirSync(join(repoDir, ".git", "logs", "refs"), { recursive: true });
  plantOther();
});
afterEach(() => {
  __setAgentFsRaceHookForTest(undefined);
  rmSync(root, { recursive: true, force: true });
});

/** Swap `dir` for a link to `target` the first time the harness reaches it. */
function swapOnce(dir: string, target: string): () => boolean {
  let swapped = false;
  __setAgentFsRaceHookForTest((p) => {
    if (swapped || p !== dir) return;
    swapped = true;
    renameSync(dir, `${dir}.moved`);
    symlinkSync(target, dir);
  });
  return () => swapped;
}

describe("sanitizeAgentGitDir while a sandbox process swaps directories", () => {
  it("never rewrites or removes in the directory `.git` was swapped for", () => {
    const swapped = swapOnce(join(repoDir, ".git"), other);
    const res = sanitizeAgentGitDir(repoDir, {});
    expect(swapped()).toBe(true);
    expectOtherUntouched();
    if (res.ok) {
      // Finished in the pinned directory: that one is sanitized.
      const moved = join(repoDir, ".git.moved");
      expect(readdirSync(join(moved, "hooks"))).toEqual([]);
      expect(readdirSync(moved)).not.toContain("FETCH_HEAD");
    }
  });

  it("never scrubs through a `.git/logs` directory swapped for a link", () => {
    const swapped = swapOnce(join(repoDir, ".git", "logs", "refs"), join(other, "logs", "refs"));
    sanitizeAgentGitDir(repoDir, {});
    expect(swapped()).toBe(true);
    expectOtherUntouched();
  });
});
