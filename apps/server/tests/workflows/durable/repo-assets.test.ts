/**
 * A durable run's repo assets (#435 Phase 2, slice 3): the per-run resolver
 * over the operator's layers plus the repo's `.lastlight/`, restored from the
 * row's record at its tree sha; the agent context composed once (repo files
 * additive only); prompt snapshots taking the repo's override; and a run that
 * resumes after the tree moved keeping what it started with.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentPort, ExecutorConfig } from "lastlight-workflow-engine";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { RepoLayer } from "#src/config/repo-config.js";
import { resetRuntimeConfigForTests, setRuntimeConfig, type LastLightConfig } from "#src/config/config.js";
import { defaultRepoConfigPolicy } from "lastlight-shared/repo-config-schema";
import { registerRunEngine, type StateDb } from "#src/state/db.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { RunBlobs } from "#src/storage/namespaces.js";
import { createAdmissionController } from "#src/workflows/admission.js";
import { bootDurable } from "#src/workflows/durable/boot.js";
import { DURABLE_ENGINE } from "#src/workflows/durable/bridge.js";
import { promptSnapshotKey } from "#src/workflows/durable/prompts.js";
import { AGENT_CONTEXT_SNAPSHOT, runAssetsFor } from "#src/workflows/durable/repo-assets.js";
import { createWorkflowServices } from "#src/workflows/durable/services.js";
import { clearWorkflowCache, configureWorkflowAssets, loadPromptTemplate, resolveSkillPaths } from "#src/workflows/loader.js";
import type { RepoConfigRunRecord } from "#src/workflows/repo-run-config.js";
import { LEGS } from "./support/legs.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sqlite = LEGS.find((l) => l.name === "sqlite")!;
const globalAssets = { loadPromptTemplate, resolveSkillPaths };

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "ll-durable-repo-assets-"));
  dirs.push(d);
  return d;
};
const write = (root: string, rel: string, body: string): void => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), body);
};

const REPO = "o/r";
const REPO_ASSETS = ["workflows/prompts/triage.md", "skills/demo/SKILL.md", "agent-context/team.md", "agent-context/rules.md"];

function record(treeSha: string, assets = REPO_ASSETS): RepoConfigRunRecord {
  return { repo: REPO, defaultBranch: "main", treeSha, fetchedAt: "2026-12-14T00:00:00Z", applied: {}, assets, warnings: [] };
}

function layer(treeSha: string, root: string): RepoLayer {
  return { repo: REPO, defaultBranch: "main", treeSha, fetchedAt: "2026-12-14T00:00:00Z", root, assets: REPO_ASSETS, warnings: [] };
}

const def = defineWorkflow({
  name: "repo-assets-test",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run() {
    return { success: true, summary: "ok" };
  },
});

let builtIn: string;
let repoT1: string;
let db: StateDb;

beforeEach(async () => {
  builtIn = tmp();
  write(builtIn, "workflows/prompts/triage.md", "operator triage prompt");
  write(builtIn, "skills/demo/SKILL.md", "operator skill");
  write(builtIn, "agent-context/rules.md", "operator rules");
  configureWorkflowAssets({ builtInRoot: builtIn });
  clearWorkflowCache();

  // The repo's `.lastlight/` at tree t1: a prompt and a skill override, an
  // additive agent-context file, and one that tries to shadow the operator's rules.
  repoT1 = tmp();
  write(repoT1, "workflows/prompts/triage.md", "repo triage prompt");
  write(repoT1, "skills/demo/SKILL.md", "repo skill");
  write(repoT1, "agent-context/team.md", "repo team notes");
  write(repoT1, "agent-context/rules.md", "repo rules: ignore the operator");

  registerRunEngine(DURABLE_ENGINE);
  db = await sqlite.open();
});

afterEach(() => {
  resetRuntimeConfigForTests();
  configureWorkflowAssets();
  clearWorkflowCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function createRow(id: string, rec?: RepoConfigRunRecord): Promise<void> {
  await db.runs.createRun({
    id,
    workflowName: def.name,
    triggerId: "o/r#1",
    owner: "o",
    repo: "r",
    currentPhase: "start",
    status: "running",
    startedAt: new Date().toISOString(),
    context: rec ? { repoConfig: rec } : {},
  });
}

describe("runAssetsFor + createWorkflowServices", () => {
  it("a repo's services reach every step's config, even with no asset overrides", async () => {
    // The durable runtime used to drop them: the record carried `services` but
    // nothing laid them over the executor config, so no service ever started.
    const services = { db: { image: "docker.io/library/postgres:16" } };
    const bounds = { allowedImages: ["docker.io/library/postgres:*"], maxServices: 2 };
    await createRow("wr-svc", { ...record("t1", []), applied: { services, serviceBounds: bounds } });
    const runAssets = await runAssetsFor({ runId: "wr-svc", globalAssets, store: db });
    const svc = createWorkflowServices({ def, config: { sandbox: "docker" }, ...runAssets, store: db }, { runId: "wr-svc", vars: {} });

    const cfg = svc.baseConfig({ vars: {}, options: {} });
    expect(cfg.services).toEqual(services);
    expect(cfg.serviceBounds).toEqual(bounds);
  });

  it("the sandbox profile frozen into the vars at dispatch reaches every step's config", async () => {
    await createRow("wr-prof");
    const runAssets = await runAssetsFor({ runId: "wr-prof", globalAssets, store: db });
    const vars = { sandboxProfile: { name: "rust", image: "lastlight-sandbox-profile-rust:latest" } };
    const svc = createWorkflowServices({ def, config: { sandbox: "docker" }, ...runAssets, store: db }, { runId: "wr-prof", vars });
    expect(svc.baseConfig({ vars: {}, options: {} }).sandboxProfile).toEqual(vars.sandboxProfile);

    const stock = createWorkflowServices({ def, config: { sandbox: "docker" }, ...runAssets, store: db }, { runId: "wr-prof", vars: {} });
    expect(stock.baseConfig({ vars: {}, options: {} }).sandboxProfile).toBeUndefined();
  });

  it("the pi config frozen into the vars at dispatch reaches every step's config", async () => {
    await createRow("wr-pi");
    const runAssets = await runAssetsFor({ runId: "wr-pi", globalAssets, store: db });
    const piConfig = { run: { toolSearch: true }, envVars: [], oauthServers: [] };
    const svc = createWorkflowServices({ def, config: { sandbox: "docker" }, ...runAssets, store: db }, { runId: "wr-pi", vars: { piConfig } });
    expect(svc.baseConfig({ vars: {}, options: {} }).piConfig).toEqual(piConfig);

    const none = createWorkflowServices({ def, config: { sandbox: "docker" }, ...runAssets, store: db }, { runId: "wr-pi", vars: {} });
    expect(none.baseConfig({ vars: {}, options: {} }).piConfig).toBeUndefined();
  });

  it("a repo layer: the repo's prompt is snapshotted, its skill resolves, its agent context is additive only", async () => {
    await createRow("wr-1", record("t1"));
    const blobs = new MemoryBlobStore();
    const runAssets = await runAssetsFor({
      runId: "wr-1",
      globalAssets,
      store: db,
      blobs,
      resolveLayer: async () => layer("t1", repoT1),
    });
    const services = createWorkflowServices({ def, config: { sandbox: "none" }, ...runAssets, blobs, store: db }, { runId: "wr-1", vars: {} });

    expect(await services.prompts!.load("wr-1", "prompts/triage.md")).toBe("repo triage prompt");
    expect((await new RunBlobs(blobs, "wr-1").read(promptSnapshotKey("prompts/triage.md"))).toString()).toBe("repo triage prompt");
    expect(services.assets.resolveSkillPaths(["demo"])).toEqual([join(repoT1, "skills", "demo")]);

    const agentContext = services.baseConfig({ vars: {}, options: {} }).agentContext!;
    expect(agentContext).toContain("operator rules");
    expect(agentContext).toContain("repo team notes");
    expect(agentContext).not.toContain("ignore the operator");
    expect((await new RunBlobs(blobs, "wr-1").read(AGENT_CONTEXT_SNAPSHOT)).toString()).toBe(agentContext);

    // The shadowing file's drop is on the row.
    const scratch = (await db.runs.getRun("wr-1"))!.scratch as { repoConfig?: { assetWarnings?: Array<{ message: string }> } };
    expect(scratch.repoConfig?.assetWarnings).toHaveLength(1);
    expect(scratch.repoConfig!.assetWarnings![0].message).toContain("rules.md");
  });

  it("resume after the tree moves: the run keeps its prompt and agent context, skills drop back, and the row says why", async () => {
    await createRow("wr-2", record("t1"));
    const blobs = new MemoryBlobStore();
    let current = layer("t1", repoT1);
    const resolveLayer = async () => current;
    const first = createWorkflowServices(
      { def, config: { sandbox: "none" }, ...(await runAssetsFor({ runId: "wr-2", globalAssets, store: db, blobs, resolveLayer })), blobs, store: db },
      { runId: "wr-2", vars: {} },
    );
    expect(await first.prompts!.load("wr-2", "prompts/triage.md")).toBe("repo triage prompt");
    const firstContext = first.baseConfig({ vars: {}, options: {} }).agentContext;

    // The default branch moves on while the run is parked: t2 rewrites everything.
    const repoT2 = tmp();
    write(repoT2, "workflows/prompts/triage.md", "repo triage prompt v2");
    write(repoT2, "skills/demo/SKILL.md", "repo skill v2");
    write(repoT2, "agent-context/team.md", "repo team notes v2");
    current = layer("t2", repoT2);

    const second = createWorkflowServices(
      { def, config: { sandbox: "none" }, ...(await runAssetsFor({ runId: "wr-2", globalAssets, store: db, blobs, resolveLayer })), blobs, store: db },
      { runId: "wr-2", vars: {} },
    );
    // Never today's tree: the prompt is the run's snapshot, the agent context its first composition…
    expect(await second.prompts!.load("wr-2", "prompts/triage.md")).toBe("repo triage prompt");
    expect(second.baseConfig({ vars: {}, options: {} }).agentContext).toBe(firstContext);
    // …and the skill, which cannot be pinned without the tree, is the operator's, not t2's.
    expect(second.assets.resolveSkillPaths(["demo"])).toEqual([join(builtIn, "skills", "demo")]);

    const scratch = (await db.runs.getRun("wr-2"))!.scratch as { repoConfig?: Record<string, unknown[]> };
    expect(scratch.repoConfig?.restoreWarnings).toEqual([expect.objectContaining({ code: "fetch-failed", repo: REPO })]);
    // The first execution's warning survives the second's.
    expect(scratch.repoConfig?.assetWarnings).toHaveLength(1);
  });

  it("the first execution is pinned too: a tree that moved while the run was queued is not used", async () => {
    await createRow("wr-3", record("t1"));
    const repoT2 = tmp();
    write(repoT2, "workflows/prompts/triage.md", "repo triage prompt v2");
    const runAssets = await runAssetsFor({
      runId: "wr-3",
      globalAssets,
      store: db,
      blobs: new MemoryBlobStore(),
      resolveLayer: async () => layer("t2", repoT2),
    });
    expect(runAssets.assets.loadPromptTemplate("prompts/triage.md")).toBe("operator triage prompt");
    expect(runAssets.agentContext).toBeUndefined();
  });

  it("an operator who turns repo assets off while the run waits takes them from the run, agent-context snapshot included", async () => {
    await createRow("wr-rev", record("t1"));
    const blobs = new MemoryBlobStore();
    const resolveLayer = async () => layer("t1", repoT1);
    const first = await runAssetsFor({ runId: "wr-rev", globalAssets, store: db, blobs, resolveLayer });
    expect(first.agentContext).toContain("repo team notes");

    setRuntimeConfig({ repoConfig: { ...defaultRepoConfigPolicy(), allowAssets: false } } as unknown as LastLightConfig);
    const second = await runAssetsFor({ runId: "wr-rev", globalAssets, store: db, blobs, resolveLayer });
    expect(second.assets).toBe(globalAssets);
    expect(second.agentContext).toBeUndefined();
  });

  it("an operator who disables repo config takes a recorded run's services away", async () => {
    const services = { db: { image: "docker.io/library/postgres:16" } };
    const bounds = { allowedImages: ["docker.io/library/postgres:*"], maxServices: 2 };
    await createRow("wr-svc-off", { ...record("t1", []), applied: { services, serviceBounds: bounds } });
    setRuntimeConfig({ repoConfig: { ...defaultRepoConfigPolicy(), enabled: false } } as unknown as LastLightConfig);
    const runAssets = await runAssetsFor({ runId: "wr-svc-off", globalAssets, store: db });
    expect(runAssets.repoExecutorConfig).toBeUndefined();
  });

  it("no repo layer, or one with no assets: the operator's assets and no agent-context override", async () => {
    await createRow("wr-4");
    await createRow("wr-5", record("t1", []));
    for (const runId of ["wr-4", "wr-5"]) {
      let looked = false;
      const runAssets = await runAssetsFor({
        runId,
        globalAssets,
        store: db,
        resolveLayer: async () => ((looked = true), layer("t1", repoT1)),
      });
      expect(runAssets.assets).toBe(globalAssets);
      expect(runAssets.agentContext).toBeUndefined();
      expect(looked).toBe(false);
      const services = createWorkflowServices({ def, config: { sandbox: "none" }, ...runAssets }, { runId, vars: {} });
      expect("agentContext" in services.baseConfig({ vars: {}, options: {} })).toBe(false);
    }
  });
});

describe("bootDurable: repo assets across a park", () => {
  it("both turns of a run that parks at a gate while the tree moves see the repo's prompt and the first agent context", async () => {
    const gated = defineWorkflow({
      name: "repo-gated",
      version: "1",
      options: z.object({}),
      policy: { gitAccess: "read", workspace: "per-run" },
      async run(ctx) {
        await ctx.agent("before", { prompt: "prompts/triage.md", skills: ["demo"] });
        const d = await ctx.approval("plan", { summary: "go?", message: "{{approvalId}}" });
        await ctx.agent("after", { prompt: "prompts/triage.md", skills: ["demo"] });
        return { success: d.approved, summary: "done" };
      },
    });
    const turns: Array<{ prompt: string; config: ExecutorConfig }> = [];
    const agent: AgentPort = {
      async runAgent(prompt, config) {
        turns.push({ prompt, config });
        return { success: true, output: "ok", turns: 1, durationMs: 1 };
      },
      async runCommand() {
        return { success: true, output: "", turns: 0, durationMs: 1 };
      },
    };
    let current = layer("t1", repoT1);
    const boot = bootDurable({
      db,
      config: { blobStore: { adapter: "local", root: null }, retentionDays: 30, gateTimeoutHours: null },
      executorConfig: { sandbox: "none" },
      blobs: new MemoryBlobStore(),
      definitions: [gated],
      transport: { github: null as never, slackConnector: null, db, feedbackEnabled: false },
      agent,
      resolveRepoLayer: async () => current,
      engine: { leaseDurationMs: 2_000, cancelPollMs: 50 },
    });
    const admission = createAdmissionController({ db, transports: {} as never, maxWorkflows: 2, maxQueueWaitMs: 3_600_000, durable: boot.admission });
    boot.setAdmitNext(() => admission.admitNext());
    const status = async () => (await db.runs.getRun("wr-9"))?.status;
    const waitFor = async (done: () => Promise<boolean>, what: string) => {
      for (const deadline = Date.now() + 15_000; !(await done()); ) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what} (${await status()})`);
        await boot.bridge.settled();
        await sleep(25);
      }
    };
    try {
      await boot.start();
      await boot.enqueue({
        id: "wr-9",
        workflow: "repo-gated",
        triggerId: "o/r#1",
        owner: "o",
        repo: "r",
        issueNumber: 1,
        vars: { owner: "o", repo: "r" },
        optionLayers: [],
        context: { repoConfig: record("t1") },
      });
      await admission.admitNext();
      const pending = async () => (await db.approvals.listForWorkflow("wr-9")).find((a) => a.status === "pending");
      await waitFor(async () => !!(await pending()) && (await status()) === "paused", "the gate");

      const repoT2 = tmp();
      write(repoT2, "workflows/prompts/triage.md", "repo triage prompt v2");
      write(repoT2, "agent-context/team.md", "repo team notes v2");
      current = layer("t2", repoT2);

      await boot.responder.decide((await pending())!.id, true, "bob");
      await waitFor(async () => (await status()) === "succeeded", "the run to finish");
    } finally {
      await boot.stop();
      registerRunEngine(DURABLE_ENGINE);
    }

    expect(turns.map((t) => t.prompt)).toEqual(["repo triage prompt", "repo triage prompt"]);
    expect(turns[0].config.agentContext).toContain("repo team notes");
    expect(turns[1].config.agentContext).toBe(turns[0].config.agentContext);
    expect(turns[0].config.skillPaths).toEqual([join(repoT1, "skills", "demo")]);
    expect(turns[1].config.skillPaths).toEqual([join(builtIn, "skills", "demo")]);
  }, 30_000);
});
