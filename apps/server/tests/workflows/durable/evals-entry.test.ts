/**
 * `runDurableWorkflow`, the evals harness's entry onto the durable engine
 * (#435 Phase 3, slice 1): a real built-in port, run to completion over an
 * in-memory StateDb, reported in the YAML `WorkflowResult` shape evals read.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentPort, ExecutorConfig } from "lastlight-workflow-engine";
import { getDurableWorkflow, resolveEvalWorkflow, runDurableWorkflow } from "#src/workflows/durable/evals.js";
import { overlaySourceHash } from "#src/workflows/overlay/load.js";

const config = { models: { default: "openai/default-model", triage: "openai/triage-model" }, variants: {} };
const executorConfig: ExecutorConfig = { sandbox: "none" };
const vars = { owner: "acme", repo: "widgets", issueNumber: 7, taskId: "widgets-7-triage" };

function agentReplying(output: string, success = true): AgentPort & { configs: ExecutorConfig[] } {
  const configs: ExecutorConfig[] = [];
  return {
    configs,
    async runAgent(_prompt, cfg) {
      configs.push(cfg);
      return { success, output, turns: 2, durationMs: 5, stopReason: success ? "completed" : "error_agent", ...(success ? {} : { error: "boom" }) };
    },
    async runCommand() {
      throw new Error("issue-triage runs no command");
    },
  };
}

describe("runDurableWorkflow", () => {
  it("runs a built-in port to completion and reports each turn with its model, bracketed by the hooks", async () => {
    // Only the sign-off: nothing for the harness to apply (no GitHub here).
    const agent = agentReplying("TRIAGE_COMPLETE repo=acme/widgets triaged=1 labelled=1 commented=0");
    const events: string[] = [];
    const wf = await runDurableWorkflow({
      workflow: "issue-triage",
      vars,
      config,
      executorConfig,
      agent,
      hooks: {
        onStepStart: (s) => void events.push(`start:${s}`),
        onStepEnd: (s, r) => void events.push(`end:${s}:${r.success}`),
      },
    });
    expect(wf.success).toBe(true);
    expect(wf.blocked).toBe(false);
    expect(wf.phases).toEqual([
      expect.objectContaining({ phase: "triage", success: true, model: "openai/triage-model", output: expect.stringContaining("TRIAGE_COMPLETE") }),
    ]);
    expect(events).toEqual(["start:triage", "end:triage:true"]);
    expect(wf.outcome?.summary).toMatch(/1 triaged, 1 labelled/);
  });

  it("reports a failed turn as an unsuccessful run, not a throw", async () => {
    const wf = await runDurableWorkflow({ workflow: "issue-triage", vars, config, executorConfig, agent: agentReplying("", false) });
    expect(wf.success).toBe(false);
    expect(wf.error).toBe("boom");
    expect(wf.phases).toEqual([expect.objectContaining({ phase: "triage", success: false, error: "boom" })]);
  });

  it("fails the run when the turn misses its completion marker", async () => {
    const wf = await runDurableWorkflow({ workflow: "issue-triage", vars, config, executorConfig, agent: agentReplying("done, I think") });
    expect(wf.success).toBe(false);
    expect(wf.error).toMatch(/TRIAGE_COMPLETE/);
  });

  it("knows every built-in port by name and refuses an unknown one", async () => {
    expect(getDurableWorkflow("pr-review")?.name).toBe("pr-review");
    await expect(runDurableWorkflow({ workflow: "nope", vars, config, executorConfig })).rejects.toThrow(/no built-in durable workflow/);
  });
});

// ── An evals workspace's own workflows (#435 Phase 6, slice 5) ─────────────

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fresh workspace per test: Node and vite cache a module by URL. */
function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "lastlight-evals-ws-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** What `lastlight fork issue-triage` writes, plus an operator edit to the summary. */
function triageFork(): string {
  const source = readFileSync(join(SERVER, "workflow-sources/issue-triage@1.ts"), "utf8");
  return source
    .replace('version: "1",', 'version: "1-fork.1",\n  forkedFrom: { workflow: "issue-triage", version: "1" },')
    .replace("summary: `Triaged:", "summary: `Fork triaged:");
}

const addedWorkflow = `
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { z } from "zod";
export const definition = defineWorkflow({
  name: "triage-digest",
  version: "3",
  options: z.object({ heading: z.string().default("Digest") }),
  policy: { gitAccess: "read", workspace: "per-run" },
  assets: { prompts: [], skills: ["issue-triage"] },
  async run(ctx) {
    const r = await ctx.agent("digest", { skills: ["issue-triage"], context: ["owner", "repo"] });
    return { success: r.success, summary: ctx.options.heading + ": " + r.output };
  },
});
`;

describe("runDurableWorkflow over an evals workspace", () => {
  it("runs a fork in place of the built-in, stamped with its version, forkedFrom and source hash", async () => {
    const ws = workspace({ "workflows/issue-triage.ts": triageFork() });
    const wf = await runDurableWorkflow({
      workflow: "issue-triage",
      overlayDir: ws,
      vars,
      config,
      executorConfig,
      agent: agentReplying("TRIAGE_COMPLETE repo=acme/widgets triaged=1 labelled=1 commented=0"),
    });
    expect(wf.success).toBe(true);
    expect(wf.outcome?.summary).toMatch(/^Fork triaged: 1 triaged/);
    expect(wf.workflow).toEqual({
      name: "issue-triage",
      version: "1-fork.1",
      origin: "overlay",
      hash: overlaySourceHash(join(ws, "workflows/issue-triage.ts")),
      forkedFrom: { workflow: "issue-triage", version: "1" },
    });
  });

  it("runs an added workflow with the workspace config's workflows.<name> block over its options", async () => {
    const ws = workspace({ "workflows/triage-digest.ts": addedWorkflow });
    const wf = await runDurableWorkflow({
      workflow: "triage-digest",
      overlayDir: ws,
      vars,
      config: { ...config, workflows: { "triage-digest": { heading: "Weekly" } } },
      executorConfig,
      agent: agentReplying("three issues"),
    });
    expect(wf.success).toBe(true);
    expect(wf.outcome?.summary).toBe("Weekly: three issues");
    expect(wf.workflow).toMatchObject({ name: "triage-digest", version: "3", origin: "overlay", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it("refuses a workflows.<name> block the workflow does not declare, as boot does", async () => {
    const ws = workspace({ "workflows/triage-digest.ts": addedWorkflow });
    await expect(
      runDurableWorkflow({
        workflow: "triage-digest",
        overlayDir: ws,
        vars,
        config: { ...config, workflows: { "triage-digest": { headline: "typo" } } },
        executorConfig,
        agent: agentReplying("x"),
      }),
    ).rejects.toThrow(/workflows\.triage-digest.*headline/);
  });

  it("refuses a fork that keeps the built-in's version", async () => {
    const source = readFileSync(join(SERVER, "workflow-sources/issue-triage@1.ts"), "utf8");
    const ws = workspace({ "workflows/issue-triage.ts": source });
    await expect(resolveEvalWorkflow("issue-triage", ws)).rejects.toThrow(/keeps its version "1"/);
  });

  it("stamps a built-in with the hash of its shipped source snapshot", async () => {
    const r = await resolveEvalWorkflow("issue-triage");
    expect(r?.stamp).toEqual({
      name: "issue-triage",
      version: "1",
      origin: "built-in",
      hash: overlaySourceHash(join(SERVER, "workflow-sources/issue-triage@1.ts")),
    });
  });
});
