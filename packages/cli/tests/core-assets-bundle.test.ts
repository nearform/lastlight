import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { bundledCoreRoot, fork, readForkedFrom } from "../src/fork-cli.js";

/**
 * The built-ins `lastlight fork` reads ship inside the CLI package
 * (`core-assets/`, staged from `apps/server/` by `scripts/copy-core-assets.mjs`
 * on build and pack). Two pins: the staged copy is byte-identical to core's
 * sources, and fork works from it with no core checkout anywhere.
 */

const CORE = fileURLToPath(new URL("../../../apps/server/", import.meta.url));
const BUNDLE = bundledCoreRoot();
/** Must match CORE_ASSET_PATHS in scripts/copy-core-assets.mjs. */
const STAGED = ["workflow-assets.json", "workflow-sources", "workflows/prompts", "skills", "agent-context"];

/** Every file under `root/rel`, as paths relative to `root`, sorted. */
function files(root: string, rel: string): string[] {
  const abs = join(root, rel);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [rel];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(root, p));
    }
  };
  walk(abs);
  return out.sort();
}

describe("the CLI's bundled built-ins (core-assets/)", () => {
  it("are byte-identical to core's sources (rebuild the CLI if this fails: pnpm --filter lastlight build)", () => {
    for (const rel of STAGED) {
      const want = files(CORE, rel);
      expect(want.length, `${rel} has files in apps/server`).toBeGreaterThan(0);
      expect(files(BUNDLE, rel), `${rel}: the staged file list`).toEqual(want);
      for (const f of want) {
        expect(readFileSync(join(BUNDLE, f)).equals(readFileSync(join(CORE, f))), `core-assets/${f} matches apps/server/${f}`).toBe(true);
      }
    }
    // Nothing else is staged: the bundle is data, never core code.
    expect(readdirSync(BUNDLE).sort()).toEqual(["agent-context", "skills", "workflow-assets.json", "workflow-sources", "workflows"]);
    expect(readdirSync(join(BUNDLE, "workflows"))).toEqual(["prompts"]);
  });

  it("are shipped in the published package (files)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { files: string[] };
    expect(pkg.files).toContain("core-assets");
  });
});

describe("fork with no core checkout (an overlay repo on a laptop)", () => {
  let overlay: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  const savedHome = process.env.LASTLIGHT_HOME;

  beforeEach(() => {
    // An overlay repo checked out on its own: config.yaml, nothing else, and
    // no checkout beside it or at the server home.
    const root = mkdtempSync(join(tmpdir(), "fork-nocheckout-"));
    overlay = join(root, "my-overlay");
    mkdirSync(overlay);
    writeFileSync(join(overlay, "config.yaml"), "managedRepos: []\n");
    process.env.LASTLIGHT_HOME = join(root, "no-server-home");
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(overlay);
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    logSpy.mockRestore();
    errSpy.mockRestore();
    if (savedHome === undefined) delete process.env.LASTLIGHT_HOME;
    else process.env.LASTLIGHT_HOME = savedHome;
  });

  it("forks a built-in's TypeScript and its assets from the bundled copy, then diffs upstream", async () => {
    const current = (JSON.parse(readFileSync(join(BUNDLE, "workflow-sources", "current.json"), "utf8")) as Record<string, string>)[
      "issue-triage"
    ]!;
    await fork(["issue-triage"], { withAssets: true });

    const forked = readFileSync(join(overlay, "workflows", "issue-triage.ts"), "utf8");
    expect(readForkedFrom(forked)).toEqual({ workflow: "issue-triage", version: current });
    expect(forked).toContain(`version: "${current}-fork.1",`);

    const { workflows } = JSON.parse(readFileSync(join(BUNDLE, "workflow-assets.json"), "utf8")) as {
      workflows: Record<string, { prompts: string[]; skills: string[] }>;
    };
    const declared = workflows["issue-triage"]!;
    expect(declared.prompts.length + declared.skills.length).toBeGreaterThan(0);
    for (const p of declared.prompts) expect(existsSync(join(overlay, "workflows", p)), p).toBe(true);
    for (const sk of declared.skills) expect(existsSync(join(overlay, "skills", sk, "SKILL.md")), sk).toBe(true);

    logSpy.mockClear();
    await fork(["issue-triage"], { upstreamDiff: true });
    expect(logSpy.mock.calls.flat().join("\n")).toContain("up to date");
  });

  it("fork all copies every asset (no workflow code)", async () => {
    await fork(["all"], {});
    expect(existsSync(join(overlay, "agent-context", "soul.md"))).toBe(true);
    expect(existsSync(join(overlay, "workflows", "prompts", "classifier.md"))).toBe(true);
    expect(readdirSync(join(overlay, "skills")).length).toBeGreaterThan(0);
    expect(readdirSync(join(overlay, "workflows")).filter((f) => f.endsWith(".ts"))).toEqual([]);
  });
});
