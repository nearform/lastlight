/**
 * The overlay workflow loader (#435 Phase 6, slice 3): `<overlay>/workflows/*.ts`
 * imported at boot, the registry layering them over the built-ins, and the
 * version rule (an edit without a version bump refuses the boot).
 *
 * Each test writes its own temp overlay: Node and vite cache a module by URL,
 * so a directory is never reused for different content.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadOverlayWorkflows, OverlayWorkflowError, overlaySourceHash } from "#src/workflows/overlay/load.js";
import { checkOverlayVersions, OVERLAY_SOURCES_SETTING } from "#src/workflows/overlay/versions.js";
import {
  builtInDurableWorkflows,
  configOptionLayer,
  installOverlayWorkflows,
  registeredWorkflows,
  resetOverlayWorkflowsForTest,
} from "#src/workflows/durable/workflows/index.js";
import { makeTestDb } from "../../helpers/state-db.js";

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const dirs: string[] = [];

afterEach(() => {
  resetOverlayWorkflowsForTest();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function overlay(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "lastlight-overlay-wf-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** A minimal added workflow, as an operator would write it. */
const added = (name: string, extra = "") => `
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { z } from "zod";
${extra}
export const definition = defineWorkflow({
  name: "${name}",
  version: "1",
  options: z.object({ greeting: z.string().default("hi"), nested: z.object({ n: z.number().default(1) }).default({ n: 1 }) }),
  policy: { gitAccess: "read", workspace: "per-run" },
  on: [{ command: "${name}" }],
  async run() {
    return { success: true, summary: "${name}" };
  },
});
export function configLayer(cfg: { models: Record<string, string | undefined> }) {
  return { greeting: cfg.models.default ? "configured" : "unset" };
}
`;

describe("loadOverlayWorkflows", () => {
  it("loads an added workflow with its configLayer, from a directory with no node_modules", async () => {
    const root = overlay({ "workflows/release-notes.ts": added("release-notes") });
    const [w, ...rest] = await loadOverlayWorkflows(root);
    expect(rest).toEqual([]);
    expect(w!.definition.name).toBe("release-notes");
    expect(w!.definition.version).toBe("1");
    expect(w!.file).toBe(join(root, "workflows", "release-notes.ts"));
    expect(w!.configLayer?.({ models: { default: "x/y" } } as never)).toEqual({ greeting: "configured" });
    expect(w!.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns nothing for an overlay with no workflows/ (prompts alone are fine)", async () => {
    const root = overlay({ "workflows/prompts/x.md": "hi" });
    expect(await loadOverlayWorkflows(root)).toEqual([]);
  });

  it("loads a verbatim copy of a built-in (only its version changed) through lastlight-core/workflows", async () => {
    const source = readFileSync(join(SERVER, "src/workflows/durable/workflows/issue-triage.ts"), "utf8");
    expect(source).toContain('version: "1",');
    const root = overlay({ "workflows/issue-triage.ts": source.replace('version: "1",', 'version: "1-fork.1",') });
    const [w] = await loadOverlayWorkflows(root);
    const builtIn = builtInDurableWorkflows.find((d) => d.name === "issue-triage")!;
    expect(w!.definition.version).toBe("1-fork.1");
    expect(JSON.stringify(w!.definition.on)).toBe(JSON.stringify(builtIn.on));
    // The same public module instance as core's: a guard is the very object.
    expect(w!.definition.on![0]).toMatchObject({ event: "issue.opened" });
    expect(w!.definition.on![0]!.guard).toBe(builtIn.on![0]!.guard);
    expect(w!.definition.assets).toEqual(builtIn.assets);
    expect(typeof w!.configLayer).toBe("function");
  });

  it("follows relative imports: a helper in a subdirectory (./lib/x.js spelling) and another top-level workflow", async () => {
    const root = overlay({
      "workflows/lib/text.ts": `export const shout = (s: string): string => s.toUpperCase();\n`,
      "workflows/alpha.ts": added("alpha", `import { shout } from "./lib/text.js";\nexport const loud = shout("alpha");`),
      "workflows/beta.ts": added("beta", `import { loud } from "./alpha.ts";\nexport const echoed = loud;`),
    });
    const loaded = await loadOverlayWorkflows(root);
    expect(loaded.map((w) => w.definition.name)).toEqual(["alpha", "beta"]);
    const beta = (await import(join(root, "workflows", "beta.ts"))) as { echoed: string };
    expect(beta.echoed).toBe("ALPHA");
  });

  it("refuses a file that exports no definition, naming the file", async () => {
    const root = overlay({ "workflows/nothing.ts": `export const x = 1;\n` });
    await expect(loadOverlayWorkflows(root)).rejects.toThrow(
      `${join(root, "workflows", "nothing.ts")}: must export \`definition\``,
    );
  });

  it("refuses a definition not built with defineWorkflow", async () => {
    const root = overlay({ "workflows/plain.ts": `export const definition = { name: "plain", version: "1", run() {} };\n` });
    const err = await loadOverlayWorkflows(root).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OverlayWorkflowError);
    expect((err as Error).message).toContain("build it with `defineWorkflow`");
  });

  it("refuses a file named differently from its workflow", async () => {
    const root = overlay({ "workflows/foo.ts": added("bar") });
    await expect(loadOverlayWorkflows(root)).rejects.toThrow(/foo\.ts: defines workflow "bar".*rename the file to bar\.ts/);
  });

  it("refuses an import that does not resolve, naming the file and the specifier", async () => {
    const root = overlay({ "workflows/needs.ts": added("needs", `import "definitely-not-installed-pkg";`) });
    const err = (await loadOverlayWorkflows(root).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(OverlayWorkflowError);
    expect(err.message).toContain(join(root, "workflows", "needs.ts"));
    expect(err.message).toContain("could not be loaded");
    expect(err.message).toContain("definitely-not-installed-pkg");
  });
});

describe("overlaySourceHash", () => {
  it("covers the file and what it reaches by relative import, nothing else", () => {
    const root = overlay({
      "workflows/lib/text.ts": `export const a = 1;\n`,
      "workflows/lib/unused.ts": `export const b = 1;\n`,
      "workflows/alpha.ts": `import { a } from "./lib/text.js";\nexport const x = a;\n`,
    });
    const file = join(root, "workflows", "alpha.ts");
    const first = overlaySourceHash(file);
    writeFileSync(join(root, "workflows/lib/unused.ts"), `export const b = 2;\n`);
    expect(overlaySourceHash(file)).toBe(first);
    writeFileSync(join(root, "workflows/lib/text.ts"), `export const a = 2;\n`);
    expect(overlaySourceHash(file)).not.toBe(first);
  });
});

describe("the registry with an overlay installed", () => {
  it("replaces a built-in by name and adds a new one; the overlay's configLayer and the workflows.<name> block apply", async () => {
    const source = readFileSync(join(SERVER, "src/workflows/durable/workflows/issue-triage.ts"), "utf8");
    const root = overlay({
      "workflows/issue-triage.ts": source.replace('version: "1",', 'version: "1-fork.1",'),
      "workflows/release-notes.ts": added("release-notes"),
    });
    installOverlayWorkflows(await loadOverlayWorkflows(root));
    const defs = registeredWorkflows();
    expect(defs.filter((d) => d.name === "issue-triage").map((d) => d.version)).toEqual(["1-fork.1"]);
    expect(defs.map((d) => d.name)).toContain("release-notes");
    expect(defs).toHaveLength(builtInDurableWorkflows.length + 1);

    const cfg = { models: { default: "a/b" }, variants: {} };
    expect(configOptionLayer("release-notes", cfg)).toEqual({ greeting: "configured" });
    expect(
      configOptionLayer("release-notes", { ...cfg, workflows: { "release-notes": { nested: { n: 3 } } } }),
    ).toEqual({ greeting: "configured", nested: { n: 3 } });
    // A block for a workflow with no option layer of its own still applies.
    expect(configOptionLayer("fixture", { ...cfg, workflows: { fixture: { a: 1 } } })).toEqual({ a: 1 });
    expect(configOptionLayer("fixture", cfg)).toBeUndefined();
  });

  it("refuses a replacement that keeps the built-in's version", async () => {
    const source = readFileSync(join(SERVER, "src/workflows/durable/workflows/issue-triage.ts"), "utf8");
    const root = overlay({ "workflows/issue-triage.ts": source });
    const loaded = await loadOverlayWorkflows(root);
    expect(() => installOverlayWorkflows(loaded)).toThrow(
      'overlay workflow "issue-triage" replaces the built-in but keeps its version "1"',
    );
  });
});

describe("checkOverlayVersions", () => {
  const w = (version: string, hash: string) => ({
    definition: { name: "release-notes", version } as never,
    file: "/overlay/workflows/release-notes.ts",
    hash,
  });

  it("records the first boot, accepts an unchanged one and a bumped one, refuses an edit without a bump", async () => {
    const db = await makeTestDb();
    await checkOverlayVersions(db, [w("1", "aaa")]);
    expect((await db.getSetting(OVERLAY_SOURCES_SETTING))?.value).toEqual({ "release-notes": { version: "1", hash: "aaa" } });
    await checkOverlayVersions(db, [w("1", "aaa")]);

    await expect(checkOverlayVersions(db, [w("1", "bbb")])).rejects.toThrow(
      '/overlay/workflows/release-notes.ts: workflow "release-notes" changed since the last boot but its version is still "1". Bump `version`',
    );
    // Nothing recorded by the refused boot.
    expect((await db.getSetting(OVERLAY_SOURCES_SETTING))?.value).toEqual({ "release-notes": { version: "1", hash: "aaa" } });

    await checkOverlayVersions(db, [w("2", "bbb")]);
    expect((await db.getSetting(OVERLAY_SOURCES_SETTING))?.value).toEqual({ "release-notes": { version: "2", hash: "bbb" } });
  });

  it("keeps a removed workflow's record, so re-adding it changed under the same version is refused", async () => {
    const db = await makeTestDb();
    await checkOverlayVersions(db, [w("1", "aaa")]);
    await checkOverlayVersions(db, []);
    await expect(checkOverlayVersions(db, [w("1", "ccc")])).rejects.toThrow(/Bump `version`/);
  });
});
