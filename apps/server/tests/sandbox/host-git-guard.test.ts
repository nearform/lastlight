import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, sep } from "path";

/**
 * Every host-side `git` the harness runs goes through `src/sandbox/host-git.ts`
 * (safe `-c` prefix, minimal environment, no system/global config), because
 * the trees it runs in are agent-written. This fails on any other
 * `exec*` / `spawn*` whose first argument is `"git"`, including calls split
 * across lines. `engine/github/git-auth.ts` is exempt: it writes the harness's
 * own opt-in global config and never runs inside a checkout.
 */
const SRC = join(__dirname, "..", "..", "src");
const ALLOWED = new Set(["sandbox/host-git.ts", "engine/github/git-auth.ts"]);
const RAW_GIT_CALL = /\b(?:exec|spawn)[A-Za-z]*\s*\(\s*(["'`])git\1/g;

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return tsFiles(p);
    return p.endsWith(".ts") ? [p] : [];
  });
}

function rawGitCalls(text: string): number {
  return [...text.matchAll(RAW_GIT_CALL)].length;
}

describe("host git guard", () => {
  it("the pattern catches single-line, multi-line and aliased calls", () => {
    expect(rawGitCalls(`execFileSync("git", ["status"])`)).toBe(1);
    expect(rawGitCalls(`execFileSync(\n      "git",\n      ["fetch"],\n    )`)).toBe(1);
    expect(rawGitCalls(`await exec('git', args)`)).toBe(1);
    expect(rawGitCalls(`spawnSync(\`git\`, [])`)).toBe(1);
    expect(rawGitCalls(`execFileSync("docker", ["git"])`)).toBe(0);
    expect(rawGitCalls(`hostGit(dir, ["git"])`)).toBe(0);
  });

  it("no source file outside host-git.ts and git-auth.ts runs git directly", () => {
    const offenders = tsFiles(SRC)
      .map((f) => ({ file: relative(SRC, f).split(sep).join("/"), n: rawGitCalls(readFileSync(f, "utf-8")) }))
      .filter(({ file, n }) => n > 0 && !ALLOWED.has(file))
      .map(({ file, n }) => `${file} (${n})`);
    expect(offenders).toEqual([]);
  });

  it("the exempt files still exist (a rename must update this guard)", () => {
    for (const f of ALLOWED) expect(statSync(join(SRC, f)).isFile()).toBe(true);
  });
});
