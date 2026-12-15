/**
 * The admin API's durable workflow catalogue and graphs (#435 Phase 3, slice 3):
 * `GET /workflows` lists the registry, `GET /workflows/:name/graph` serves the
 * registered version's committed graph (404 for an unknown name or a missing
 * file), `GET /workflows/:name/detail` feeds the definition view's panels, and
 * `GET /workflow-runs/:id/graph` answers a YAML run with no graph.
 *
 * The parked-run case through a real engine is in
 * `tests/workflows/durable/bridge.test.ts` (on every database leg).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { createAdminRoutes, type AdminConfig } from "#src/admin/routes.js";
import type { SessionSource } from "#src/admin/sessions.js";
import type { StateDb } from "#src/state/db.js";
import { builtInDurableWorkflows } from "#src/workflows/durable/workflows/index.js";
import type { DurableGraphSource } from "#src/workflows/durable/graph-catalog.js";
import { makeTestDb } from "../helpers/state-db.js";

const noSessions = {
  listSessionIds: async () => [],
  exists: async () => false,
  getSessionMeta: async () => null,
  read: async () => [],
  getFilePath: async () => null,
  normalizeRawLine: () => [],
} as unknown as SessionSource;

/** A registered workflow nobody committed a graph for. */
const ungraphed = defineWorkflow({
  name: "ungraphed",
  version: "3",
  options: z.object({ model: z.string().default("m") }),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run() {
    return { success: true, summary: "" };
  },
});

let db: StateDb;
const dirs: string[] = [];

function app(source: Partial<DurableGraphSource> = {}) {
  const durableGraphs: DurableGraphSource = {
    engine: "durable",
    definitions: () => [...builtInDurableWorkflows, ungraphed],
    run: async () => undefined,
    options: (name) => (name === "ungraphed" ? { model: "m" } : undefined),
    ...source,
  };
  const config: AdminConfig = {
    stateDir: "/tmp",
    sessionsDir: "/tmp/sessions",
    adminPassword: "",
    adminSecret: "s",
    durableGraphs,
  };
  return createAdminRoutes(db, noSessions, noSessions, config);
}

const get = async (a: ReturnType<typeof app>, path: string) => a.fetch(new Request(`http://localhost${path}`));

beforeEach(async () => {
  db = await makeTestDb();
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("GET /workflows with the durable registry", () => {
  it("lists every registered workflow with its version, park points and whether a graph is committed", async () => {
    const res = await get(app(), "/workflows");
    expect(res.status).toBe(200);
    const { workflows } = (await res.json()) as {
      workflows: { name: string; version: string; engine: string; hasGraph: boolean; parks: { kind: string; label: string }[]; source?: string }[];
    };
    expect(workflows.map((w) => w.name)).toEqual([...builtInDurableWorkflows.map((d) => d.name), "ungraphed"].sort());
    expect(workflows.every((w) => w.engine === "durable")).toBe(true);
    const build = workflows.find((w) => w.name === "build")!;
    expect(build).toMatchObject({ version: "1", hasGraph: true, source: "src/workflows/durable/workflows/build.ts" });
    expect(build.parks).toContainEqual({ kind: "approval", label: "approval:post_architect" });
    expect(workflows.find((w) => w.name === "issue-triage")?.parks).toEqual([]);
    expect(workflows.find((w) => w.name === "ungraphed")).toMatchObject({ hasGraph: false, parks: [] });
  });
});

describe("GET /workflows/:name/graph", () => {
  it("returns the registered version's graph document", async () => {
    const res = await get(app(), "/workflows/build/graph");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { schemaVersion: number; workflows: { name: string; version: string }[] };
    expect(doc.schemaVersion).toBe(1);
    expect(doc.workflows).toHaveLength(1);
    expect(doc.workflows[0]).toMatchObject({ name: "build", version: "1" });
  });

  it("404s an unknown name, and a registered workflow with no committed graph", async () => {
    expect((await get(app(), "/workflows/nope/graph")).status).toBe(404);
    const res = await get(app(), "/workflows/ungraphed/graph");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ version: "3" });
  });

  it("reads the version the registry names, from the configured directory", async () => {
    const empty = mkdtempSync(join(tmpdir(), "ll-graphs-"));
    dirs.push(empty);
    expect((await get(app({ graphsDir: empty }), "/workflows/build/graph")).status).toBe(404);
  });
});

describe("GET /workflows/:name/detail", () => {
  it("carries the registry entry, policy, kill switch and resolved options", async () => {
    const res = await get(app(), "/workflows/ungraphed/detail");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      workflow: { name: "ungraphed", version: "3", hasGraph: false, policy: { gitAccess: "read" } },
      enabled: true,
      options: { model: "m" },
    });
    expect((await get(app(), "/workflows/nope/detail")).status).toBe(404);
  });
});

describe("GET /workflow-runs/:id/graph", () => {
  it("answers a YAML run (no engine) with no graph, labelled with its engine", async () => {
    await db.runs.createRun({
      id: "run-yaml",
      workflowName: "build",
      triggerId: "acme/w#1",
      owner: "acme",
      repo: "w",
      issueNumber: 1,
      currentPhase: "architect",
      status: "succeeded",
      startedAt: new Date().toISOString(),
    });
    const res = await get(app(), "/workflow-runs/run-yaml/graph");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ engine: "yaml", graph: null, attempts: [] });
    expect((await get(app(), "/workflow-runs/missing/graph")).status).toBe(404);
  });
});
