/**
 * `graph-catalog.ts`: the committed graphs as the admin API serves them
 * (#435 Phase 3, slice 3).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { builtInDurableWorkflows } from "#src/workflows/durable/workflows/index.js";
import {
  clearGraphCacheForTest,
  graphAttempts,
  liveRunStatus,
  lookupGraph,
  missingGraphs,
  overlayGraphs,
  staleOverlayGraphs,
  readGraphDocument,
  summarizeDurableWorkflow,
} from "#src/workflows/durable/graph-catalog.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  clearGraphCacheForTest();
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "ll-graphs-"));
  dirs.push(d);
  return d;
};

describe("graph catalog", () => {
  it("every built-in port has its registered version committed (no boot warning)", () => {
    expect(missingGraphs(builtInDurableWorkflows)).toEqual([]);
  });

  it("reports a registered workflow with no graph file", () => {
    expect(missingGraphs([{ name: "build", version: "1" }, { name: "x", version: "2" }], tempDir())).toEqual([
      { name: "build", version: "1" },
      { name: "x", version: "2" },
    ]);
  });

  it("an unreadable graph file is no document, not a crash", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "bad@1.json"), "{ not json");
    expect(readGraphDocument("bad", "1", dir)).toBeUndefined();
  });

  describe("overlay graphs (#435 Phase 6, slice 4)", () => {
    const doc = (name: string, version: string, sourceHash?: string) =>
      JSON.stringify({ schemaVersion: 1, ...(sourceHash ? { sourceHash } : {}), workflows: [{ name, version, file: `workflows/${name}.ts`, graph: { nodes: [] } }] });
    const setup = () => {
      const overlay = tempDir();
      const dir = join(overlay, "workflow-graphs");
      mkdirSync(dir);
      const graphs = overlayGraphs(overlay, [
        { definition: { name: "pr-review", version: "1-fork.2" }, hash: "h2" },
        { definition: { name: "release-notes", version: "3" }, hash: "r3" },
      ]);
      return { dir, graphs };
    };

    it("serves an overlay workflow's graph only when its source hash matches the loaded file", () => {
      const { dir, graphs } = setup();
      writeFileSync(join(dir, "pr-review@1-fork.2.json"), doc("pr-review", "1-fork.2", "h2"));
      writeFileSync(join(dir, "release-notes@3.json"), doc("release-notes", "3", "stale"));
      expect(lookupGraph("pr-review", "1-fork.2", { overlay: graphs })?.sourceHash).toBe("h2");
      expect(lookupGraph("release-notes", "3", { overlay: graphs })).toBeUndefined();
      expect(staleOverlayGraphs(graphs)).toEqual([{ name: "release-notes", version: "3" }]);
    });

    it("a missing overlay graph is no graph (never the built-in's), and one with no hash is stale", () => {
      const { dir, graphs } = setup();
      expect(lookupGraph("pr-review", "1-fork.2", { overlay: graphs })).toBeUndefined();
      writeFileSync(join(dir, "pr-review@1-fork.2.json"), doc("pr-review", "1-fork.2"));
      clearGraphCacheForTest();
      expect(lookupGraph("pr-review", "1-fork.2", { overlay: graphs })).toBeUndefined();
    });

    it("an older version: the overlay's graph when there is one, else the committed one (the replaced built-in's runs)", () => {
      const { dir, graphs } = setup();
      writeFileSync(join(dir, "pr-review@1-fork.1.json"), doc("pr-review", "1-fork.1", "h1"));
      expect(lookupGraph("pr-review", "1-fork.1", { overlay: graphs })?.sourceHash).toBe("h1");
      expect(lookupGraph("pr-review", "1", { overlay: graphs })?.workflows[0]?.name).toBe("pr-review");
      expect(lookupGraph("pr-review", "1", { overlay: graphs })?.sourceHash).toBeUndefined();
    });

    it("a workflow the overlay does not supply reads the committed graphs", () => {
      const { graphs } = setup();
      expect(lookupGraph("build", "1", { overlay: graphs })?.workflows[0]?.name).toBe("build");
    });
  });

  it("summarizes a port from its graph: park points, steps, source", () => {
    const build = builtInDurableWorkflows.find((d) => d.name === "build")!;
    const summary = summarizeDurableWorkflow(build, readGraphDocument("build", "1"));
    expect(summary.hasGraph).toBe(true);
    expect(summary.steps).toBeGreaterThan(0);
    expect(summary.parks.map((p) => p.kind)).toContain("approval");
    expect(summarizeDurableWorkflow(build, undefined)).toMatchObject({ hasGraph: false, parks: [] });
  });

  it("names each attempt as its graph node and keeps what the kernel recorded", () => {
    const at = new Date("2026-12-15T10:00:00Z");
    const out = graphAttempts([
      { stepName: "approval:post_architect:request", kind: "function", status: "completed", createdAt: at, startedAt: at, finishedAt: null },
      { stepName: "architect:resume:1", kind: "function", status: "running" },
      { stepName: "reviewer_fix_1", kind: "function", status: "completed", error: null },
    ]);
    expect(out.map((a) => [a.stepName, a.recordedName])).toEqual([
      ["approval:post_architect", "approval:post_architect:request"],
      ["architect", "architect:resume:1"],
      ["reviewer_fix_1", "reviewer_fix_1"],
    ]);
    expect(out[0]).toMatchObject({ createdAt: at.toISOString(), startedAt: at.toISOString() });
    expect(out[0]).not.toHaveProperty("finishedAt");
    expect(out[2]).not.toHaveProperty("error");
  });

  it("maps engine run statuses onto the overlay's words", () => {
    expect(liveRunStatus("parked")).toBe("sleeping");
    expect(liveRunStatus("cancelled")).toBe("canceled");
    expect(liveRunStatus("completed")).toBe("completed");
    expect(liveRunStatus("running")).toBe("running");
  });
});
