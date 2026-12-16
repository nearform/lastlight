/**
 * `lastlight-workflows check` (#435 Phase 6, slice 4): the typecheck against
 * core's installed packages, then the loader's static checks, every problem
 * located as `file:line:col` relative to the overlay.
 *
 * Each test writes its own temp overlay (modules are cached by URL). The
 * typecheck runs core's real `tsc`, so these take a few seconds each.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOverlay, formatProblem } from "#src/workflows/overlay/check.js";

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TIMEOUT = 120_000;
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function overlay(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "lastlight-overlay-check-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** An added workflow; `body` goes inside `run`. */
const added = (name: string, opts: { head?: string; body?: string; assets?: string; fileName?: string } = {}) => `
import { defineWorkflow, type WorkflowContext } from "lastlight-workflow-engine/durable";
import { z } from "zod";
${opts.head ?? ""}
const options = z.object({ greeting: z.string().default("hi") });
export const definition = defineWorkflow({
  name: "${name}",
  version: "1",
  options,
  policy: { gitAccess: "read", workspace: "per-run" },
  ${opts.assets ?? ""}
  on: [{ command: "${name}" }],
  async run(ctx: WorkflowContext<z.output<typeof options>>) {
    ${opts.body ?? ""}
    return { success: true, summary: ctx.options.greeting };
  },
});
`;

const lines = (problems: { file: string; line: number; col: number; message: string }[]) => problems.map(formatProblem);

describe("lastlight-workflows check", () => {
  it("passes a good overlay: an added workflow with a lib/ helper, and a verbatim pr-review fork", async () => {
    const source = readFileSync(join(SERVER, "src/workflows/durable/workflows/pr-review.ts"), "utf8");
    const root = overlay({
      "workflows/lib/text.ts": `export const shout = (s: string): string => s.toUpperCase();\n`,
      "workflows/release-notes.ts": added("release-notes", {
        head: `import { shout } from "./lib/text.js";`,
        body: `void shout("x");`,
        assets: `assets: { prompts: [], skills: ["issue-triage"] },`,
      }),
      "workflows/pr-review.ts": source.replace('version: "1",', 'version: "1-fork.1",'),
      "config.yaml": "workflows:\n  release-notes:\n    greeting: hello\n",
    });
    const result = await checkOverlay(root);
    expect(lines(result.problems)).toEqual([]);
    expect(result.workflows).toEqual(["workflows/pr-review.ts", "workflows/release-notes.ts"]);
  }, TIMEOUT);

  it("reports a type error at its file:line", async () => {
    const root = overlay({ "workflows/typo.ts": added("typo", { body: `const n: number = "not a number";\n    void n;` }) });
    const { problems } = await checkOverlay(root);
    expect(problems).toHaveLength(1);
    expect(formatProblem(problems[0]!)).toMatch(/^workflows\/typo\.ts:14:11: error TS2322: Type 'string' is not assignable to type 'number'/);
  }, TIMEOUT);

  it("reports an import Last Light has not installed, at the import's line", async () => {
    const root = overlay({ "workflows/needs.ts": added("needs", { head: `import { thing } from "definitely-not-installed-pkg";\nvoid thing;` }) });
    const { problems } = await checkOverlay(root);
    expect(lines(problems)).toEqual([
      expect.stringMatching(/^workflows\/needs\.ts:4:23: error TS2307: Cannot find module 'definitely-not-installed-pkg'/),
    ]);
  }, TIMEOUT);

  it("reports a type error in a helper under a subdirectory", async () => {
    const root = overlay({
      "workflows/lib/bad.ts": `export const n: number = "x";\n`,
      "workflows/ok.ts": added("ok", { head: `import { n } from "./lib/bad.js";\nvoid n;` }),
    });
    const { problems } = await checkOverlay(root);
    expect(lines(problems)).toEqual([expect.stringMatching(/^workflows\/lib\/bad\.ts:1:14: error TS2322/)]);
  }, TIMEOUT);

  it("reports a workflow named differently from its file, at the name", async () => {
    const root = overlay({ "workflows/foo.ts": added("bar") });
    const { problems } = await checkOverlay(root);
    expect(lines(problems)).toEqual([
      expect.stringMatching(/^workflows\/foo\.ts:7:3: defines workflow "bar", .*rename the file to bar\.ts/),
    ]);
  }, TIMEOUT);

  it("reports a file with no definition export", async () => {
    const root = overlay({ "workflows/nothing.ts": `export const x = 1;\n` });
    const { problems } = await checkOverlay(root);
    expect(lines(problems)).toEqual([expect.stringMatching(/^workflows\/nothing\.ts:1:1: must export `definition`/)]);
  }, TIMEOUT);

  it("reports a replacement that keeps the built-in's version, at the version", async () => {
    const source = readFileSync(join(SERVER, "src/workflows/durable/workflows/issue-triage.ts"), "utf8");
    const root = overlay({ "workflows/issue-triage.ts": source });
    const { problems } = await checkOverlay(root);
    const line = source.slice(0, source.indexOf('  version: "1",')).split("\n").length;
    expect(lines(problems)).toEqual([
      `workflows/issue-triage.ts:${line}:3: replaces the built-in "issue-triage" but keeps its version "1": give the replacement its own version (e.g. "1-fork.1")`,
    ]);
  }, TIMEOUT);

  it("reports a skill the source uses but its assets do not declare, at the use", async () => {
    const root = overlay({
      "workflows/undeclared.ts": added("undeclared", {
        assets: `assets: { prompts: [], skills: [] },`,
        body: `await ctx.agent("go", { skills: ["issue-triage"], access: "read" });`,
      }),
    });
    const { problems } = await checkOverlay(root);
    expect(lines(problems)).toEqual([
      expect.stringMatching(/^workflows\/undeclared\.ts:14:38: skill "issue-triage" is used by workflow "undeclared" but not declared in its assets/),
    ]);
  }, TIMEOUT);

  it("reports a declared prompt that resolves on no layer, and one the overlay supplies passes", async () => {
    const root = overlay({
      "workflows/prompts/mine.md": "hello",
      "workflows/assets.ts": added("assets", { assets: `assets: { prompts: ["prompts/mine.md", "prompts/missing.md"], skills: [] },` }),
    });
    const { problems } = await checkOverlay(root);
    expect(lines(problems)).toEqual([
      expect.stringMatching(/^workflows\/assets\.ts:11:42: declared prompt "prompts\/missing\.md": /),
    ]);
  }, TIMEOUT);

  it("reports a workflows.<name> config block that does not fit, at its key in config.yaml", async () => {
    const root = overlay({
      "workflows/greet.ts": added("greet"),
      "config.yaml": "managedRepos: []\nworkflows:\n  greet:\n    greting: typo\n  nope:\n    x: 1\n",
    });
    const { problems } = await checkOverlay(root);
    expect(lines(problems)).toEqual([
      'config.yaml:3:3: config.yaml `workflows.greet`: "greting" is not an option of workflow "greet"',
      expect.stringMatching(/^config\.yaml:5:3: config\.yaml `workflows\.nope`: no workflow named "nope" is registered/),
    ]);
  }, TIMEOUT);

  it("has nothing to check in an overlay with no workflows/*.ts", async () => {
    const root = overlay({ "workflows/prompts/x.md": "hi" });
    expect(await checkOverlay(root)).toEqual({ workflows: [], problems: [] });
  });

  it("the bin exits non-zero with the problems, and zero on a good overlay", () => {
    const bad = overlay({ "workflows/foo.ts": added("foo", { body: `const n: number = "x";\n    void n;` }) });
    const good = overlay({ "workflows/foo.ts": added("foo") });
    const run = (dir: string) =>
      spawnSync(process.execPath, ["--import", "tsx", join(SERVER, "src/workflows/overlay/check-cli.ts"), "check", dir], {
        cwd: SERVER,
        encoding: "utf8",
      });
    const failed = run(bad);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/^workflows\/foo\.ts:14:11: error TS2322/m);
    const passed = run(good);
    expect(passed.stderr).toBe("");
    expect(passed.status).toBe(0);
    expect(passed.stdout).toContain("1 overlay workflow(s) OK: workflows/foo.ts");
    expect(run("").status).toBe(2);
  }, TIMEOUT);
});
