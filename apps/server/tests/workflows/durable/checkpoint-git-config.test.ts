/**
 * A checkpoint's working-tree reads never run a driver the checkout's
 * `.git/config` defines, even one written AFTER the sanitize (a sandbox
 * process still running can rewrite the file between the two). On real git:
 * the config gains `filter.x.clean` (and a textconv) right after the
 * sanitize, the working tree's `.gitattributes` names them for every file,
 * and the command must never run.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const late = vi.hoisted(() => ({ config: "" as string, dir: "" as string }));

vi.mock("#src/sandbox/host-git.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("#src/sandbox/host-git.js")>();
  return {
    ...real,
    sanitizeAgentGitDir: (...args: Parameters<typeof real.sanitizeAgentGitDir>) => {
      const res = real.sanitizeAgentGitDir(...args);
      // What a live sandbox process does the moment the sanitize returns.
      if (late.config && args[0] === late.dir) appendFileSync(join(args[0], ".git", "config"), late.config);
      return res;
    },
  };
});

const { takeCheckpoint } = await import("#src/workflows/durable/checkpoint.js");

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM ?? "/dev/null",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8" }).trimEnd();

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ll-cp-cfg-"));
});
afterEach(() => {
  late.config = "";
  late.dir = "";
  rmSync(root, { recursive: true, force: true });
});

describe("takeCheckpoint against a config rewritten after the sanitize", () => {
  it("runs no filter or textconv driver the checkout defines, and still snapshots the edits", async () => {
    const work = join(root, "work");
    mkdirSync(work);
    git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, "a.txt"), "a1\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "base");
    const base = git(work, "rev-parse", "HEAD");

    const ran = join(root, "ran");
    const driver = join(root, "driver.sh");
    writeFileSync(driver, `#!/bin/sh\ntouch "${ran}"\ncat\n`, { mode: 0o755 });
    writeFileSync(join(work, ".gitattributes"), "* filter=x diff=x\n");
    writeFileSync(join(work, "a.txt"), "a2 edited\n");
    writeFileSync(join(work, "new.txt"), "new\n");
    late.dir = work;
    late.config = `[filter "x"]\n\tclean = ${driver}\n\tsmudge = ${driver}\n\trequired = true\n[diff "x"]\n\ttextconv = ${driver}\n`;

    const cp = await takeCheckpoint(work, { id: "cp-1", baseCommit: base });

    expect(existsSync(ran)).toBe(false);
    // The snapshot holds the working tree as it is.
    expect(git(work, "show", `${cp.meta.snapshot}:a.txt`)).toBe("a2 edited");
    expect(git(work, "show", `${cp.meta.snapshot}:new.txt`)).toBe("new");
    expect(cp.meta.head).toBe(base);
  });
});
