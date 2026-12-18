/**
 * `lastlight-workflows check` (#435 Phase 6, slice 4): the typecheck against
 * core's installed packages, then the loader's static checks, every problem
 * located as `file:line:col` relative to the overlay.
 *
 * Each test writes its own temp overlay (modules are cached by URL). The
 * typecheck runs core's real `tsc`, so these take a few seconds each.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOverlay, formatProblem } from "#src/workflows/overlay/check.js";
import { runBootChecks } from "#src/workflows/overlay/boot-checks.js";
import { checkOverlayVersions, OVERLAY_SOURCES_SETTING, type OverlaySourceRecords } from "#src/workflows/overlay/versions.js";
import { overlaySourceHash } from "#src/workflows/overlay/load.js";
import { resetRuntimeConfigForTests } from "#src/config/config.js";
import { resetWorkflowCatalogForTest } from "#src/workflows/catalog.js";
import { resetOverlayWorkflowsForTest } from "#src/workflows/durable/registry.js";
import { configureWorkflowAssets } from "#src/workflows/loader.js";

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TIMEOUT = 120_000;
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  // The boot pass leaves the process configured as boot would.
  resetRuntimeConfigForTests();
  resetWorkflowCatalogForTest();
  resetOverlayWorkflowsForTest();
  configureWorkflowAssets();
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
const added = (name: string, opts: { head?: string; body?: string; assets?: string; extra?: string; fileName?: string } = {}) => `
import { defineWorkflow, type WorkflowContext } from "lastlight-workflow-engine/durable";
import { z } from "zod";
${opts.head ?? ""}
const options = z.object({ greeting: z.string().default("hi") });
export const definition = defineWorkflow({
  name: "${name}",
  version: "1",
  options,
  policy: { gitAccess: "read", workspace: "per-run" },
  ${opts.assets ?? ""}${opts.extra ?? ""}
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
    const source = readFileSync(join(SERVER, "workflows/pr-review.ts"), "utf8");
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
    const source = readFileSync(join(SERVER, "workflows/issue-triage.ts"), "utf8");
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

/** A stage dispatching `workflow`, in the shape `config/default.yaml` gives `build`. */
const stage = (workflow: string) => `autonomy:
  stages:
    design:
      enter: ready-for-design
      running: agent-designing
      on_success: designed
      on_failure: design-blocked
      workflow: ${workflow}
      on_merge: none
`;

/** The boot refusals the deploy check must see too (review fix: deploy safety). */
const BROKEN: Record<string, { files: Record<string, string>; file: string; message: RegExp }> = {
  "a retired routes: block, with no workflows at all": {
    files: { "config.yaml": "routes:\n  github:\n    issues.opened: issue-triage\n" },
    file: "config.yaml",
    message: /`routes:` is no longer supported/,
  },
  "an added workflow claiming a built-in's classifier intent": {
    files: {
      "workflows/asker.ts": added("asker", { extra: `classification: { intent: "question", description: "QUESTION: asks" },` }),
    },
    file: "workflows",
    message: /Workflows "answer" and "asker" both claim classifier intent "question"/,
  },
  "an autonomy stage naming a workflow without the autonomyStage matcher": {
    files: { "workflows/designer.ts": added("designer"), "config.yaml": stage("designer") },
    file: "workflows",
    message: /Autonomy stage "design" dispatches workflow "designer", which does not react to its label/,
  },
  "a pi.workflows block naming no registered workflow": {
    files: { "config.yaml": "pi:\n  workflows:\n    no-such-flow:\n      toolSearch: true\n" },
    file: "config.yaml",
    message: /pi\.workflows\.no-such-flow \(config\.yaml\): no workflow named "no-such-flow"/,
  },
  "the shipped build stage with build disabled": {
    files: { "config.yaml": "disabled:\n  workflows: [build]\n" },
    file: "workflows",
    message: /Autonomy stage "build" targets missing or disabled workflow: build/,
  },
};

describe("lastlight-workflows check: the boot's own refusals", () => {
  for (const [what, c] of Object.entries(BROKEN)) {
    it(`refuses ${what}`, async () => {
      const root = overlay(c.files);
      const { problems } = await checkOverlay(root);
      expect(problems).toHaveLength(1);
      expect(problems[0]!.file).toBe(c.file);
      expect(problems[0]!.message).toMatch(c.message);
    }, TIMEOUT);

    it(`agrees with boot on ${what}: the same function, the same refusal`, async () => {
      const root = overlay(c.files);
      const { problems } = await checkOverlay(root);
      const prev = process.env.LASTLIGHT_OVERLAY_DIR;
      process.env.LASTLIGHT_OVERLAY_DIR = root;
      try {
        await expect(runBootChecks()).rejects.toThrow(problems[0]!.message);
      } finally {
        if (prev === undefined) delete process.env.LASTLIGHT_OVERLAY_DIR;
        else process.env.LASTLIGHT_OVERLAY_DIR = prev;
      }
    }, TIMEOUT);
  }

  it("passes the stage's own workflow once it declares the autonomyStage matcher", async () => {
    const src = added("designer", {
      head: `import { autonomyStage } from "lastlight-core/workflows";`,
    }).replace('on: [{ command: "designer" }]', 'on: [{ event: "issue.labeled", guard: autonomyStage }]');
    const root = overlay({ "workflows/designer.ts": src, "config.yaml": stage("designer") });
    expect(lines((await checkOverlay(root)).problems)).toEqual([]);
  }, TIMEOUT);

  it("applies the version rule to the running server's records, and agrees with boot", async () => {
    const root = overlay({ "workflows/greeter.ts": added("greeter") });
    const file = join(root, "workflows/greeter.ts");
    const current = overlaySourceHash(file);
    // Records from a boot of the same version with the same source: nothing to say.
    expect((await checkOverlay(root, { previousHashes: { greeter: { version: "1", hash: current } } })).problems).toEqual([]);
    // A bumped version, or no record: passes.
    expect((await checkOverlay(root, { previousHashes: { greeter: { version: "0", hash: "old" } } })).problems).toEqual([]);
    // The same version over a different source: refused, at the version.
    const stored: OverlaySourceRecords = { greeter: { version: "1", hash: "edited-since" } };
    const { problems } = await checkOverlay(root, { previousHashes: stored });
    const line = readFileSync(file, "utf8").split("\n").findIndex((l) => l.includes('version: "1"')) + 1;
    expect(lines(problems)).toEqual([
      expect.stringMatching(new RegExp(`^workflows/greeter\\.ts:${line}:3: workflow "greeter" changed since the last boot but its version is still "1"`)),
    ]);
    // Boot, given the same records in its state db, refuses the same thing.
    const settings = new Map<string, unknown>([[OVERLAY_SOURCES_SETTING, stored]]);
    const db = {
      getSetting: async <T>(key: string) =>
        settings.has(key) ? { value: settings.get(key) as T, updatedAt: "", updatedBy: null } : null,
      setSetting: async (key: string, value: unknown) => void settings.set(key, value),
    };
    const loaded = [{ definition: { name: "greeter", version: "1" }, file, hash: current }] as never;
    await expect(checkOverlayVersions(db, loaded)).rejects.toThrow(
      `${file}: workflow "greeter" changed since the last boot but its version is still "1"`,
    );
  }, TIMEOUT);

  it("`hashes` prints the records the last boot stored, and {} before any boot", async () => {
    const { StateDb } = await import("#src/state/db.js");
    const dir = mkdtempSync(join(tmpdir(), "lastlight-hashes-"));
    dirs.push(dir);
    const dbPath = join(dir, "lastlight.db");
    const run = () =>
      spawnSync(process.execPath, ["--import", "tsx", join(SERVER, "src/workflows/overlay/check-cli.ts"), "hashes"], {
        cwd: SERVER,
        encoding: "utf8",
        env: { ...process.env, DB_PATH: dbPath, STATE_DIR: dir, LASTLIGHT_OVERLAY_DIR: "", DATABASE_URL: "" },
      });
    const before = run();
    expect(before.status).toBe(0);
    expect(JSON.parse(before.stdout)).toEqual({});
    const records: OverlaySourceRecords = { greeter: { version: "2", hash: "abc" } };
    const db = await StateDb.open(dbPath);
    await db.setSetting(OVERLAY_SOURCES_SETTING, records, "lastlight");
    await db.close();
    const after = run();
    expect(after.status).toBe(0);
    expect(JSON.parse(after.stdout)).toEqual(records);
  }, TIMEOUT);

  describe("--no-secrets (the overlay's PR CI, no secrets/)", () => {
    const JIRA = ["JIRA_SITE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN", "JIRA_WEBHOOK_SECRET"];
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      for (const k of JIRA) {
        saved[k] = process.env[k];
        delete process.env[k];
      }
    });
    afterEach(() => {
      for (const k of JIRA) if (saved[k] !== undefined) process.env[k] = saved[k];
    });

    it("passes a config that requires secrets the CI does not have, which the full check refuses", async () => {
      const root = overlay({ "config.yaml": "jira:\n  enabled: true\n" });
      expect(lines((await checkOverlay(root)).problems)).toEqual([
        expect.stringMatching(/^config\.yaml:1:1: .*jira\.enabled requires JIRA_SITE_URL/),
      ]);
      expect((await checkOverlay(root, { requireSecrets: false })).problems).toEqual([]);
    }, TIMEOUT);

    it("still refuses every structural problem: a routes: block, a catalog clash", async () => {
      const routes = overlay({ "config.yaml": "jira:\n  enabled: true\nroutes:\n  github: {}\n" });
      expect((await checkOverlay(routes, { requireSecrets: false })).problems[0]!.message).toMatch(/`routes:` is no longer supported/);
      const clash = overlay(BROKEN["an added workflow claiming a built-in's classifier intent"]!.files);
      expect((await checkOverlay(clash, { requireSecrets: false })).problems[0]!.message).toMatch(/both claim classifier intent "question"/);
    }, TIMEOUT);

    it("the bin takes --no-secrets", () => {
      const root = overlay({ "config.yaml": "jira:\n  enabled: true\n" });
      const env = { ...process.env };
      for (const k of JIRA) delete env[k];
      const run = (...args: string[]) =>
        spawnSync(process.execPath, ["--import", "tsx", join(SERVER, "src/workflows/overlay/check-cli.ts"), "check", root, ...args], {
          cwd: SERVER,
          encoding: "utf8",
          env,
        });
      expect(run().status).toBe(1);
      const ci = run("--no-secrets");
      expect(ci.stderr).toBe("");
      expect(ci.status).toBe(0);
    }, TIMEOUT);
  });
});
