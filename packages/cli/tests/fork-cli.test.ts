import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { bundledCoreRoot, fork, readForkedFrom, resolveForkTarget, rewriteForFork } from "../src/fork-cli.js";

/** A slice of core's `workflow-assets.json`: the prompts and skills each built-in declares. */
const WORKFLOW_ASSETS = {
  build: {
    prompts: ["prompts/architect.md", "prompts/fix.md", "prompts/re-reviewer.md", "prompts/reviewer.md"],
    skills: ["building", "code-review"],
  },
  "issue-triage": { prompts: [], skills: ["issue-triage"] },
};


function makeCore(): string {
  const root = mkdtempSync(join(tmpdir(), "fork-cli-"));
  const core = join(root, "core");
  mkdirSync(join(core, "workflows", "prompts"), { recursive: true });
  mkdirSync(join(core, "skills", "building", "scripts"), { recursive: true });
  mkdirSync(join(core, "skills", "code-review"), { recursive: true });
  mkdirSync(join(core, "agent-context"), { recursive: true });

  for (const p of ["architect", "reviewer", "fix", "re-reviewer"]) {
    writeFileSync(join(core, "workflows", "prompts", `${p}.md`), `# ${p} (core)`);
  }
  writeFileSync(join(core, "workflows", "prompts", "classifier.md"), "# classifier base (core)");
  writeFileSync(join(core, "workflows", "prompts", "classify-adds-info.md"), "# adds-info (core)");
  writeFileSync(join(core, "skills", "building", "SKILL.md"), "# building (core)");
  writeFileSync(join(core, "skills", "building", "scripts", "run.sh"), "echo hi");
  writeFileSync(join(core, "skills", "code-review", "SKILL.md"), "# code-review (core)");
  writeFileSync(join(core, "agent-context", "soul.md"), "# soul (core)");
  writeFileSync(join(core, "agent-context", "rules.md"), "# rules (core)");
  // The built-ins' declared assets, shaped as core ships them (`apps/server/workflow-assets.json`).
  writeFileSync(join(core, "workflow-assets.json"), JSON.stringify({ workflows: WORKFLOW_ASSETS }));
  // The source snapshots (`apps/server/workflow-sources/`): build is at version 2, its v1 kept.
  mkdirSync(join(core, "workflow-sources"), { recursive: true });
  writeFileSync(join(core, "workflow-sources", "current.json"), JSON.stringify({ build: "2", "issue-triage": "1" }));
  writeFileSync(join(core, "workflow-sources", "build@1.ts"), buildSource("1", "architect"));
  writeFileSync(join(core, "workflow-sources", "build@2.ts"), buildSource("2", "planner"));
  writeFileSync(join(core, "workflow-sources", "issue-triage@1.ts"), buildSource("1", "triage").replace('"build"', '"issue-triage"'));
  return core;
}

/** A port's source, shaped like the built-ins (the version line inside defineWorkflow). */
function buildSource(version: string, step: string): string {
  return [
    'import { defineWorkflow } from "lastlight-workflow-engine/durable";',
    'import { z } from "zod";',
    "",
    "export const definition = defineWorkflow({",
    '  name: "build",',
    `  version: "${version}",`,
    "  options: z.object({}),",
    "  async run(ctx) {",
    `    await ctx.agent("${step}", { skills: ["building"] });`,
    '    return { success: true, summary: "ok" };',
    "  },",
    "});",
    "",
  ].join("\n");
}

describe("fork-cli", () => {
  let core: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    core = makeCore();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
  });

  const output = (): string => logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
  const errors = (): string => errSpy.mock.calls.map((c) => c.join(" ")).join("\n");

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("resolveForkTarget honours an explicit --home over cwd", () => {
    const t = resolveForkTarget({ home: core });
    expect(t.coreRoot).toBe(core);
    expect(t.instanceDir).toBe(join(core, "instance"));
  });

  it("throws a --home pointer when --home is not a core checkout", () => {
    // --home is an explicit override: a directory without the built-ins is an
    // error, never a silent fall back to the bundled copy.
    const overlayOnly = mkdtempSync(join(tmpdir(), "fork-overlay-"));
    expect(() => resolveForkTarget({ home: overlayOnly })).toThrow(/--home/);
  });

  it("reads the bundled built-ins when there is no --home (an evals workspace, no checkout)", () => {
    const ws = mkdtempSync(join(tmpdir(), "fork-evals-"));
    mkdirSync(join(ws, "instance", "secrets"), { recursive: true });
    mkdirSync(join(ws, "evals"), { recursive: true });
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(ws);
    try {
      const t = resolveForkTarget({});
      expect(t.coreRoot).toBe(bundledCoreRoot());
      expect(t.instanceDir).toBe(join(ws, "instance"));
    } finally {
      cwdSpy.mockRestore();
    }
  });

  it("forks a workflow's TypeScript: only the version rewritten, forkedFrom added", async () => {
    await fork(["build"], { home: core });
    const inst = join(core, "instance");
    const forked = readFileSync(join(inst, "workflows", "build.ts"), "utf8");
    const want = readFileSync(join(core, "workflow-sources", "build@2.ts"), "utf8").replace(
      '  version: "2",',
      '  version: "2-fork.1",\n  forkedFrom: { workflow: "build", version: "2" },',
    );
    expect(forked).toBe(want);
    expect(readForkedFrom(forked)).toEqual({ workflow: "build", version: "2" });
    // The assets stay core's unless asked for.
    expect(existsSync(join(inst, "workflows", "prompts", "architect.md"))).toBe(false);
    expect(existsSync(join(inst, "skills", "building"))).toBe(false);
    expect(output()).toContain("lastlight server update");
    // The fork's real version, and the hint for the assets it did not copy.
    expect(output()).toContain('now replaces the built-in build (version "2-fork.1")');
    expect(output()).not.toContain("<v>");
    expect(output()).toContain("lastlight fork build --with-assets");
  });

  it("--with-assets also copies every prompt and skill the workflow declares", async () => {
    await fork(["build"], { home: core, withAssets: true });
    // Already forked: no hint to run --with-assets again.
    expect(output()).toContain('(version "2-fork.1")');
    expect(output()).not.toContain("--with-assets");
    const inst = join(core, "instance");
    expect(existsSync(join(inst, "workflows", "build.ts"))).toBe(true);
    for (const p of ["architect", "reviewer", "fix", "re-reviewer"]) {
      expect(existsSync(join(inst, "workflows", "prompts", `${p}.md`))).toBe(true);
    }
    expect(existsSync(join(inst, "skills", "building", "SKILL.md"))).toBe(true);
    // Whole skill directory travels, including scripts/.
    expect(existsSync(join(inst, "skills", "building", "scripts", "run.sh"))).toBe(true);
    expect(existsSync(join(inst, "skills", "code-review", "SKILL.md"))).toBe(true);
  });

  it("refuses to overwrite an existing fork, saying why, and overwrites with --force", async () => {
    const file = join(core, "instance", "workflows", "build.ts");
    mkdirSync(join(core, "instance", "workflows"), { recursive: true });
    writeFileSync(file, "MY EDITS");
    await expect(fork(["build"], { home: core })).rejects.toThrow(/process\.exit\(1\)/);
    expect(errors()).toContain("already forked");
    expect(errors()).toContain("--upstream-diff");
    expect(errors()).toContain("--force");
    expect(readFileSync(file, "utf8")).toBe("MY EDITS");

    await fork(["build"], { home: core, force: true });
    expect(readFileSync(file, "utf8")).toContain('version: "2-fork.1"');
  });

  it("rewriteForFork refuses a source without exactly one version line", () => {
    expect(() => rewriteForFork("const x = 1;\n", "x", "1")).toThrow(/found 0/);
    expect(() => rewriteForFork('  version: "1",\n  version: "1",\n', "x", "1")).toThrow(/found 2/);
  });

  it("--upstream-diff prints the diff from the fork's version to the current built-in", async () => {
    // A fork taken at build@1 (the overlay's copy, edited since).
    mkdirSync(join(core, "instance", "workflows"), { recursive: true });
    writeFileSync(
      join(core, "instance", "workflows", "build.ts"),
      rewriteForFork(readFileSync(join(core, "workflow-sources", "build@1.ts"), "utf8"), "build", "1").replace("architect", "my-step"),
    );
    await fork(["build"], { home: core, upstreamDiff: true });
    const text = output();
    expect(text).toContain("forked from build@1; the built-in is now build@2");
    expect(text).toContain("--- build@1.ts");
    expect(text).toContain("+++ build@2.ts");
    expect(text).toContain('-  version: "1",');
    expect(text).toContain('+  version: "2",');
    expect(text).toContain('-    await ctx.agent("architect"');
    expect(text).toContain('+    await ctx.agent("planner"');
  });

  it("--upstream-diff says up to date when the fork's version is the current one", async () => {
    await fork(["build"], { home: core });
    await fork(["build"], { home: core, upstreamDiff: true });
    expect(output()).toContain("build: up to date (forked from build@2, the current built-in)");
  });

  it("--upstream-diff explains a workflow that is not forked, or a fork with no forkedFrom", async () => {
    await expect(fork(["build"], { home: core, upstreamDiff: true })).rejects.toThrow(/process\.exit\(1\)/);
    expect(errors()).toContain("build is not forked here");
    mkdirSync(join(core, "instance", "workflows"), { recursive: true });
    writeFileSync(join(core, "instance", "workflows", "build.ts"), 'export const definition = { version: "9" };\n');
    await expect(fork(["build"], { home: core, upstreamDiff: true })).rejects.toThrow(/process\.exit\(1\)/);
    expect(errors()).toContain("has no forkedFrom");
  });

  it("errors with a --home pointer when --home is not a core checkout", async () => {
    const overlayOnly = mkdtempSync(join(tmpdir(), "fork-bundled-"));
    await expect(fork(["build"], { home: overlayOnly })).rejects.toThrow(/--home/);
  });

  it("--with-assets skips existing assets by default and overwrites them with --force", async () => {
    const inst = join(core, "instance");
    const prompt = join(inst, "workflows", "prompts", "architect.md");
    mkdirSync(join(inst, "workflows", "prompts"), { recursive: true });
    writeFileSync(prompt, "SENTINEL");

    await fork(["build"], { home: core, withAssets: true });
    expect(readFileSync(prompt, "utf8")).toBe("SENTINEL");

    await fork(["build"], { home: core, withAssets: true, force: true });
    expect(readFileSync(prompt, "utf8")).not.toBe("SENTINEL");
  });

  it("forks every asset via the `all` target, and no workflow code", async () => {
    await fork(["all"], { home: core });
    const inst = join(core, "instance");
    expect(existsSync(join(inst, "workflows", "build.ts"))).toBe(false);
    // A workflow's prompts/skills…
    expect(existsSync(join(inst, "skills", "building", "SKILL.md"))).toBe(true);
    // …and every agent-context file.
    expect(existsSync(join(inst, "agent-context", "soul.md"))).toBe(true);
    expect(existsSync(join(inst, "agent-context", "rules.md"))).toBe(true);
    // …and the base classifier prompts.
    expect(existsSync(join(inst, "workflows", "prompts", "classifier.md"))).toBe(true);
    expect(existsSync(join(inst, "workflows", "prompts", "classify-adds-info.md"))).toBe(true);
  });

  it("forks the base classifier prompts via the `classifier` target", async () => {
    await fork(["classifier"], { home: core });
    const prompts = join(core, "instance", "workflows", "prompts");
    expect(readFileSync(join(prompts, "classifier.md"), "utf8")).toContain("classifier base");
    expect(existsSync(join(prompts, "classify-adds-info.md"))).toBe(true);
    // The classifier target must NOT drag in unrelated workflow assets.
  });

  it("forks all agent-context files via the explicit target", async () => {
    await fork(["agent-context"], { home: core });
    const ctx = join(core, "instance", "agent-context");
    expect(existsSync(join(ctx, "soul.md"))).toBe(true);
    expect(existsSync(join(ctx, "rules.md"))).toBe(true);
  });

  it("forks a single named agent-context file", async () => {
    await fork(["agent-context", "soul.md"], { home: core });
    const ctx = join(core, "instance", "agent-context");
    expect(existsSync(join(ctx, "soul.md"))).toBe(true);
    expect(existsSync(join(ctx, "rules.md"))).toBe(false);
  });

  it("does not infer agent-context from a bare filename", async () => {
    // `soul` is not a workflow and not the explicit agent-context target → error.
    await expect(fork(["soul"], { home: core })).rejects.toThrow(/process\.exit/);
    expect(existsSync(join(core, "instance", "agent-context", "soul.md"))).toBe(false);
  });

  it("names the manifest when the core checkout ships no workflow-assets.json", async () => {
    rmSync(join(core, "workflow-assets.json"));
    await expect(fork(["build"], { home: core })).rejects.toThrow(/workflow-assets\.json/);
  });

  it("errors on an unknown workflow target", async () => {
    await expect(fork(["nope"], { home: core })).rejects.toThrow(/process\.exit/);
    expect(errSpy).toHaveBeenCalled();
  });
});
