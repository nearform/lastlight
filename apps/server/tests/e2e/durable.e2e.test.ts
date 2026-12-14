/**
 * Scenario d — a durable workflow (#435) through the real server, and the
 * Phase 1 exit proof: a parked run whose workspace is deleted resumes on its
 * own edits.
 *
 *   POST /api/run → dispatchWorkflow (durable branch) → queued row →
 *   admission → engine run → `plan` turn (writes plan.md, uncommitted) →
 *   gate: pauseForApproval + the "review" comment, park-point checkpoint →
 *   restartServer() + DELETE the workspace → approve via the admin API →
 *   re-admission delivers the decision → `build` turn on a fresh clone, which
 *   the checkpoint rebuilt: it must read plan.md → succeeded.
 *
 * Runs with `durable.enabled: true` and the fixture registered through
 * `startServer`'s `durableWorkflows`; everything else is the production boot.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { startHarness, type Harness } from "./harness.js";

const PLAN = "# Durable plan\n\nmultiply goes next to add.\n";
const ISSUE = { number: 7, title: "Durable demo", body: "demo", labels: [] as string[] };

const demo = defineWorkflow({
  name: "durable-demo",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read", workspace: "per-run" },
  async run(ctx) {
    await ctx.agent("plan", { prompt: "prompts/durable-demo.md", model: "scripted/durable-plan", access: "read" });
    const d = await ctx.approval("plan", { summary: "Approve the plan?", message: "Plan ready, review it: {{approvalId}}" });
    if (!d.approved) return { success: false, summary: `rejected: ${d.reason ?? ""}` };
    const r = await ctx.agent("build", { prompt: "prompts/durable-demo.md", model: "scripted/durable-build", access: "read" });
    return { success: r.success, summary: "built on the restored plan" };
  },
});

const usage = { input: 100, output: 10 };

describe("e2e: durable workflow (gate, restart, workspace deleted while parked)", () => {
  let h: Harness;
  const scripts: ScriptHandle[] = [];

  beforeAll(async () => {
    h = await startHarness({
      scenario: "durable",
      github: { issues: [ISSUE] },
      config: { durable: { enabled: true } },
      durableWorkflows: [demo],
      overlayFiles: { "workflows/prompts/durable-demo.md": "Work on {{owner}}/{{repo}}#{{issueNumber}}.\n" },
    });
    scripts.push(
      registerScript("durable-plan", [
        { toolCalls: [{ name: "write", args: { path: "plan.md", content: PLAN } }], usage },
        { text: "Plan written.", usage },
      ]),
      registerScript("durable-build", [
        { toolCalls: [{ name: "bash", args: { command: "cat plan.md && git status --porcelain" } }], usage },
        {
          text: "Built.",
          usage,
          expect: (ctx) => {
            const seen = JSON.stringify(ctx.toolResults);
            if (!seen.includes("multiply goes next to add")) throw new Error(`plan.md was not restored: ${seen.slice(0, 800)}`);
            // Restored as the run left it: uncommitted.
            if (!seen.includes("?? plan.md")) throw new Error(`plan.md is not an uncommitted edit: ${seen.slice(0, 800)}`);
          },
        },
      ]),
    );
  }, 120_000);

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("parks at its gate, survives a restart and a deleted workspace, and finishes on its own edits", async () => {
    await h.admin.run("durable-demo", { repo: h.fullName, issueNumber: ISSUE.number, prePopulateBranch: "main" });

    const parked = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "durable-demo" && r.status === "paused"),
      { label: "the durable run to park at its gate" },
    );
    expect(parked.engine).toBe("durable");
    const taskId = (parked.context as { taskId: string }).taskId;
    const workspace = join(h.root, "state", "sandboxes", taskId);
    expect(existsSync(workspace)).toBe(true);

    const [approval] = (await h.admin.approvals()).filter((a) => a.workflowRunId === parked.id);
    expect(approval).toMatchObject({ gate: "plan", status: "pending" });
    // The gate's message went to the issue, with its approval id. The bridge
    // flips the row to `paused` BEFORE it posts the message, so wait for the
    // comment rather than read it at the instant the row parked (a slow CI
    // runner read `[]` here).
    const gateComments = () =>
      h.github.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/issues/${ISSUE.number}/comments`));
    await h.waitForRun((runs) => (JSON.stringify(gateComments()).includes(approval!.id) ? runs[0] : undefined), {
      label: "the gate message to reach the issue",
    });
    expect(JSON.stringify(gateComments())).toContain(approval!.id);
    // The park point checkpointed the plan turn's edits.
    const blobs = join(h.root, "state", "blobs", "runs", parked.id, "checkpoints");
    expect(readdirSync(blobs).length).toBeGreaterThan(0);

    await h.restartServer();
    rmSync(workspace, { recursive: true, force: true });

    const res = await h.admin.respond(approval!.id, "approved");
    // Re-queued and admitted before the answer (a free slot): resumed.
    expect(res).toMatchObject({ status: "approved", resume: "resumed" });

    const done = await h.waitForRun(
      (runs) => runs.find((r) => r.id === parked.id && (r.status === "succeeded" || r.status === "failed")),
      { label: "the durable run to finish" },
    );
    expect(done.status, JSON.stringify(done.context)).toBe("succeeded");

    // Every scripted turn ran, and none failed its expectations.
    for (const sc of scripts) sc.assertConsumed();

    const history = await h.recordHistory();
    expect(history.runs).toEqual([
      expect.objectContaining({
        workflow: "durable-demo",
        status: "succeeded",
        executions: [
          { skill: "durable-demo:plan", success: true },
          { skill: "durable-demo:build", success: true },
        ],
        approvals: [{ gate: "plan", status: "approved" }],
      }),
    ]);
  }, 240_000);
});
