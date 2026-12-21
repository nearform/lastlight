/**
 * The bounds on what a PR head can make the compiler do: which tsconfigs and
 * files reach a snapshot, and how long the compiler child may live.
 */
import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armChildDeadline } from "../src/tsgo.js";
import { discoverTsgoTargets, MAX_TSCONFIG_BYTES, MAX_TSGO_OPEN_FILES } from "../src/tsgo-extractors.js";
import type { ChangedPath } from "../src/git.js";

function tree(): string {
  return mkdtempSync(join(tmpdir(), "tsgo-bounds-"));
}

const modified = (path: string): ChangedPath => ({ path, status: "modified" }) as ChangedPath;

describe("discoverTsgoTargets: bounded inputs", () => {
  it("never uses a tsconfig that is a symlink, or one over the byte cap", () => {
    const repo = tree();
    try {
      mkdirSync(join(repo, "a"));
      mkdirSync(join(repo, "b"));
      writeFileSync(join(repo, "real.json"), '{"include": ["**/*"]}');
      symlinkSync(join(repo, "real.json"), join(repo, "a", "tsconfig.json"));
      writeFileSync(join(repo, "b", "tsconfig.json"), `{"include": ["**/*"]} ${" ".repeat(MAX_TSCONFIG_BYTES)}`);
      writeFileSync(join(repo, "a", "x.ts"), "export const x = 1;\n");
      writeFileSync(join(repo, "b", "y.ts"), "export const y = 1;\n");
      const targets = discoverTsgoTargets({ repo, changed: [modified("a/x.ts"), modified("b/y.ts")] });
      expect(targets.tsConfigPaths).toEqual([]);
      expect(targets.orphans.sort()).toEqual(["a/x.ts", "b/y.ts"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("does not hand the compiler a changed path that is a symlink at head", () => {
    const repo = tree();
    try {
      symlinkSync("/dev/zero", join(repo, "z.ts"));
      writeFileSync(join(repo, "ok.ts"), "export const ok = 1;\n");
      const targets = discoverTsgoTargets({ repo, changed: [modified("z.ts"), modified("ok.ts")] });
      expect(targets.overBudget).toEqual(["z.ts"]);
      expect(targets.openFiles).toEqual([join(repo, "ok.ts")]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("opens at most MAX_TSGO_OPEN_FILES changed files and names the rest", () => {
    const repo = tree();
    try {
      const changed: ChangedPath[] = [];
      for (let i = 0; i < MAX_TSGO_OPEN_FILES + 5; i++) {
        writeFileSync(join(repo, `f${i}.ts`), "export {};\n");
        changed.push(modified(`f${i}.ts`));
      }
      const targets = discoverTsgoTargets({ repo, changed });
      expect(targets.openFiles).toHaveLength(MAX_TSGO_OPEN_FILES);
      expect(targets.overBudget).toHaveLength(5);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("armChildDeadline", () => {
  it("kills the child once its deadline passes", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
    armChildDeadline(child.pid!, 50);
    expect(await exited).toBe("SIGKILL");
  });
});
