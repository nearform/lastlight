/**
 * `runDurableWorkflow`, the evals harness's entry onto the durable engine
 * (#435 Phase 3, slice 1): a real built-in port, run to completion over an
 * in-memory StateDb, reported in the YAML `WorkflowResult` shape evals read.
 */
import { describe, expect, it } from "vitest";
import type { AgentPort, ExecutorConfig } from "lastlight-workflow-engine";
import { getDurableWorkflow, runDurableWorkflow } from "#src/workflows/durable/evals.js";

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
    const agent = agentReplying("labelled it\nTRIAGE_COMPLETE repo=acme/widgets triaged=1 labelled=1 commented=0");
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
