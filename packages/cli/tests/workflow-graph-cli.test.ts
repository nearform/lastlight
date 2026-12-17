/**
 * `lastlight workflow graph` (#435 Phase 6, slice 4): overlay workflows'
 * graphs extracted into `<overlay>/workflow-graphs/`, stamped with the source
 * hash core's boot loader computes (both from `lastlight-shared`).
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { overlaySourceHash } from "lastlight-shared/overlay-workflow-files";
import { extractOverlayGraphs } from "../src/workflow-graph-cli.js";

/** The monorepo's core package: the checkout `lastlight workflow graph` reads core's sources from. */
const CORE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../apps/server");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function overlay(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "lastlight-graph-overlay-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

interface Doc {
  sourceHash?: string;
  workflows: { name: string; version: string; file: string; stats: { steps: number }; graph: { nodes: { type: string; label: string }[] } }[];
}

describe("extractOverlayGraphs", () => {
  it("writes a fork's graph, stamped with its source hash, drawing the same steps as core's committed graph", async () => {
    const source = readFileSync(join(CORE, "src/workflows/durable/workflows/issue-triage.ts"), "utf8");
    const root = overlay({ "workflows/issue-triage.ts": source.replace('version: "1",', 'version: "1-fork.1",') });
    const result = await extractOverlayGraphs(root, CORE);
    expect(result).toEqual({ written: ["workflow-graphs/issue-triage@1-fork.1.json"], warnings: [] });
    const doc = JSON.parse(readFileSync(join(root, "workflow-graphs", "issue-triage@1-fork.1.json"), "utf8")) as Doc;
    expect(doc.sourceHash).toBe(overlaySourceHash(join(root, "workflows", "issue-triage.ts")));
    expect(doc.workflows).toHaveLength(1);
    expect(doc.workflows[0]).toMatchObject({ name: "issue-triage", version: "1-fork.1", file: "workflows/issue-triage.ts" });
    const committed = JSON.parse(readFileSync(join(CORE, "workflow-graphs/issue-triage@1.json"), "utf8")) as Doc;
    const labels = (d: Doc) => d.workflows[0]!.graph.nodes.map((n) => `${n.type}:${n.label}`);
    expect(labels(doc)).toEqual(labels(committed));
  }, 120_000);

  it("the hash covers a helper the workflow imports, so editing the helper makes the graph stale", async () => {
    const root = overlay({
      "workflows/lib/name.ts": `export const STEP = "hello";\n`,
      "workflows/hello.ts": [
        'import { defineWorkflow } from "lastlight-workflow-engine/durable";',
        'import { z } from "zod";',
        'import { STEP } from "./lib/name.js";',
        "export const definition = defineWorkflow({",
        '  name: "hello",',
        '  version: "1",',
        "  options: z.object({}),",
        '  policy: { gitAccess: "read", workspace: "per-run" },',
        "  async run(ctx) {",
        '    await ctx.agent("greet", { skills: [] });',
        '    return { success: true, summary: STEP };',
        "  },",
        "});",
        "",
      ].join("\n"),
    });
    const { written } = await extractOverlayGraphs(root, CORE);
    expect(written).toEqual(["workflow-graphs/hello@1.json"]);
    const doc = JSON.parse(readFileSync(join(root, written[0]!), "utf8")) as Doc;
    expect(doc.workflows[0]!.stats.steps).toBe(1);
    const before = doc.sourceHash;
    writeFileSync(join(root, "workflows/lib/name.ts"), `export const STEP = "changed";\n`);
    expect(overlaySourceHash(join(root, "workflows/hello.ts"))).not.toBe(before);
  }, 120_000);

  it("does nothing for an overlay with no workflows/*.ts", async () => {
    const root = overlay({ "workflows/prompts/x.md": "hi" });
    expect(await extractOverlayGraphs(root, CORE)).toEqual({ written: [], warnings: [] });
    expect(existsSync(join(root, "workflow-graphs"))).toBe(false);
  });
});
