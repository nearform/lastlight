/**
 * `WorkflowRunStore` — CRUD, the queue lifecycle, the repo-scoped reads, the
 * five named atomic ops and the terminal-transition observer.
 *
 * Bodies moved verbatim from the pre-Phase-3 `tests/state/db.test.ts` and
 * `tests/state/workflow-run-store.test.ts`. The one test those files held that
 * is genuinely sqlite-only — the boot compat step's `owner` backfill, which
 * drives `applyLegacySqliteCompat` over a raw libsql handle — lives in
 * `tests/state/repo-normalization.test.ts` instead.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { randomUUID } from "crypto";
import { sql } from "drizzle-orm";
import type { StateDb } from "#src/state/db.js";
import { makeOpSerializer } from "#src/state/client.js";
import { run as runSql } from "#src/state/dialect.js";
import type { ApprovalStore } from "#src/state/approval-store.js";
import {
  ADMIT_PRIORITY,
  ApprovalNotPendingError,
  ForeignEngineRunError,
  WorkflowRunStore,
  isOwnedRun,
  registerRunEngine,
  resetRunEnginesForTest,
} from "#src/state/workflow-run-store.js";
import type { MakeDb, SuiteOpts } from "../store-suite.js";

export function runWorkflowRunsSuite(makeDb: MakeDb, _opts: SuiteOpts): void {
  describe("WorkflowRunStore", () => {
    let db: StateDb;

    beforeEach(async () => {
      db = await makeDb();
    });

    /** Create a fresh run and return its id. */
    async function makeRun(
      overrides: Partial<Parameters<WorkflowRunStore["createRun"]>[0]> = {},
    ): Promise<string> {
      const id = randomUUID();
      await db.runs.createRun({
        id,
        workflowName: "explore",
        triggerId: `slack:${id}`,
        currentPhase: "socratic",
        status: "running",
        startedAt: new Date().toISOString(),
        ...overrides,
      });
      return id;
    }

    describe("latestForTriggers", () => {
      it("returns the NEWEST run per trigger, in one pass", async () => {
        const older = await makeRun({
          triggerId: "acme/widget#1",
          workflowName: "build",
          startedAt: "2026-01-01T00:00:00.000Z",
          status: "failed",
        });
        const newer = await makeRun({
          triggerId: "acme/widget#1",
          workflowName: "build",
          startedAt: "2026-02-01T00:00:00.000Z",
          status: "running",
        });
        await makeRun({ triggerId: "acme/widget#2", startedAt: "2026-01-15T00:00:00.000Z" });

        const found = await db.runs.latestForTriggers(["acme/widget#1", "acme/widget#2"]);

        expect(found.size).toBe(2);
        expect(found.get("acme/widget#1")!.id).toBe(newer);
        expect(found.get("acme/widget#1")!.id).not.toBe(older);
      });

      it("omits a trigger with no runs rather than mapping it to null", async () => {
        await makeRun({ triggerId: "acme/widget#1" });

        const found = await db.runs.latestForTriggers(["acme/widget#1", "acme/widget#404"]);

        expect([...found.keys()]).toEqual(["acme/widget#1"]);
      });

      it("returns an empty map for an empty id list, with no query", async () => {
        expect((await db.runs.latestForTriggers([])).size).toBe(0);
      });

      it("narrows to the requested statuses", async () => {
        await makeRun({
          triggerId: "acme/widget#1",
          status: "succeeded",
          startedAt: "2026-02-01T00:00:00.000Z",
        });
        const live = await makeRun({
          triggerId: "acme/widget#1",
          status: "running",
          startedAt: "2026-01-01T00:00:00.000Z",
        });

        const found = await db.runs.latestForTriggers(["acme/widget#1"], {
          statuses: ["queued", "running", "paused"],
        });

        expect(found.get("acme/widget#1")!.id).toBe(live);
      });

      it("narrows to the requested workflow names", async () => {
        const build = await makeRun({
          triggerId: "acme/widget#1",
          workflowName: "build",
          startedAt: "2026-01-01T00:00:00.000Z",
        });
        await makeRun({
          triggerId: "acme/widget#1",
          workflowName: "issue-triage",
          startedAt: "2026-02-01T00:00:00.000Z",
        });

        const found = await db.runs.latestForTriggers(["acme/widget#1"], { workflowNames: ["build"] });

        expect(found.get("acme/widget#1")!.id).toBe(build);
      });

      it("omits the heavy JSON columns the board never reads", async () => {
        await makeRun({
          triggerId: "acme/widget#1",
          context: { blob: "x".repeat(1000) },
        });

        const run = (await db.runs.latestForTriggers(["acme/widget#1"])).get("acme/widget#1")!;

        // `context` / `scratch` are multi-MB on a build run; the board renders
        // neither, and selecting them turns a 50-card page into a huge payload.
        expect(run.context).toBeUndefined();
        expect(run.scratch).toBeUndefined();
        expect(run.workflowName).toBe("explore");
      });

      it("chunks past the per-statement parameter limit — 250 ids still resolve", async () => {
        const ids = Array.from({ length: 250 }, (_, i) => `acme/widget#${i}`);
        // Two real rows, at opposite ends of the id list, so a chunking bug that
        // dropped either the first or the last chunk fails here.
        await makeRun({ triggerId: ids[0]!, startedAt: "2026-01-01T00:00:00.000Z" });
        await makeRun({ triggerId: ids[249]!, startedAt: "2026-01-02T00:00:00.000Z" });

        const found = await db.runs.latestForTriggers(ids);

        expect(found.size).toBe(2);
        expect(found.has(ids[0]!)).toBe(true);
        expect(found.has(ids[249]!)).toBe(true);
      });
    });

    describe("workflow_runs CRUD", () => {
      it("creates a workflow run and retrieves it by ID", async () => {
        const id = randomUUID();
        const now = new Date().toISOString();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#1",
          repo: "repo",
          issueNumber: 1,
          currentPhase: "phase_0",
          status: "running",
          context: { branch: "lastlight/1-test" },
          startedAt: now,
          finishedAt: undefined,
        });

        const run = await db.runs.getRun(id);
        expect(run).not.toBeNull();
        expect(run!.id).toBe(id);
        expect(run!.workflowName).toBe("build");
        expect(run!.triggerId).toBe("owner/repo#1");
        expect(run!.repo).toBe("repo");
        expect(run!.issueNumber).toBe(1);
        expect(run!.currentPhase).toBe("phase_0");
        expect(run!.status).toBe("running");
        expect(run!.phaseHistory).toEqual([]);
        expect(run!.context).toEqual({ branch: "lastlight/1-test" });
      });

      it("returns null for a non-existent ID", async () => {
        expect(await db.runs.getRun("no-such-id")).toBeNull();
      });

      it("updates phase and appends to phase_history", async () => {
        const id = randomUUID();
        const now = new Date().toISOString();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#2",
          currentPhase: "phase_0",
          status: "running",
          startedAt: now,
        });

        const entry = { phase: "guardrails", timestamp: new Date().toISOString(), success: true, summary: "READY" };
        await db.runs.appendPhase(id, "guardrails", entry);

        const run = await db.runs.getRun(id);
        expect(run!.currentPhase).toBe("guardrails");
        expect(run!.phaseHistory).toHaveLength(1);
        expect(run!.phaseHistory[0]).toEqual(entry);
      });

      it("appends multiple phase history entries", async () => {
        const id = randomUUID();
        const now = new Date().toISOString();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#3",
          currentPhase: "phase_0",
          status: "running",
          startedAt: now,
        });

        await db.runs.appendPhase(id, "guardrails", { phase: "guardrails", timestamp: now, success: true });
        await db.runs.appendPhase(id, "architect", { phase: "architect", timestamp: now, success: true });
        await db.runs.appendPhase(id, "executor", { phase: "executor", timestamp: now, success: true });

        const run = await db.runs.getRun(id);
        expect(run!.currentPhase).toBe("executor");
        expect(run!.phaseHistory).toHaveLength(3);
        expect(run!.phaseHistory.map((e) => e.phase)).toEqual(["guardrails", "architect", "executor"]);
      });

      it("finishes a workflow run with succeeded status", async () => {
        const id = randomUUID();
        const now = new Date().toISOString();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#4",
          currentPhase: "executor",
          status: "running",
          startedAt: now,
        });

        await db.runs.finishRun(id, "succeeded");
        const run = await db.runs.getRun(id);
        expect(run!.status).toBe("succeeded");
        expect(run!.finishedAt).toBeTruthy();
      });

      it("refuses to flip a PAUSED run to succeeded, but still fails or cancels it", async () => {
        // A paused run is waiting on a human. `succeeded` aimed at it is a caller
        // that mistook a gate stop for a finish — honouring it strands the
        // approval and fires the terminal observers.
        const id = randomUUID();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#6",
          currentPhase: "waiting_approval",
          status: "paused",
          startedAt: new Date().toISOString(),
        });
        const observed: string[] = [];
        db.runs.addTerminalObserver((_run, status) => observed.push(status));

        await db.runs.finishRun(id, "succeeded", { terminalMarker: { phase: "complete" } });
        let run = await db.runs.getRun(id);
        expect(run!.status).toBe("paused");
        expect(run!.finishedAt).toBeFalsy();
        expect(run!.phaseHistory.map((p) => p.phase)).not.toContain("complete");
        expect(observed).toEqual([]);

        await db.runs.finishRun(id, "cancelled");
        run = await db.runs.getRun(id);
        expect(run!.status).toBe("cancelled");
        expect(observed).toEqual(["cancelled"]);
      });

      it("refuses to flip a CANCELLED run to failed or succeeded", async () => {
        // A superseding review cancels the row and kills the sandbox; the killed
        // phase then fails and the runner's `failWorkflow` finishes the run
        // `failed`. Honouring that hid the cancel from the scheduler, and the
        // dead run carried on through its remaining phases.
        const id = randomUUID();
        await db.runs.createRun({
          id,
          workflowName: "pr-review",
          triggerId: "owner/repo#8",
          currentPhase: "select",
          status: "running",
          startedAt: new Date().toISOString(),
        });
        await db.runs.cancelRun(id);
        const observed: string[] = [];
        db.runs.addTerminalObserver((_run, status) => observed.push(status));

        await db.runs.finishRun(id, "failed", { error: "Sandbox agent failed (exit 137): no output" });
        await db.runs.finishRun(id, "succeeded");
        const run = await db.runs.getRun(id);
        expect(run!.status).toBe("cancelled");
        expect(run!.context?.error).toBeUndefined();
        expect(observed).toEqual([]);
      });

      it("finishes a workflow run with failed status", async () => {
        const id = randomUUID();
        const now = new Date().toISOString();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#5",
          currentPhase: "architect",
          status: "running",
          startedAt: now,
        });

        await db.runs.finishRun(id, "failed", { error: "some error" });
        const run = await db.runs.getRun(id);
        expect(run!.status).toBe("failed");
        expect(run!.finishedAt).toBeTruthy();
      });
    });

    describe("node_statuses store removed (issue #94)", () => {
      it("no longer exposes updateNodeStatus and getWorkflowRun has no nodeStatuses", async () => {
        const id = randomUUID();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#77",
          currentPhase: "phase_0",
          status: "running",
          startedAt: new Date().toISOString(),
        });
        expect((db as unknown as Record<string, unknown>).updateNodeStatus).toBeUndefined();
        const run = await db.runs.getRun(id);
        expect(run).not.toBeNull();
        expect((run as unknown as Record<string, unknown>).nodeStatuses).toBeUndefined();
      });
    });

    describe("getWorkflowRunByTrigger", () => {
      it("returns the active run for a trigger", async () => {
        const id = randomUUID();
        const now = new Date().toISOString();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#10",
          currentPhase: "executor",
          status: "running",
          startedAt: now,
        });

        const run = await db.runs.getByTrigger("owner/repo#10");
        expect(run).not.toBeNull();
        expect(run!.id).toBe(id);
      });

      it("ignores failed or succeeded runs", async () => {
        const id = randomUUID();
        const now = new Date().toISOString();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#11",
          currentPhase: "executor",
          status: "running",
          startedAt: now,
        });
        await db.runs.finishRun(id, "failed");

        expect(await db.runs.getByTrigger("owner/repo#11")).toBeNull();
      });

      it("returns null when no run exists for trigger", async () => {
        expect(await db.runs.getByTrigger("owner/repo#999")).toBeNull();
      });

      it("returns the most recent active run when multiple exist", async () => {
        const id1 = randomUUID();
        const id2 = randomUUID();

        await db.runs.createRun({
          id: id1,
          workflowName: "build",
          triggerId: "owner/repo#12",
          currentPhase: "guardrails",
          status: "running",
          startedAt: new Date(Date.now() - 1000).toISOString(),
        });
        await db.runs.createRun({
          id: id2,
          workflowName: "build",
          triggerId: "owner/repo#12",
          currentPhase: "architect",
          status: "running",
          startedAt: new Date().toISOString(),
        });

        const run = await db.runs.getByTrigger("owner/repo#12");
        expect(run!.id).toBe(id2);
      });
    });

    describe("activeWorkflowRuns", () => {
      it("returns only running and paused runs", async () => {
        const now = new Date().toISOString();

        const runningId = randomUUID();
        await db.runs.createRun({ id: runningId, workflowName: "build", triggerId: "t1", currentPhase: "guardrails", status: "running", startedAt: now });

        const failedId = randomUUID();
        await db.runs.createRun({ id: failedId, workflowName: "build", triggerId: "t2", currentPhase: "executor", status: "running", startedAt: now });
        await db.runs.finishRun(failedId, "failed");

        const active = await db.runs.listActive();
        expect(active.map((r) => r.id)).toContain(runningId);
        expect(active.map((r) => r.id)).not.toContain(failedId);
      });
    });

    describe("recentWorkflowRuns", () => {
      it("respects limit and orders by started_at DESC", async () => {
        const now = Date.now();
        for (let i = 0; i < 5; i++) {
          await db.runs.createRun({
            id: randomUUID(),
            workflowName: "build",
            triggerId: `t${i}`,
            currentPhase: "phase_0",
            status: "running",
            startedAt: new Date(now + i * 1000).toISOString(),
          });
        }

        const runs = await db.runs.listRecent(3);
        expect(runs).toHaveLength(3);
        // Most recent first
        expect(runs[0]!.startedAt >= runs[1]!.startedAt).toBe(true);
        expect(runs[1]!.startedAt >= runs[2]!.startedAt).toBe(true);
      });
    });

    describe("cancelWorkflowRun", () => {
      it("sets status to cancelled", async () => {
        const id = randomUUID();
        const now = new Date().toISOString();
        await db.runs.createRun({ id, workflowName: "build", triggerId: "t-cancel", currentPhase: "executor", status: "running", startedAt: now });
        await db.runs.cancelRun(id);

        const run = await db.runs.getRun(id);
        expect(run!.status).toBe("cancelled");
        expect(run!.finishedAt).toBeTruthy();
      });
    });

    describe("pauseWorkflowRun", () => {
      it("sets status to paused", async () => {
        const id = randomUUID();
        await db.runs.createRun({ id, workflowName: "build", triggerId: "t-pause", currentPhase: "architect", status: "running", startedAt: new Date().toISOString() });
        await db.runs.setPaused(id);

        const run = await db.runs.getRun(id);
        expect(run!.status).toBe("paused");
      });
    });

    describe("context JSON round-trip", () => {
      it("stores and retrieves complex context objects", async () => {
        const id = randomUUID();
        const context = { branch: "lastlight/42-my-feature", taskId: "repo-42", models: { architect: "claude-opus-4-6" } };
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#42",
          currentPhase: "phase_0",
          status: "running",
          context,
          startedAt: new Date().toISOString(),
        });

        const run = await db.runs.getRun(id);
        expect(run!.context).toEqual(context);
      });

      it("handles runs without context", async () => {
        const id = randomUUID();
        await db.runs.createRun({
          id,
          workflowName: "build",
          triggerId: "owner/repo#43",
          currentPhase: "phase_0",
          status: "running",
          startedAt: new Date().toISOString(),
        });

        const run = await db.runs.getRun(id);
        expect(run!.context).toBeUndefined();
      });
    });

    describe("actor logging (issue #205)", () => {
      it("persists triggered_by / trigger_actor_type and surfaces them on read", async () => {
        const id = await makeRun({ triggeredBy: "octocat", triggerActorType: "github" });
        const run = await db.runs.getRun(id);
        expect(run?.triggeredBy).toBe("octocat");
        expect(run?.triggerActorType).toBe("github");
      });

      it("surfaces the actor on the paginated list() rows too", async () => {
        await makeRun({ triggeredBy: "alice", triggerActorType: "cli" });
        const { runs } = await db.runs.list();
        expect(runs[0]?.triggeredBy).toBe("alice");
        expect(runs[0]?.triggerActorType).toBe("cli");
      });

      it("leaves the actor undefined when not supplied (additive, back-compat)", async () => {
        const run = await db.runs.getRun(await makeRun());
        expect(run?.triggeredBy).toBeUndefined();
        expect(run?.triggerActorType).toBeUndefined();
      });
    });

    describe("foreign-engine runs — the rollback guard (#435)", () => {
      // A row a NEWER engine wrote must be invisible to every lifecycle path
      // of this build, so rolling back never re-runs it on the wrong engine.
      // Display and lock reads still see it. (`durable` is built in since the
      // #435 Phase 3 cut-over, so the foreign engine here is a future one.)
      const foreign = { engine: "next-engine" };

      async function pendingGate(runId: string): Promise<string> {
        const id = randomUUID();
        await db.approvals.create({
          id,
          workflowRunId: runId,
          gate: "post_architect",
          summary: "Plan ready",
          kind: "approve",
          createdAt: new Date().toISOString(),
        });
        return id;
      }

      it("round-trips the engine, and a row without one reads as owned", async () => {
        const mine = await makeRun();
        const theirs = await makeRun(foreign);
        expect((await db.runs.getRun(mine))!.engine).toBeUndefined();
        expect((await db.runs.getRun(theirs))!.engine).toBe("next-engine");
        expect(isOwnedRun((await db.runs.getRun(mine))!)).toBe(true);
        expect(isOwnedRun((await db.runs.getRun(theirs))!)).toBe(false);
      });

      it("keeps foreign runs out of the concurrency cap and the admission queue", async () => {
        await makeRun({ status: "running" });
        await makeRun({ ...foreign, status: "running" });
        const queuedMine = await makeRun({ status: "queued" });
        const queuedTheirs = await makeRun({ ...foreign, status: "queued" });

        expect(await db.runs.countRunning()).toBe(1);
        expect((await db.runs.listQueued()).map((r) => r.id)).toEqual([queuedMine]);
        expect(await db.runs.admitRun(queuedTheirs)).toBe(0);
        expect(await db.runs.expireQueued(queuedTheirs, "ttl")).toBe(0);
        expect(await db.runs.requeue(queuedTheirs)).toBe(0);
        expect((await db.runs.getRun(queuedTheirs))!.status).toBe("queued");
      });

      it("refuses every status transition on a foreign run", async () => {
        const running = await makeRun({ ...foreign, status: "running" });
        const paused = await makeRun({ ...foreign, status: "paused" });
        const failed = await makeRun({ ...foreign, status: "failed" });

        expect(await db.runs.requeueRunning(running)).toBe(0);
        await db.runs.setPaused(running);
        await db.runs.finishRun(running, "failed", { error: "boom" });
        expect(await db.runs.cancelRun(running)).toBe(false);
        expect((await db.runs.getRun(running))!.status).toBe("running");

        await db.runs.setRunning(paused);
        expect((await db.runs.getRun(paused))!.status).toBe("paused");

        expect(await db.runs.restartRun(failed)).toBe(0);
        expect((await db.runs.getRun(failed))!.status).toBe("failed");
      });

      it("still cancels an owned run and reports it", async () => {
        const mine = await makeRun({ status: "running" });
        expect(await db.runs.cancelRun(mine)).toBe(true);
        expect((await db.runs.getRun(mine))!.status).toBe("cancelled");
      });

      it("rolls back a gate op on a foreign run, leaving the gate pending", async () => {
        const runId = await makeRun({ ...foreign, status: "paused", currentPhase: "waiting_approval" });
        const approvalId = await pendingGate(runId);

        await expect(db.runs.resolveGateAndResume(approvalId, "bob")).rejects.toBeInstanceOf(ForeignEngineRunError);
        await expect(db.runs.resolveGateAndFail(approvalId, "bob", "no")).rejects.toBeInstanceOf(ForeignEngineRunError);
        await expect(
          db.runs.resolveReplyGateAndResume(runId, approvalId, "hi", "bob", { socratic: {} }),
        ).rejects.toBeInstanceOf(ForeignEngineRunError);

        expect((await db.approvals.getById(approvalId))!.status).toBe("pending");
        expect((await db.runs.getRun(runId))!.status).toBe("paused");
      });

      it("still shows a foreign run to display and lock reads", async () => {
        const id = await makeRun({ ...foreign, triggerId: "acme/widget#9", workflowName: "pr-review" });
        expect((await db.runs.listActive()).map((r) => r.id)).toContain(id);
        expect((await db.runs.getByTrigger("acme/widget#9"))!.id).toBe(id);
        expect((await db.runs.activeForTrigger(["pr-review"], "acme/widget#9"))?.id).toBe(id);
      });
    });

    describe("pauseForApproval", () => {
      it("creates the approval, appends the marker, merges scratch, and pauses — in one step", async () => {
        const runId = await makeRun();
        const approvalId = randomUUID();
        await db.runs.pauseForApproval(
          runId,
          {
            id: approvalId,
            workflowRunId: runId,
            gate: "post_architect",
            summary: "Plan ready",
            kind: "approve",
            artifact: "architect-plan.md",
            createdAt: new Date().toISOString(),
          },
          { phase: "waiting_approval", summary: "Waiting for approval: post_architect" },
          { socratic: { iteration: 2 } },
        );

        const run = await db.runs.getRun(runId);
        expect(run!.status).toBe("paused");
        expect(run!.currentPhase).toBe("waiting_approval");
        expect(run!.phaseHistory.at(-1)!.phase).toBe("waiting_approval");
        expect(run!.scratch).toEqual({ socratic: { iteration: 2 } });

        const approval = await db.approvals.getById(approvalId);
        expect(approval!.status).toBe("pending");
        expect(approval!.gate).toBe("post_architect");
        expect(approval!.artifact).toBe("architect-plan.md");
      });

      it("rolls back the phase-history append when the approval store throws (injected collaborator)", async () => {
        // Build a second store over the SAME client so we can inject a fake
        // ApprovalStore whose create() throws as the last txn step. The throw
        // rejects the async transaction callback, which is what makes Drizzle roll
        // the whole thing back.
        const runId = await makeRun({
          workflowName: "build",
          triggerId: "owner/repo#1",
          currentPhase: "architect",
          status: "running",
        });

        const throwingApprovals = {
          create() {
            throw new Error("approval insert failed");
          },
        } as unknown as ApprovalStore;
        const runs = new WorkflowRunStore(db.client, {
          approvals: throwingApprovals,
          serialize: makeOpSerializer(),
        });

        await expect(
          runs.pauseForApproval(
            runId,
            {
              id: randomUUID(),
              workflowRunId: runId,
              gate: "post_architect",
              summary: "Plan ready",
              createdAt: new Date().toISOString(),
            },
            { phase: "waiting_approval" },
          ),
        ).rejects.toThrow("approval insert failed");

        // The appendPhase that ran before the throwing collaborator must be rolled
        // back: the run is still running with empty phase history.
        const run = await db.runs.getRun(runId);
        expect(run!.status).toBe("running");
        expect(run!.phaseHistory).toEqual([]);
      });
    });

    describe("finishRun with a terminal marker", () => {
      it("appends the on_success phase marker and flips status in one step", async () => {
        const runId = await makeRun();
        await db.runs.finishRun(runId, "succeeded", {
          terminalMarker: { phase: "done", summary: "PR #5" },
        });

        const run = await db.runs.getRun(runId);
        expect(run!.status).toBe("succeeded");
        expect(run!.finishedAt).toBeTruthy();
        expect(run!.currentPhase).toBe("done");
        const last = run!.phaseHistory.at(-1)!;
        expect(last.phase).toBe("done");
        expect(last.summary).toBe("PR #5");
        expect(last.success).toBe(true);
      });

      it("plain finish (no marker) flips status without touching phase history", async () => {
        const runId = await makeRun();
        await db.runs.finishRun(runId, "failed", { error: "boom" });

        const run = await db.runs.getRun(runId);
        expect(run!.status).toBe("failed");
        expect(run!.phaseHistory).toEqual([]);
        expect(run!.context).toEqual({ error: "boom" });
      });
    });

    describe("resolveGateAndResume — approve path", () => {
      it("approves the gate and enqueues the run, bumping enqueued_at but not the displayed duration (#519)", async () => {
        // A build that paused at a gate ten minutes ago, then gets approved: the
        // duration the dashboard shows must survive approve→admit, not recount
        // from the approval (cliftonc #519 review).
        const startMs = Date.now() - 600_000; // 10 min ago
        const runId = await makeRun({ status: "paused", startedAt: new Date(startMs).toISOString() });
        const approvalId = randomUUID();
        await db.approvals.create({
          id: approvalId,
          workflowRunId: runId,
          gate: "post_architect",
          summary: "Plan ready",
          createdAt: new Date().toISOString(),
        });

        const result = await db.runs.resolveGateAndResume(approvalId, "bob");

        // ENQUEUES for the admission controller (which owns the cap and does the
        // resume) — not a straight flip to running.
        expect(result!.id).toBe(runId);
        expect(result!.status).toBe("queued");
        // The duration the dashboard renders still reflects the 10-min-ago start...
        const displayedMs = Date.parse(result!.updatedAt) - Date.parse(result!.startedAt);
        expect(displayedMs).toBeGreaterThanOrEqual(600_000);
        // ...and the enqueue clock is stamped fresh so the queue TTL restarts.
        expect(Date.parse(result!.enqueuedAt!)).toBeGreaterThan(startMs);
        const approval = await db.approvals.getById(approvalId);
        expect(approval!.status).toBe("approved");
        expect(approval!.respondedBy).toBe("bob");
      });

      it("throws on an unknown approval id", async () => {
        await expect(db.runs.resolveGateAndResume("no-such-approval", "bob")).rejects.toThrow();
      });

      it("does not resume a stale approval that was already resolved", async () => {
        const runId = await makeRun({ status: "paused" });
        const approvalId = randomUUID();
        await db.approvals.create({
          id: approvalId,
          workflowRunId: runId,
          gate: "post_architect",
          summary: "Plan ready",
          createdAt: new Date().toISOString(),
        });

        await db.runs.resolveGateAndFail(approvalId, "carol", "plan incomplete");

        // A TYPED error, so the dispatcher distinguishes this expected race via
        // instanceof rather than a brittle message match (#519 review).
        await expect(db.runs.resolveGateAndResume(approvalId, "bob")).rejects.toBeInstanceOf(
          ApprovalNotPendingError,
        );
        expect((await db.runs.getRun(runId))!.status).toBe("failed");
        expect((await db.approvals.getById(approvalId))!.status).toBe("rejected");
      });
    });

    describe("resolveGateAndFail — reject path", () => {
      it("does not fail a stale approval that was already approved", async () => {
        const runId = await makeRun({ status: "paused" });
        const approvalId = randomUUID();
        await db.approvals.create({
          id: approvalId,
          workflowRunId: runId,
          gate: "post_architect",
          summary: "Plan ready",
          createdAt: new Date().toISOString(),
        });

        await db.runs.resolveGateAndResume(approvalId, "bob");

        await expect(db.runs.resolveGateAndFail(approvalId, "carol", "too late")).rejects.toThrow(
          "not pending",
        );
        expect((await db.runs.getRun(runId))!.status).toBe("queued"); // approve enqueued it
        expect((await db.approvals.getById(approvalId))!.status).toBe("approved");
      });

      it("rejects the gate and fails the run", async () => {
        const runId = await makeRun({ status: "paused" });
        const approvalId = randomUUID();
        await db.approvals.create({
          id: approvalId,
          workflowRunId: runId,
          gate: "post_architect",
          summary: "Plan ready",
          createdAt: new Date().toISOString(),
        });

        const run = await db.runs.resolveGateAndFail(approvalId, "carol", "plan incomplete");

        expect(run!.id).toBe(runId);
        expect(run!.status).toBe("failed");
        const approval = await db.approvals.getById(approvalId);
        expect(approval!.status).toBe("rejected");
        expect(approval!.respondedBy).toBe("carol");
        expect(approval!.response).toBe("plan incomplete");
        expect((await db.runs.getRun(runId))!.context).toEqual({ error: "Rejected: plan incomplete" });
      });

      it("records a fallback error annotation when rejection has no reason", async () => {
        const runId = await makeRun({ status: "paused" });
        const approvalId = randomUUID();
        await db.approvals.create({
          id: approvalId,
          workflowRunId: runId,
          gate: "post_architect",
          summary: "Plan ready",
          createdAt: new Date().toISOString(),
        });

        const run = await db.runs.resolveGateAndFail(approvalId, "carol");

        expect(run!.status).toBe("failed");
        expect(run!.context).toEqual({ error: "Rejected: no reason given" });
      });
    });

    describe("resolveReplyGateAndResume — the socratic explore-reply atomic op", () => {
      it("resolves the reply gate, merges scratch, and sets the run running in one step", async () => {
        const runId = await makeRun({ status: "paused" });
        const approvalId = randomUUID();
        await db.approvals.create({
          id: approvalId,
          workflowRunId: runId,
          gate: "socratic_1",
          summary: "What problem are we solving?",
          kind: "reply",
          createdAt: new Date().toISOString(),
        });

        const scratchPatch = { socratic: { qa: [{ question: "Q1", answer: "A1" }] } };
        const run = await db.runs.resolveReplyGateAndResume(
          runId,
          approvalId,
          "A1",
          "alice",
          scratchPatch,
        );

        // Returns the resumed run
        expect(run).not.toBeNull();
        expect(run!.id).toBe(runId);
        expect(run!.status).toBe("running");

        // Gate resolved with the reply text recorded
        const approval = await db.approvals.getById(approvalId);
        expect(approval!.status).toBe("approved");
        expect(approval!.response).toBe("A1");
        expect(approval!.respondedBy).toBe("alice");

        // Scratch merged
        const reloaded = await db.runs.getRun(runId);
        expect(reloaded!.status).toBe("running");
        expect(reloaded!.scratch).toEqual(scratchPatch);
      });

      it("double-reply concurrency guard: a second resolve throws and leaves the run paused", async () => {
        const runId = await makeRun({ status: "paused" });
        const approvalId = randomUUID();
        await db.approvals.create({
          id: approvalId,
          workflowRunId: runId,
          gate: "socratic_1",
          summary: "Q",
          kind: "reply",
          createdAt: new Date().toISOString(),
        });

        await db.runs.resolveReplyGateAndResume(runId, approvalId, "first", "alice", {});
        await db.runs.setPaused(runId); // pretend it paused again on the next iteration

        // A racing second reply against the already-resolved gate must not resume.
        await expect(
          db.runs.resolveReplyGateAndResume(runId, approvalId, "second", "bob", {}),
        ).rejects.toThrow();
        expect((await db.runs.getRun(runId))!.status).toBe("paused");
      });

      it("rolls back the gate resolution when the scratch patch is not serializable", async () => {
        const runId = await makeRun({ status: "paused" });
        const approvalId = randomUUID();
        await db.approvals.create({
          id: approvalId,
          workflowRunId: runId,
          gate: "socratic_1",
          summary: "Q",
          kind: "reply",
          createdAt: new Date().toISOString(),
        });

        // A BigInt makes JSON.stringify throw mid-transaction (natural poison input).
        const poison = { socratic: { n: BigInt(1) } } as unknown as Record<string, unknown>;
        await expect(
          db.runs.resolveReplyGateAndResume(runId, approvalId, "A1", "alice", poison),
        ).rejects.toThrow();

        // Nothing applied: gate still pending, run still paused, scratch untouched.
        expect((await db.approvals.getById(approvalId))!.status).toBe("pending");
        const reloaded = await db.runs.getRun(runId);
        expect(reloaded!.status).toBe("paused");
        expect(reloaded!.scratch).toBeUndefined();
      });
    });

    describe("restartRun — retry a failed run", () => {
      it("flips failed→running, clears finished_at and context.error, bumps restart_count", async () => {
        const runId = await makeRun();
        // Simulate a failed run: finishRun writes status, finished_at and the
        // context.error annotation.
        await db.runs.finishRun(runId, "failed", { error: "boom" });
        const failed = (await db.runs.getRun(runId))!;
        expect(failed.status).toBe("failed");
        expect(failed.finishedAt).toBeTruthy();
        expect(failed.context).toEqual({ error: "boom" });

        const changed = await db.runs.restartRun(runId);
        expect(changed).toBe(1);

        const restarted = (await db.runs.getRun(runId))!;
        expect(restarted.status).toBe("running");
        expect(restarted.finishedAt).toBeFalsy();
        // The stale error annotation is gone so the row no longer reads "failed at".
        expect(restarted.context).toEqual({});
        expect(restarted.restartCount).toBe(1);
      });

      it("preserves context (taskId, branch) and scratch across the restart", async () => {
        const runId = await makeRun({
          context: { taskId: "acme-1-explore-abcd1234", branch: "lastlight/1-foo", owner: "acme" },
          scratch: { socratic: { qa: [{ question: "Q1", answer: "A1" }] } },
        });
        await db.runs.finishRun(runId, "failed", { error: "read_context crashed" });

        expect(await db.runs.restartRun(runId)).toBe(1);

        const restarted = (await db.runs.getRun(runId))!;
        expect(restarted.context).toEqual({
          taskId: "acme-1-explore-abcd1234",
          branch: "lastlight/1-foo",
          owner: "acme",
        });
        expect(restarted.scratch).toEqual({ socratic: { qa: [{ question: "Q1", answer: "A1" }] } });
      });

      it("is a compare-and-set: a non-retryable run is not restarted (0 rows changed)", async () => {
        // A running run — the concurrency guard: a second retry click after the
        // first already flipped it to running must not re-dispatch.
        const runId = await makeRun({ status: "running" });
        expect(await db.runs.restartRun(runId)).toBe(0);
        expect((await db.runs.getRun(runId))!.status).toBe("running");

        // A succeeded run is likewise untouched.
        const doneId = await makeRun({ status: "succeeded" });
        expect(await db.runs.restartRun(doneId)).toBe(0);
        expect((await db.runs.getRun(doneId))!.status).toBe("succeeded");
      });

      it("retries a queue-dropped 'cancelled' run and clears the drop reason", async () => {
        // A run TTL-expired from the queue after a server death is `cancelled` with
        // a `context.error` drop reason. It must be retryable (the reported bug).
        const runId = await makeRun({ status: "queued" });
        expect(await db.runs.expireQueued(runId, "dropped from queue after waiting too long")).toBe(1);
        const cancelled = (await db.runs.getRun(runId))!;
        expect(cancelled.status).toBe("cancelled");
        expect(cancelled.context).toEqual({ error: "dropped from queue after waiting too long" });

        expect(await db.runs.restartRun(runId)).toBe(1);
        const restarted = (await db.runs.getRun(runId))!;
        expect(restarted.status).toBe("running");
        expect(restarted.finishedAt).toBeFalsy();
        expect(restarted.context).toEqual({});
        expect(restarted.restartCount).toBe(1);
      });
    });

    describe("enqueued_at — the admission clock split from started_at (#519)", () => {
      it("createRun stamps enqueued_at for a run born queued, and leaves it unset otherwise", async () => {
        const start = new Date(Date.now() - 120_000).toISOString();
        const queued = await makeRun({ status: "queued", startedAt: start });
        const running = await makeRun({ status: "running", startedAt: start });
        // A fresh over-cap run enters the queue at its start, so the TTL clock begins there.
        expect((await db.runs.getRun(queued))!.enqueuedAt).toBe(start);
        // A run created running has no queue clock yet.
        expect((await db.runs.getRun(running))!.enqueuedAt).toBeUndefined();
      });
    });

    describe("requeue — refresh a queued orphan's clock on boot", () => {
      it("bumps enqueued_at without moving the DISPLAYED duration (#519)", async () => {
        // Regression: the dashboard shows a run's duration as (end − started_at)
        // (WorkflowList `elapsed`, HomePage). A requeue used to re-stamp
        // started_at, collapsing that duration toward zero. It must not.
        const startMs = Date.now() - 3_600_000; // started an hour ago
        const runId = await makeRun({ status: "queued", startedAt: new Date(startMs).toISOString() });
        expect(await db.runs.requeue(runId)).toBe(1);
        const r = (await db.runs.getRun(runId))!;
        expect(r.status).toBe("queued");
        // The duration the dashboard would render still reflects the real start,
        // ~1h — not reset to ~0.
        const displayedMs = Date.parse(r.updatedAt) - Date.parse(r.startedAt);
        expect(displayedMs).toBeGreaterThanOrEqual(3_600_000);
        // ...while the queue clock the TTL reads DID advance (fresh wait window),
        // so the stable duration isn't merely "nothing changed".
        expect(Date.parse(r.enqueuedAt!)).toBeGreaterThan(startMs);
      });

      it("is a CAS on status='queued' — a running run is untouched (0 rows)", async () => {
        const runId = await makeRun({ status: "running" });
        expect(await db.runs.requeue(runId)).toBe(0);
        expect((await db.runs.getRun(runId))!.status).toBe("running");
      });
    });

    describe("requeueRunning — backpressure requeue on quota rejection", () => {
      it("flips running→queued, stamping enqueued_at without moving the DISPLAYED duration (#519)", async () => {
        const id = "run-bp-1";
        const startMs = Date.now() - 3_600_000; // 1h ago
        await db.runs.createRun({
          id, workflowName: "build", triggerId: "t1", owner: "o", repo: "r",
          issueNumber: 1, currentPhase: "phase_0", status: "running",
          startedAt: new Date(startMs).toISOString(),
        } as any);

        const changed = await db.runs.requeueRunning(id);

        expect(changed).toBe(1);
        const after = (await db.runs.getRun(id))!;
        expect(after.status).toBe("queued");
        // A run backpressured after an hour didn't just start — the duration the
        // dashboard renders (end − started_at) still shows ~1h, not ~0s.
        const displayedMs = Date.parse(after.updatedAt) - Date.parse(after.startedAt);
        expect(displayedMs).toBeGreaterThanOrEqual(3_600_000);
        // The enqueue clock is stamped fresh (now), so the TTL window restarts.
        expect(Date.parse(after.enqueuedAt!)).toBeGreaterThan(startMs);
      });

      it("requeueRunning is a no-op on a non-running run (CAS guard)", async () => {
        const id = "run-bp-2";
        await db.runs.createRun({
          id, workflowName: "build", triggerId: "t2", owner: "o", repo: "r",
          issueNumber: 2, currentPhase: "phase_0", status: "queued",
          startedAt: new Date().toISOString(),
        } as any);
        expect(await db.runs.requeueRunning(id)).toBe(0);
        expect((await db.runs.getRun(id))!.status).toBe("queued");
      });
    });

    describe("requeueForUsageLimit — capped usage-limit waits", () => {
      it("requeues up to the cap, counting in context, then answers capped and leaves the run running", async () => {
        const id = "run-ul-1";
        await db.runs.createRun({
          id, workflowName: "build", triggerId: "tul1", owner: "o", repo: "r",
          issueNumber: 1, currentPhase: "phase_0", status: "running",
          startedAt: new Date().toISOString(), context: { keep: "me" },
        } as any);
        const at = "2026-11-04T15:00:00.000Z";
        for (let i = 1; i <= 2; i++) {
          expect(await db.runs.requeueForUsageLimit(id, at, 2)).toBe("requeued");
          const queued = (await db.runs.getRun(id))!;
          expect(queued.status).toBe("queued");
          expect(queued.notBefore).toBe(at);
          expect(queued.context).toMatchObject({ keep: "me", usageLimitRequeues: i });
          expect(await db.runs.admitRun(id)).toBe(1);
        }
        expect(await db.runs.requeueForUsageLimit(id, at, 2)).toBe("capped");
        expect((await db.runs.getRun(id))!.status).toBe("running");
      });

      it("answers lost when the run is no longer running, and a restart resets the count", async () => {
        const id = "run-ul-2";
        await db.runs.createRun({
          id, workflowName: "build", triggerId: "tul2", owner: "o", repo: "r",
          issueNumber: 2, currentPhase: "phase_0", status: "running",
          startedAt: new Date().toISOString(),
        } as any);
        const at = "2026-11-04T15:00:00.000Z";
        expect(await db.runs.requeueForUsageLimit(id, at, 1)).toBe("requeued");
        expect(await db.runs.requeueForUsageLimit(id, at, 5)).toBe("lost"); // queued, not running
        expect(await db.runs.admitRun(id)).toBe(1);
        expect(await db.runs.requeueForUsageLimit(id, at, 1)).toBe("capped");
        await db.runs.finishRun(id, "failed");
        expect(await db.runs.restartRun(id)).toBe(1);
        expect((await db.runs.getRun(id))!.context).not.toHaveProperty("usageLimitRequeues");
        expect(await db.runs.requeueForUsageLimit(id, at, 1)).toBe("requeued");
      });
    });

    describe("requeueRunning with notBefore — a run waiting for a usage reset", () => {
      it("stores not_before on the requeue and clears it on the next admit", async () => {
        const id = "run-nb-1";
        await db.runs.createRun({
          id, workflowName: "build", triggerId: "tnb1", owner: "o", repo: "r",
          issueNumber: 1, currentPhase: "phase_0", status: "running",
          startedAt: new Date().toISOString(),
        } as any);
        const at = "2026-11-04T15:00:00.000Z";
        expect(await db.runs.requeueRunning(id, { notBefore: at })).toBe(1);
        const queued = (await db.runs.getRun(id))!;
        expect(queued.status).toBe("queued");
        expect(queued.notBefore).toBe(at);
        expect(await db.runs.admitRun(id)).toBe(1);
        expect((await db.runs.getRun(id))!.notBefore ?? null).toBeNull();
      });

      it("keeps started_at and re-stamps enqueued_at (#519)", async () => {
        const id = "run-nb-3";
        const startedAt = "2026-11-04T10:00:00.000Z";
        await db.runs.createRun({
          id, workflowName: "build", triggerId: "tnb3", owner: "o", repo: "r",
          issueNumber: 3, currentPhase: "phase_0", status: "running", startedAt,
        } as any);
        await db.runs.requeueRunning(id, { notBefore: "2026-11-04T15:00:00.000Z" });
        const queued = (await db.runs.getRun(id))!;
        expect(queued.startedAt).toBe(startedAt);
        expect(queued.enqueuedAt).toBeTruthy();
        expect(queued.enqueuedAt).not.toBe(startedAt);
      });

      it("an approval resume does not carry a not_before, and a restart clears a stale one", async () => {
        const id = "run-nb-4";
        await db.runs.createRun({
          id, workflowName: "build", triggerId: "tnb4", owner: "o", repo: "r",
          issueNumber: 4, currentPhase: "phase_0", status: "running",
          startedAt: new Date().toISOString(),
        } as any);
        await db.runs.requeueRunning(id, { notBefore: "2099-01-01T00:00:00.000Z" });
        expect(await db.runs.cancelRun(id)).toBe(true); // cancelled while waiting
        expect(await db.runs.restartRun(id)).toBe(1);
        expect((await db.runs.getRun(id))!.notBefore ?? null).toBeNull();
        const approvalId = "appr-nb-4";
        await db.runs.pauseForApproval(
          id,
          { id: approvalId, workflowRunId: id, gate: "g", summary: "s", kind: "approve", createdAt: new Date().toISOString() },
          { phase: "waiting_approval", summary: "w" },
        );
        await db.runs.resolveGateAndResume(approvalId, "me");
        const resumed = (await db.runs.getRun(id))!;
        expect(resumed.status).toBe("queued");
        expect(resumed.notBefore ?? null).toBeNull();
      });

      it("a plain requeue carries no not_before", async () => {
        const id = "run-nb-2";
        await db.runs.createRun({
          id, workflowName: "build", triggerId: "tnb2", owner: "o", repo: "r",
          issueNumber: 2, currentPhase: "phase_0", status: "running",
          startedAt: new Date().toISOString(),
        } as any);
        await db.runs.requeueRunning(id);
        expect((await db.runs.getRun(id))!.notBefore ?? null).toBeNull();
      });
    });

    describe("countRunsForRepoSince — the autonomy pipeline's per-repo day quota", () => {
      const TODAY = new Date().toISOString();
      const YESTERDAY = new Date(Date.now() - 36 * 3_600_000).toISOString();

      it("counts this workflow's runs for this repo since the boundary", async () => {
        await makeRun({ workflowName: "build", owner: "acme", repo: "api", startedAt: TODAY });
        await makeRun({ workflowName: "build", owner: "acme", repo: "api", startedAt: TODAY });

        const since = new Date(Date.now() - 12 * 3_600_000).toISOString();
        expect(await db.runs.countRunsForRepoSince("build", "acme/api", since)).toBe(2);
      });

      it("counts EVERY status — a failed build still spent the repo's allowance", async () => {
        // The case the quota exists for: a repo whose builds keep crashing is
        // exactly where an unbounded retry loop is most expensive.
        for (const status of ["succeeded", "failed", "cancelled", "running"] as const) {
          await makeRun({ workflowName: "build", owner: "acme", repo: "api", status, startedAt: TODAY });
        }
        const since = new Date(Date.now() - 12 * 3_600_000).toISOString();
        expect(await db.runs.countRunsForRepoSince("build", "acme/api", since)).toBe(4);
      });

      it("excludes other repos, other workflows and anything before the boundary", async () => {
        await makeRun({ workflowName: "build", owner: "acme", repo: "api", startedAt: TODAY });
        await makeRun({ workflowName: "build", owner: "acme", repo: "www", startedAt: TODAY });
        await makeRun({ workflowName: "pr-review", owner: "acme", repo: "api", startedAt: TODAY });
        await makeRun({ workflowName: "build", owner: "acme", repo: "api", startedAt: YESTERDAY });

        const since = new Date(Date.now() - 12 * 3_600_000).toISOString();
        expect(await db.runs.countRunsForRepoSince("build", "acme/api", since)).toBe(1);
      });

      it("matches BARE rows AND qualified ones — a plain equality would miss half", async () => {
        // The real create path stores `repo` bare with `owner` beside it; older
        // rows carry the qualified name in one column. Both are the same repo.
        await makeRun({ workflowName: "build", owner: "acme", repo: "api", startedAt: TODAY });
        await makeRun({ workflowName: "build", repo: "acme/api", startedAt: TODAY });

        const since = new Date(Date.now() - 12 * 3_600_000).toISOString();
        expect(await db.runs.countRunsForRepoSince("build", "acme/api", since)).toBe(2);
      });

      it("is 0 for a repo with no runs at all", async () => {
        expect(await db.runs.countRunsForRepoSince("build", "acme/none", YESTERDAY)).toBe(0);
      });
    });

    describe("latestSucceededForTrigger", () => {
      it("returns the newest SUCCEEDED run for the workflow+trigger, ignoring others", async () => {
        const trigger = "acme/widgets#190";
        // A failed run for the same trigger must not win.
        await makeRun({ workflowName: "dependabot-pr-merge", triggerId: trigger, status: "failed", context: { headSha: "shaFailed" } });
        // An older succeeded run.
        await makeRun({
          workflowName: "dependabot-pr-merge",
          triggerId: trigger,
          status: "succeeded",
          context: { headSha: "shaOld" },
          startedAt: new Date(Date.now() - 10_000).toISOString(),
        });
        // The newest succeeded run.
        await makeRun({
          workflowName: "dependabot-pr-merge",
          triggerId: trigger,
          status: "succeeded",
          context: { headSha: "shaNew" },
          startedAt: new Date().toISOString(),
        });

        const latest = await db.runs.latestSucceededForTrigger("dependabot-pr-merge", trigger);
        expect((latest?.context as Record<string, unknown>)?.headSha).toBe("shaNew");
      });

      it("returns null for a different workflow or trigger", async () => {
        const trigger = "acme/widgets#190";
        await makeRun({ workflowName: "dependabot-pr-merge", triggerId: trigger, status: "succeeded", context: { headSha: "sha1" } });
        expect(
          await db.runs.latestSucceededForTrigger("dependabot-pr-merge", "acme/widgets#999"),
        ).toBeNull();
        expect(await db.runs.latestSucceededForTrigger("pr-review", trigger)).toBeNull();
      });
    });

    describe("hasRunForTrigger", () => {
      it("returns true for a build run regardless of status", async () => {
        await makeRun({ workflowName: "build", triggerId: "acme/widgets#14", status: "succeeded" });
        expect(await db.runs.hasRunForTrigger("acme/widgets#14", "build")).toBe(true);
      });

      it("returns true for a running build (mid-flight)", async () => {
        await makeRun({ workflowName: "build", triggerId: "acme/widgets#15", status: "running" });
        expect(await db.runs.hasRunForTrigger("acme/widgets#15", "build")).toBe(true);
      });

      it("returns false when no run exists for the trigger", async () => {
        expect(await db.runs.hasRunForTrigger("acme/widgets#99", "build")).toBe(false);
      });

      it("returns false for a different workflow name on the same trigger", async () => {
        await makeRun({ workflowName: "issue-triage", triggerId: "acme/widgets#16", status: "succeeded" });
        expect(await db.runs.hasRunForTrigger("acme/widgets#16", "build")).toBe(false);
      });
    });

    // ── New methods for #172 concurrency cap ──────────────────────────────────

    describe("countRunning", () => {
      it("counts only running runs, excludes queued and paused", async () => {
        await makeRun({ status: "running" });
        await makeRun({ status: "running" });
        await makeRun({ status: "queued" });
        await makeRun({ status: "paused" });
        await makeRun({ status: "succeeded" });
        expect(await db.runs.countRunning()).toBe(2);
      });

      it("returns 0 when no running runs", async () => {
        await makeRun({ status: "queued" });
        expect(await db.runs.countRunning()).toBe(0);
      });
    });

    describe("listQueued", () => {
      it("returns queued runs ordered by the enqueue clock ascending (FIFO)", async () => {
        const id1 = await makeRun({ status: "queued", startedAt: "2024-01-01T00:00:00.000Z" });
        const id2 = await makeRun({ status: "queued", startedAt: "2024-01-01T00:01:00.000Z" });
        const id3 = await makeRun({ status: "queued", startedAt: "2024-01-01T00:02:00.000Z" });
        await makeRun({ status: "running" }); // not queued — excluded
        const queued = await db.runs.listQueued();
        expect(queued.map((r) => r.id)).toEqual([id1, id2, id3]);
      });

      it("orders by the ENQUEUE clock, not the start — a requeued run sorts to the back (#519)", async () => {
        // `admitNext` promotes `queued[0]`, so FIFO must follow when each run
        // last ENTERED the queue, not when it first started. Run A started first
        // but was requeued (later enqueue clock); run B started later yet queued
        // earlier. Ordering by started_at would wrongly admit A first.
        const a = await makeRun({
          status: "queued", startedAt: "2024-01-01T00:00:00.000Z", enqueuedAt: "2024-01-01T00:05:00.000Z",
        });
        const b = await makeRun({
          status: "queued", startedAt: "2024-01-01T00:01:00.000Z", enqueuedAt: "2024-01-01T00:02:00.000Z",
        });
        expect((await db.runs.listQueued()).map((r) => r.id)).toEqual([b, a]);
      });

      it("returns empty array when no queued runs", async () => {
        await makeRun({ status: "running" });
        expect(await db.runs.listQueued()).toHaveLength(0);
      });
    });

    describe("admitRun", () => {
      it("returns 1 and sets status to running when run is queued", async () => {
        const id = await makeRun({ status: "queued" });
        const changes = await db.runs.admitRun(id);
        expect(changes).toBe(1);
        expect((await db.runs.getRun(id))!.status).toBe("running");
      });

      it("returns 0 (CAS) when run is already running — prevents double-admit", async () => {
        const id = await makeRun({ status: "queued" });
        await db.runs.admitRun(id); // first admit wins
        const changes = await db.runs.admitRun(id); // second is a no-op
        expect(changes).toBe(0);
        expect((await db.runs.getRun(id))!.status).toBe("running");
      });

      it("returns 0 when run does not exist", async () => {
        expect(await db.runs.admitRun("nonexistent-id")).toBe(0);
      });

      it("does not touch started_at or restart_count", async () => {
        const startedAt = "2024-01-01T00:00:00.000Z";
        const id = await makeRun({ status: "queued", startedAt });
        await db.runs.admitRun(id);
        const run = (await db.runs.getRun(id))!;
        expect(run.startedAt).toBe(startedAt);
        expect(run.restartCount ?? 0).toBe(0);
      });
    });

    describe("expireQueued", () => {
      it("transitions queued → cancelled and records the reason", async () => {
        const id = await makeRun({ status: "queued" });
        const changes = await db.runs.expireQueued(id, "dropped from queue after waiting too long");
        expect(changes).toBe(1);
        const run = (await db.runs.getRun(id))!;
        expect(run.status).toBe("cancelled");
        expect(run.context?.error).toBe("dropped from queue after waiting too long");
        expect(run.finishedAt).toBeTruthy();
      });

      it("returns 0 when run is not queued (CAS guard)", async () => {
        const id = await makeRun({ status: "running" });
        expect(await db.runs.expireQueued(id, "reason")).toBe(0);
        expect((await db.runs.getRun(id))!.status).toBe("running");
      });

      it("returns 0 when run does not exist", async () => {
        expect(await db.runs.expireQueued("no-such-id", "reason")).toBe(0);
      });
    });

    describe("getPendingForSlackThread — a Slack text approve names only its thread", () => {
      async function gate(runId: string, kind: "approve" | "reply" = "approve", createdAt = new Date().toISOString()) {
        const id = randomUUID();
        await db.approvals.create({ id, workflowRunId: runId, gate: "post_architect", summary: "s", kind, createdAt });
        return id;
      }

      it("finds a run keyed on the thread, or one on an issue that stored the thread; never another thread's", async () => {
        const keyed = await makeRun({ status: "paused", triggerId: "slack:T:C1:1.1" });
        const keyedGate = await gate(keyed);
        expect((await db.approvals.getPendingForSlackThread("C1", "1.1", "slack:T:C1:1.1"))?.id).toBe(keyedGate);

        const other = await makeRun({ status: "paused", triggerId: "acme/w#9", context: { channelId: "C1", threadId: "9.9" } });
        await gate(other);
        const onIssue = await makeRun({ status: "paused", triggerId: "acme/w#7", context: { channelId: "C1", threadId: "2.2" } });
        const issueGate = await gate(onIssue);
        const found = await db.approvals.getPendingForSlackThread("C1", "2.2", "slack:T:C1:2.2");
        expect(found).toMatchObject({ id: issueGate, workflowRunId: onIssue, status: "pending", kind: "approve" });
        expect(await db.approvals.getPendingForSlackThread("C1", "3.3", "slack:T:C1:3.3")).toBeNull();
      });

      it("skips resolved gates and reply gates", async () => {
        const run = await makeRun({ status: "paused", triggerId: "slack:T:C2:1.1", context: { channelId: "C2", threadId: "1.1" } });
        await gate(run, "reply");
        const answered = await gate(run);
        await db.approvals.respond(answered, "approved", "alice");
        expect(await db.approvals.getPendingForSlackThread("C2", "1.1", "slack:T:C2:1.1")).toBeNull();
      });
    });

    describe("getByTrigger includes queued", () => {
      it("returns a queued run for the trigger", async () => {
        const id = await makeRun({ status: "queued", triggerId: "acme/repo#42" });
        const run = await db.runs.getByTrigger("acme/repo#42");
        expect(run).not.toBeNull();
        expect(run!.id).toBe(id);
        expect(run!.status).toBe("queued");
      });

      it("returns running run over older queued run", async () => {
        await makeRun({ status: "queued", triggerId: "acme/repo#43", startedAt: "2024-01-01T00:00:00.000Z" });
        const runId = await makeRun({ status: "running", triggerId: "acme/repo#43", startedAt: "2024-01-01T00:01:00.000Z" });
        const run = await db.runs.getByTrigger("acme/repo#43");
        expect(run!.id).toBe(runId);
      });
    });

    describe("listActive includes queued", () => {
      it("includes queued, running, and paused runs", async () => {
        const q = await makeRun({ status: "queued" });
        const r = await makeRun({ status: "running" });
        const p = await makeRun({ status: "paused" });
        await makeRun({ status: "succeeded" });
        await makeRun({ status: "failed" });
        const active = await db.runs.listActive();
        const ids = active.map((x) => x.id);
        expect(ids).toContain(q);
        expect(ids).toContain(r);
        expect(ids).toContain(p);
        expect(active).toHaveLength(3);
      });
    });

    /**
     * Insert a run row with raw SQL, bypassing `createRun`'s normalization — the
     * only way to produce a shape the store would never write itself (issue #279).
     */
    async function makeLegacyRun(overrides: { owner?: string | null; repo: string }): Promise<string> {
      const id = randomUUID();
      const now = new Date().toISOString();
      await runSql(
        db.client,
        sql`INSERT INTO workflow_runs (id, workflow_name, trigger_id, owner, repo, current_phase, status, started_at, updated_at)
            VALUES (${id}, 'explore', ${`slack:${id}`}, ${overrides.owner ?? null}, ${overrides.repo}, 'socratic', 'running', ${now}, ${now})`,
      );
      return id;
    }

    describe("repo-scoped queries", () => {
      it("list({ repo }) returns only that repo's runs, with the post-filter total", async () => {
        // Passing the qualified form is normalized on the way in (issue #279), so
        // the rows come back as the (owner, BARE repo) pair regardless.
        await makeRun({ repo: "acme/api" });
        await makeRun({ repo: "acme/api" });
        await makeRun({ repo: "acme/web" });
        await makeRun({ repo: undefined }); // repo-less run must not leak in

        const { runs, total } = await db.runs.list({ repo: "acme/api" });
        expect(total).toBe(2);
        expect(runs).toHaveLength(2);
        expect(runs.every((r) => r.owner === "acme" && r.repo === "api")).toBe(true);

        // The filter composes with pagination.
        const page = await db.runs.list({ repo: "acme/api", limit: 1 });
        expect(page.total).toBe(2);
        expect(page.runs).toHaveLength(1);
      });

      it("list({ repos }) scopes to a SET of repos (the visibility scope, issue #169)", async () => {
        await makeRun({ owner: "nearform", repo: "lastlight" });
        await makeRun({ owner: "nearform", repo: "www" });
        await makeRun({ owner: "nearform", repo: "unrelated" });

        const { runs, total } = await db.runs.list({
          repos: ["nearform/lastlight", "nearform/www"],
        });
        expect(total).toBe(2);
        expect(runs.map((r) => r.repo).sort()).toEqual(["lastlight", "www"]);
      });

      it("list({ repos }) matches BARE rows — a plain IN() would return nothing", async () => {
        // The regression: the real create path stores `repo` bare with `owner`
        // beside it, while the caller filters by the qualified `owner/repo`. An
        // `IN (…)` against the column matches no modern row at all, which would
        // silently show an empty dashboard rather than a filtered one.
        await makeRun({ owner: "nearform", repo: "lastlight" });
        await makeRun({ owner: "nearform", repo: "www" });

        const { runs } = await db.runs.list({ repos: ["nearform/lastlight", "nearform/www"] });
        expect(runs).toHaveLength(2);
      });

      it("still matches a legacy row the backfill never reached", async () => {
        // The `OR repo = ?` arm of `repoMatchClause` is compatibility, not the rule
        // (issue #279): `createRun` normalizes and the backfill converges the table,
        // so only a row written by an older process against an un-migrated DB looks
        // like this. Kept because dropping a row from a filter is the failure mode
        // that hides things silently — a SELECT is the wrong place to discover that
        // a backfill didn't run.
        await makeRun({ owner: "nearform", repo: "lastlight" });
        const legacy = await makeLegacyRun({ owner: null, repo: "nearform/www" });

        const { runs } = await db.runs.list({ repos: ["nearform/lastlight", "nearform/www"] });
        expect(runs).toHaveLength(2);
        expect(runs.map((r) => r.id)).toContain(legacy);

        // …and it reads back NORMALIZED, because `deserialize` is the shim every
        // consumer crosses. This is what lets admission.ts hand (owner, repo)
        // straight to Octokit without a split of its own.
        const read = (await db.runs.getRun(legacy))!;
        expect([read.owner, read.repo]).toEqual(["nearform", "www"]);
      });

      it("distinctRepos() folds a legacy row in with its normalized twin", async () => {
        // The bare-vs-qualified duplicate the /repos union must never show.
        await makeRun({ owner: "nearform", repo: "www", startedAt: "2026-01-01T00:00:00.000Z" });
        await makeLegacyRun({ owner: null, repo: "nearform/www" });

        const repos = await db.runs.distinctRepos();
        expect(repos.filter((r) => r.repo === "nearform/www")).toHaveLength(1);
        expect(repos.find((r) => r.repo === "nearform/www")!.runCount).toBe(2);
      });

      it("list({ repo }) wins over `repos` — the Repos tab's narrower ask", async () => {
        await makeRun({ owner: "nearform", repo: "lastlight" });
        await makeRun({ owner: "nearform", repo: "www" });

        const { runs } = await db.runs.list({
          repo: "nearform/lastlight",
          repos: ["nearform/lastlight", "nearform/www"],
        });
        expect(runs).toHaveLength(1);
        expect(runs[0]!.repo).toBe("lastlight");
      });

      it("distinctRepos() groups by repo with run counts, newest activity first", async () => {
        await makeRun({ repo: "acme/web", startedAt: "2026-01-01T00:00:00.000Z" });
        await makeRun({ repo: "acme/api", startedAt: "2026-02-01T00:00:00.000Z" });
        await makeRun({ repo: "acme/api", startedAt: "2026-03-01T00:00:00.000Z" });
        await makeRun({ repo: undefined }); // excluded — no repo

        const repos = await db.runs.distinctRepos();
        expect(repos.map((r) => r.repo)).toEqual(["acme/api", "acme/web"]);
        const api = repos.find((r) => r.repo === "acme/api")!;
        expect(api.runCount).toBe(2);
        expect(api.lastRunAt).toBe("2026-03-01T00:00:00.000Z");
      });

      it("distinctRepos() qualifies a bare repo with its owner column", async () => {
        // The real create path stores repo BARE + owner separately; distinctRepos
        // must recompose `owner/repo` so it aligns with managedRepos / artifact
        // slugs in the /repos union (no bare-vs-qualified duplicate rows).
        await makeRun({ owner: "nearform", repo: "drizzle-cube-help", startedAt: "2026-04-01T00:00:00.000Z" });
        const repos = await db.runs.distinctRepos();
        expect(repos.map((r) => r.repo)).toContain("nearform/drizzle-cube-help");
      });

      it("owner round-trips through create → list, and the list filter accepts owner/repo", async () => {
        await makeRun({ owner: "nearform", repo: "lastlight-flue", issueNumber: 2 });
        await makeRun({ owner: "other", repo: "lastlight-flue" }); // same bare repo, different owner

        // owner surfaces on the list payload (which omits `context`).
        const all = await db.runs.list();
        const flue = all.runs.find((r) => r.owner === "nearform" && r.repo === "lastlight-flue");
        expect(flue).toBeTruthy();

        // A qualified filter matches only the right owner; a bare filter matches both.
        expect((await db.runs.list({ repo: "nearform/lastlight-flue" })).total).toBe(1);
        expect((await db.runs.list({ repo: "lastlight-flue" })).total).toBe(2);
      });
    });

    describe("list() token/cost roll-up", () => {
      /** Record one finished execution attributed to a workflow run. */
      async function addExecution(
        runId: string,
        tokens: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
        costUsd: number,
        cpuSeconds?: number,
        peakMemoryBytes?: number,
      ) {
        const id = randomUUID();
        await db.executions.recordStart({
          id,
          // Was `"github"` — never a member of the `triggerType` union, and until
          // this migration nothing typechecked `tests/`. Only the roll-up columns
          // matter here, so the honest webhook value is used.
          triggerType: "webhook",
          triggerId: `slack:${runId}`,
          skill: "explore:socratic",
          startedAt: new Date().toISOString(),
          workflowRunId: runId,
        });
        await db.executions.recordFinish(id, {
          success: true,
          costUsd,
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          cacheReadInputTokens: tokens.cacheRead,
          cacheCreationInputTokens: tokens.cacheWrite,
          cpuSeconds,
          peakMemoryBytes,
        });
      }

      it("sums cost and input+output+cacheRead+cacheWrite tokens per run", async () => {
        const runId = await makeRun();
        await addExecution(runId, { input: 100, output: 20, cacheRead: 5, cacheWrite: 7 }, 0.01);
        await addExecution(runId, { input: 200, output: 30, cacheRead: 0 }, 0.02);

        const run = (await db.runs.list()).runs.find((r) => r.id === runId)!;
        expect(run.totalTokens).toBe(362); // (100+20+5+7) + (200+30+0)
        expect(run.totalCostUsd).toBeCloseTo(0.03, 6);
      });

      it("sums sandbox CPU seconds per run, counting unmeasured rows as nothing", async () => {
        const runId = await makeRun();
        await addExecution(runId, {}, 0, 12.5, 5_000_000_000);
        await addExecution(runId, {}, 0, 30, 1_000_000_000);
        await addExecution(runId, {}, 0);

        const run = (await db.runs.list()).runs.find((r) => r.id === runId)!;
        expect(run.totalCpuSeconds).toBeCloseTo(42.5, 6);
        // The run's memory is its largest sandbox, never a sum.
        expect(run.peakMemoryBytes).toBe(5_000_000_000);
      });

      it("reports zero totals for a run with no executions", async () => {
        const runId = await makeRun();
        const run = (await db.runs.list()).runs.find((r) => r.id === runId)!;
        expect(run.totalTokens).toBe(0);
        expect(run.totalCostUsd).toBe(0);
      });
    });

    /**
     * The terminal-transition observer (09 → S2). It exists so the
     * `last-light/review` check can be a projection of run state rather than of an
     * in-memory promise — hung on the STORE rather than on the eight `finishRun`
     * call sites, which is what makes `simple.ts`, `resume.ts`, the queued-run TTL
     * expiry and the admin cancel all resolve an open check for free, and what
     * stops a ninth call site being added without one.
     */
    describe("terminal run observer", () => {
      function observed() {
        const seen: Array<[string, string]> = [];
        db.runs.addTerminalObserver((run, status) => seen.push([run.id, status]));
        return seen;
      }

      it("fires on every finishRun status", async () => {
        const seen = observed();
        for (const status of ["succeeded", "failed", "cancelled"] as const) {
          const id = await makeRun();
          await db.runs.finishRun(id, status);
          expect(seen.at(-1)).toEqual([id, status]);
        }
      });

      it("fires AFTER the row is written, so the observer reads terminal state", async () => {
        let statusAtNotify: string | undefined;
        const id = await makeRun();
        db.runs.addTerminalObserver((run) => { statusAtNotify = run.status; });
        await db.runs.finishRun(id, "succeeded");
        expect(statusAtNotify).toBe("succeeded");
      });

      it("fires for a queued run dropped by the TTL sweep — the case that used to strand a check", async () => {
        const seen = observed();
        const id = await makeRun({ status: "queued" });
        expect(await db.runs.expireQueued(id, "dropped from queue after waiting too long")).toBe(1);
        expect(seen).toEqual([[id, "cancelled"]]);
      });

      it("does NOT fire when the expiry CAS loses the race", async () => {
        const id = await makeRun({ status: "running" });
        const seen = observed();
        expect(await db.runs.expireQueued(id, "too long")).toBe(0);
        expect(seen).toEqual([]);
      });

      it("fires for the admin cancel", async () => {
        const seen = observed();
        const id = await makeRun();
        await db.runs.cancelRun(id);
        expect(seen).toEqual([[id, "cancelled"]]);
      });

      it("a throwing observer never fails the transition it observes", async () => {
        const id = await makeRun();
        db.runs.addTerminalObserver(() => { throw new Error("boom"); });
        await expect(db.runs.finishRun(id, "succeeded")).resolves.not.toThrow();
        expect((await db.runs.getRun(id))?.status).toBe("succeeded");
      });

      it("notifies EVERY registered observer — a second one must not displace the first", async () => {
        // Observers were a single slot until issue #255 added feedback-anchor
        // discovery beside the `last-light/review` check. With `set` semantics the
        // second registration silently unhooked the check, which is a bug that
        // would only ever show up in production as a stranded `in_progress`.
        const first: string[] = [];
        const second: string[] = [];
        db.runs.addTerminalObserver((run) => first.push(run.id));
        db.runs.addTerminalObserver((run) => second.push(run.id));

        const id = await makeRun();
        await db.runs.finishRun(id, "succeeded");
        expect(first).toEqual([id]);
        expect(second).toEqual([id]);
      });

      it("one observer throwing does not cost the others their notification", async () => {
        const survivor: string[] = [];
        db.runs.addTerminalObserver(() => { throw new Error("boom"); });
        db.runs.addTerminalObserver((run) => survivor.push(run.id));

        const id = await makeRun();
        await expect(db.runs.finishRun(id, "failed")).resolves.not.toThrow();
        expect(survivor).toEqual([id]);
      });

      it("still commits the terminal marker transaction before notifying", async () => {
        const seen = observed();
        const id = await makeRun();
        await db.runs.finishRun(id, "succeeded", {
          terminalMarker: { phase: "complete", summary: "done" },
        });
        expect(seen).toEqual([[id, "succeeded"]]);
        expect((await db.runs.getRun(id))?.phaseHistory.at(-1)?.phase).toBe("complete");
      });
    });

    /**
     * Start and approval observers: same contract as the terminal one
     * (synchronous, never throws, fired after the write). They feed outgoing
     * webhooks, so "once" matters: a run that pauses and resumes is not a new
     * start.
     */
    describe("start and approval observers", () => {
      function pause(runId: string, gate = "post_architect", kind: "approve" | "reply" = "approve") {
        return db.runs.pauseForApproval(
          runId,
          { id: randomUUID(), workflowRunId: runId, gate, summary: "Plan ready", kind, createdAt: new Date().toISOString() },
          { phase: "waiting_approval", summary: `Waiting for approval: ${gate}` },
        );
      }

      it("fires start once through an approval resume, which goes back through admission (#519)", async () => {
        const seen: Array<[string, string]> = [];
        db.runs.addStartObserver((run) => seen.push([run.id, run.status]));
        const id = await makeRun({ status: "queued" });
        expect(seen).toEqual([]);
        expect(await db.runs.admitRun(id)).toBe(1);
        expect(seen).toEqual([[id, "running"]]);
        const approvalId = randomUUID();
        await db.runs.pauseForApproval(
          id,
          { id: approvalId, workflowRunId: id, gate: "g", summary: "s", kind: "approve", createdAt: new Date().toISOString() },
          { phase: "waiting_approval", summary: "w" },
        );
        await db.runs.resolveGateAndResume(approvalId, "me");
        expect((await db.runs.getRun(id))?.status).toBe("queued");
        expect(await db.runs.admitRun(id)).toBe(1);
        expect(seen).toEqual([[id, "running"]]);
      });

      it("fires start once through a quota requeue and a restart", async () => {
        const seen: string[] = [];
        db.runs.addStartObserver((run) => seen.push(run.id));
        const id = await makeRun({ status: "queued" });
        await db.runs.admitRun(id);
        const admittedAt = (await db.runs.getRun(id))?.admittedAt;
        expect(admittedAt).toBeTruthy();
        expect(await db.runs.requeueRunning(id)).toBe(1);
        expect(await db.runs.admitRun(id)).toBe(1);
        await db.runs.finishRun(id, "failed");
        expect(await db.runs.restartRun(id)).toBe(1);
        expect(seen).toEqual([id]);
        expect((await db.runs.getRun(id))?.admittedAt).toBe(admittedAt); // never re-stamped
      });

      it("stamps admitted_at in the same write as the status flip, and a racing admission loses cleanly", async () => {
        const seen: Array<[string, string | undefined]> = [];
        db.runs.addStartObserver((run) => seen.push([run.status, run.admittedAt]));
        const id = await makeRun({ status: "queued" });
        const results = await Promise.all([db.runs.admitRun(id), db.runs.admitRun(id)]);
        expect(results.sort()).toEqual([0, 1]);
        const run = await db.runs.getRun(id);
        expect(run?.status).toBe("running");
        expect(run?.admittedAt).toBeTruthy();
        expect(seen).toEqual([["running", run?.admittedAt]]);
      });

      it("fires start for a run created already running, and not for a lost admission race", async () => {
        const seen: string[] = [];
        db.runs.addStartObserver((run) => seen.push(run.id));
        const id = await makeRun({ status: "running" });
        expect(await db.runs.admitRun(id)).toBe(0);
        expect(seen).toEqual([id]);
      });

      it("fires start on the restart of a run dropped from the queue before it was admitted", async () => {
        const seen: string[] = [];
        db.runs.addStartObserver((run) => seen.push(run.id));
        const id = await makeRun({ status: "queued" });
        expect(await db.runs.expireQueued(id, "dropped from queue after waiting too long")).toBe(1);
        expect(await db.runs.restartRun(id)).toBe(1);
        expect(await db.runs.restartRun(id)).toBe(0);
        expect(seen).toEqual([id]);
      });

      it("does not fire start for a run created queued or paused", async () => {
        const seen: string[] = [];
        db.runs.addStartObserver((run) => seen.push(run.id));
        await makeRun({ status: "queued" });
        await makeRun({ status: "paused" });
        expect(seen).toEqual([]);
      });

      it("fires approval after the pause commits, with the gate and summary", async () => {
        const seen: Array<[string, string, string, string]> = [];
        db.runs.addApprovalObserver((run, approval) => seen.push([run.id, run.status, approval.gate, approval.summary]));
        const id = await makeRun();
        await pause(id);
        expect(seen).toEqual([[id, "paused", "post_architect", "Plan ready"]]);
      });

      it("passes the gate kind, so a reply gate can be told apart", async () => {
        const kinds: string[] = [];
        db.runs.addApprovalObserver((_run, approval) => kinds.push(approval.kind));
        await pause(await makeRun(), "socratic", "reply");
        expect(kinds).toEqual(["reply"]);
      });

      it("a throwing observer does not stop the others or the write", async () => {
        const starts: string[] = [];
        const approvals: string[] = [];
        db.runs.addStartObserver(() => { throw new Error("boom"); });
        db.runs.addStartObserver((run) => starts.push(run.id));
        db.runs.addApprovalObserver(() => { throw new Error("boom"); });
        db.runs.addApprovalObserver((run) => approvals.push(run.id));
        const id = await makeRun();
        await expect(pause(id)).resolves.not.toThrow();
        expect(starts).toEqual([id]);
        expect(approvals).toEqual([id]);
        expect((await db.runs.getRun(id))?.status).toBe("paused");
      });
    });

    describe("list() ordering — in-flight runs float above the queue", () => {
      /** Seed a run with an explicit start time so ordering is deterministic. */
      const at = (status: string, minutesAgo: number) =>
        makeRun({
          status: status as Parameters<WorkflowRunStore["createRun"]>[0]["status"],
          startedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        });

      it("keeps a running run on page 1 when a cron fan-out floods the queue", async () => {
        // The reported bug: a batch of freshly-queued runs is NEWER than the work
        // actually executing, so a date-only sort pushed the running run to page 2.
        // The dashboard hides queued rows by default, so the Live tab rendered
        // empty while an agent was mid-run.
        const running = await at("running", 30);
        for (let i = 0; i < 40; i++) await at("queued", 1);

        const { runs, total } = await db.runs.list({
          limit: 20,
          statuses: ["queued", "running", "paused"],
        });

        expect(total).toBe(41);
        expect(runs[0]!.id).toBe(running);
        expect(runs.filter((r) => r.status !== "queued")).toHaveLength(1);
      });

      it("orders running before paused before queued", async () => {
        // Dates deliberately run OPPOSITE to the wanted order — queued is newest,
        // running oldest — so a date-only sort produces the exact reverse and this
        // test can only pass on the status key.
        const running = await at("running", 3);
        const paused = await at("paused", 2);
        const queued = await at("queued", 1);

        const { runs } = await db.runs.list({ statuses: ["queued", "running", "paused"] });

        expect(runs.map((r) => r.id)).toEqual([running, paused, queued]);
      });

      it("leaves terminal runs purely chronological — the day/week ranges are unchanged", async () => {
        const older = await at("succeeded", 20);
        const newer = await at("failed", 10);
        const newest = await at("cancelled", 5);

        const { runs } = await db.runs.list();

        expect(runs.map((r) => r.id)).toEqual([newest, newer, older]);
      });

      it("floats an in-flight run above terminal ones even in an unfiltered range", async () => {
        await at("succeeded", 1);
        const running = await at("running", 90);

        const { runs } = await db.runs.list();

        expect(runs[0]!.id).toBe(running);
      });

      it("paginates consistently — page 2 never repeats or drops a row", async () => {
        const running = await at("running", 60);
        for (let i = 0; i < 30; i++) await at("queued", 30 - i);

        const p1 = await db.runs.list({ limit: 20, statuses: ["queued", "running", "paused"] });
        const p2 = await db.runs.list({
          limit: 20,
          offset: 20,
          statuses: ["queued", "running", "paused"],
        });

        expect(p1.runs[0]!.id).toBe(running);
        const ids = [...p1.runs, ...p2.runs].map((r) => r.id);
        expect(ids).toHaveLength(31);
        expect(new Set(ids).size).toBe(31);
      });
    });

    // ── #435 durable-workflow store ops. Dormant in production (no durable
    // engine is known yet), so exercised here on YAML rows. ──────────────────
    describe("durable admission — priority, notBefore and the pending wake (#435)", () => {
      const wake = { signal: "lastlight:approval:r:post_architect", data: { decision: "approved", note: "café" } };

      async function pausedWithApproval(kind?: "reply"): Promise<{ runId: string; approvalId: string }> {
        const runId = await makeRun({ status: "paused" });
        const approvalId = randomUUID();
        await db.approvals.create({
          id: approvalId,
          workflowRunId: runId,
          gate: "post_architect",
          summary: "Plan ready",
          ...(kind ? { kind } : {}),
          createdAt: new Date().toISOString(),
        });
        return { runId, approvalId };
      }

      it("a fresh run reads priority 0 and no durable fields", async () => {
        const run = (await db.runs.getRun(await makeRun()))!;
        expect(run.admitPriority).toBe(0);
        expect(run.notBefore).toBeUndefined();
        expect(run.durableRunId).toBeUndefined();
        expect(run.wakeSignal).toBeUndefined();
        expect(run.wakeData).toBeUndefined();
      });

      it("listQueued puts prioritised runs first, FIFO within a priority", async () => {
        const early = await makeRun({ status: "queued", startedAt: "2024-01-01T00:00:00.000Z" });
        const late = await makeRun({ status: "running", startedAt: "2024-01-01T00:05:00.000Z" });
        const mid = await makeRun({ status: "queued", startedAt: "2024-01-01T00:01:00.000Z" });
        // `late` re-enters the queue last, but with resume priority.
        expect(await db.runs.requeueForAdmit(late)).toBe(1);
        expect((await db.runs.listQueued()).map((r) => r.id)).toEqual([late, early, mid]);
      });

      it("requeueForAdmit parks a running run with resume priority and a notBefore; CAS on running", async () => {
        const id = await makeRun({ status: "running" });
        const notBefore = "2030-01-01T00:00:00.000Z";
        expect(await db.runs.requeueForAdmit(id, { notBefore })).toBe(1);
        const run = (await db.runs.getRun(id))!;
        expect(run.status).toBe("queued");
        expect(run.admitPriority).toBe(ADMIT_PRIORITY.resume);
        expect(run.notBefore).toBe(notBefore);
        expect(run.enqueuedAt).toBeTypeOf("string");
        // Already queued → no-op.
        expect(await db.runs.requeueForAdmit(id)).toBe(0);
      });

      it("listPurgeable / markDurablePurged: old terminal runs with engine history, once (retention)", async () => {
        registerRunEngine("durable");
        try {
          const old = "2024-01-01T00:00:00.000Z";
          const mk = async (status: "succeeded" | "failed" | "running", finishedAt?: string, engine: string | null = "durable") => {
            const id = await makeRun({ status, ...(engine ? { engine } : {}) });
            if (engine === "durable") await db.runs.setDurableRunId(id, `ow-${id}`, "openworkflow@test");
            if (finishedAt) await db.runs.finishRun(id, status === "running" ? "failed" : status);
            if (finishedAt) {
              await runSql(db.client, sql`UPDATE workflow_runs SET finished_at = ${finishedAt} WHERE id = ${id}`);
            }
            return id;
          };
          const purgeable = await mk("succeeded", old);
          const failedOld = await mk("failed", old);
          await mk("succeeded", new Date().toISOString()); // too recent
          await mk("running"); // live
          await mk("succeeded", old, null); // YAML row
          const cutoff = "2025-01-01T00:00:00.000Z";
          expect((await db.runs.listPurgeable("durable", cutoff)).map((r) => r.id).sort()).toEqual([purgeable, failedOld].sort());
          expect(await db.runs.markDurablePurged(purgeable)).toBe(1);
          expect((await db.runs.getRun(purgeable))!.durableRunId).toBeUndefined();
          expect((await db.runs.listPurgeable("durable", cutoff)).map((r) => r.id)).toEqual([failedOld]);
        } finally {
          resetRunEnginesForTest();
        }
      });

      it("markDurablePurged refuses a live run", async () => {
        registerRunEngine("durable");
        try {
          const id = await makeRun({ status: "running", engine: "durable" });
          await db.runs.setDurableRunId(id, "ow-live", "openworkflow@test");
          expect(await db.runs.markDurablePurged(id)).toBe(0);
          expect((await db.runs.getRun(id))!.durableRunId).toBe("ow-live");
        } finally {
          resetRunEnginesForTest();
        }
      });

      it("requeueForAdmit sets the admit wake in the same statement", async () => {
        const id = await makeRun({ status: "running" });
        const admit = { signal: "lastlight:admit:r:capacity" };
        expect(await db.runs.requeueForAdmit(id, { wake: admit })).toBe(1);
        const run = (await db.runs.getRun(id))!;
        expect(run.status).toBe("queued");
        expect(run.wakeSignal).toBe(admit.signal);
        // A refused flip (not running) writes no wake either.
        const other = await makeRun({ status: "paused" });
        expect(await db.runs.requeueForAdmit(other, { wake: admit })).toBe(0);
        expect((await db.runs.getRun(other))!.wakeSignal).toBeUndefined();
      });

      it("a plain requeue keeps the wait and the priority; admitRun resets both", async () => {
        const id = await makeRun({ status: "running" });
        await db.runs.requeueForAdmit(id, { notBefore: "2030-01-01T00:00:00.000Z", priority: 3 });
        // Boot recovery's clock refresh must not drop either.
        expect(await db.runs.requeue(id)).toBe(1);
        let run = (await db.runs.getRun(id))!;
        expect(run.admitPriority).toBe(3);
        expect(run.notBefore).toBe("2030-01-01T00:00:00.000Z");

        expect(await db.runs.admitRun(id)).toBe(1);
        run = (await db.runs.getRun(id))!;
        expect(run.status).toBe("running");
        expect(run.admitPriority).toBe(0);
        expect(run.notBefore).toBeUndefined();

        // So a later backpressure requeue starts as ordinary work.
        await db.runs.requeueRunning(id);
        expect((await db.runs.getRun(id))!.admitPriority).toBe(0);
      });

      it("resolveGateAndRequeue records the decision and re-queues the parked run with priority and the wake", async () => {
        const { runId, approvalId } = await pausedWithApproval();
        const { run, requeued } = await db.runs.resolveGateAndRequeue(approvalId, "approved", "bob", { wake });
        expect(requeued).toBe(true);
        expect(run!.status).toBe("queued");
        expect(run!.admitPriority).toBe(ADMIT_PRIORITY.resume);
        expect(run!.wakeSignal).toBe(wake.signal);
        expect(run!.wakeData).toEqual(wake.data);
        expect((await db.approvals.getById(approvalId))!.status).toBe("approved");
        expect((await db.runs.listQueued()).map((r) => r.id)).toEqual([runId]);
      });

      it("resolveGateAndRequeue carries a rejection to the run too, with its reason", async () => {
        const { approvalId } = await pausedWithApproval();
        const { run, requeued } = await db.runs.resolveGateAndRequeue(approvalId, "rejected", "bob", {
          wake,
          reason: "wrong approach",
        });
        expect(requeued).toBe(true);
        expect(run!.status).toBe("queued");
        const approval = (await db.approvals.getById(approvalId))!;
        expect(approval.status).toBe("rejected");
      });

      it("resolveGateAndRequeue on a run that has not parked records the decision but leaves the run alone", async () => {
        const { runId, approvalId } = await pausedWithApproval();
        // The decision raced the run's park: the run is still `running`.
        await db.runs.setRunning(runId);
        const { run, requeued } = await db.runs.resolveGateAndRequeue(approvalId, "approved", "bob", { wake });
        expect(requeued).toBe(false);
        expect(run!.status).toBe("running");
        expect(run!.wakeSignal).toBeUndefined();
        expect((await db.approvals.getById(approvalId))!.status).toBe("approved");
      });

      it("resolveGateAndRequeue loses to a racing responder and rolls back", async () => {
        const { runId, approvalId } = await pausedWithApproval();
        await db.runs.resolveGateAndRequeue(approvalId, "approved", "bob", { wake });
        await db.runs.admitRun(runId);
        await expect(
          db.runs.resolveGateAndRequeue(approvalId, "rejected", "eve", { wake: { signal: "other" } }),
        ).rejects.toBeInstanceOf(ApprovalNotPendingError);
        expect((await db.runs.getRun(runId))!.wakeSignal).toBe(wake.signal);
      });

      it("resolveReplyGateAndRequeue records the reply and re-queues with the wake", async () => {
        const { runId, approvalId } = await pausedWithApproval("reply");
        const replyWake = { signal: "lastlight:approval:r:socratic_1", data: { reply: "A1" } };
        const { run, requeued } = await db.runs.resolveReplyGateAndRequeue(runId, approvalId, "A1", "alice", {
          wake: replyWake,
        });
        expect(requeued).toBe(true);
        expect(run!.status).toBe("queued");
        expect(run!.wakeData).toEqual(replyWake.data);
        await expect(
          db.runs.resolveReplyGateAndRequeue(runId, approvalId, "again", "alice", { wake: replyWake }),
        ).rejects.toBeInstanceOf(ApprovalNotPendingError);
      });

      it("the wake survives admission, lists for the reconciler, and clears only by its own name", async () => {
        const { runId, approvalId } = await pausedWithApproval();
        await db.runs.resolveGateAndRequeue(approvalId, "approved", "bob", { wake });
        await db.runs.admitRun(runId);
        expect((await db.runs.listRunningWithWake()).map((r) => r.id)).toEqual([runId]);

        // A stale delivery of some other signal must not clear the owed one.
        expect(await db.runs.clearWake(runId, "lastlight:approval:r:older")).toBe(0);
        expect(await db.runs.clearWake(runId, wake.signal)).toBe(1);
        const run = (await db.runs.getRun(runId))!;
        expect(run.wakeSignal).toBeUndefined();
        expect(run.wakeData).toBeUndefined();
        expect(await db.runs.listRunningWithWake()).toEqual([]);
      });

      it("setWake owes a signal on its own", async () => {
        const id = await makeRun({ status: "running" });
        expect(await db.runs.setWake(id, { signal: "s" })).toBe(1);
        const run = (await db.runs.getRun(id))!;
        expect(run.wakeSignal).toBe("s");
        expect(run.wakeData).toBeUndefined();
      });

      it("setDurableRunId is write-once", async () => {
        const id = await makeRun();
        expect(await db.runs.setDurableRunId(id, "ow-1", "openworkflow@0.12.0")).toBe(1);
        expect(await db.runs.setDurableRunId(id, "ow-2", "openworkflow@0.12.0")).toBe(0);
        const run = (await db.runs.getRun(id))!;
        expect(run.durableRunId).toBe("ow-1");
        expect(run.engineVersion).toBe("openworkflow@0.12.0");
      });

      it("restartRun clears the wait, the priority and any owed wake", async () => {
        const id = await makeRun({ status: "running" });
        await db.runs.requeueForAdmit(id, { notBefore: "2030-01-01T00:00:00.000Z" });
        await db.runs.setWake(id, wake);
        await db.runs.expireQueued(id, "test");
        expect(await db.runs.restartRun(id)).toBe(1);
        const run = (await db.runs.getRun(id))!;
        expect(run.status).toBe("running");
        expect(run.admitPriority).toBe(0);
        expect(run.notBefore).toBeUndefined();
        expect(run.wakeSignal).toBeUndefined();
      });
    });
  });
}
