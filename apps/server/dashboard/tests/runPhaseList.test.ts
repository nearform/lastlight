/**
 * A run with no graph (an old YAML run, #435 Phase 3 slice 3 item 4) is drawn
 * from its own rows (`lib/run-phase-list.ts`), and the default selection
 * searches the run's own step order (`phasesInRunOrder`).
 */
import { describe, expect, it } from "vitest";
import { runPhaseRows } from "../src/lib/run-phase-list";
import { defaultPhase, phasesInRunOrder } from "../src/lib/default-phase";

const executions = [
  { phase: "architect", startedAt: "2026-12-01T10:02:00Z", durationMs: 2000, success: true },
  { phase: "guardrails", startedAt: "2026-12-01T10:00:00Z", durationMs: 1000, success: true, sessionId: "s1" },
  { phase: "executor", startedAt: "2026-12-01T10:05:00Z", success: null },
  { phase: "pr", startedAt: "2026-12-01T10:06:00Z", success: false, stopReason: "skipped" },
  { phase: "site_sandbox", startedAt: "2026-12-01T10:06:30Z", success: true, stopReason: "resource_usage" },
];

describe("runPhaseRows", () => {
  it("lists what the run did in time order, with gates and history-only markers, and no usage rows", () => {
    const rows = runPhaseRows(
      {
        status: "failed",
        phaseHistory: [
          { phase: "phase_0", success: true, timestamp: "2026-12-01T09:59:00Z" },
          { phase: "waiting_approval", success: true, timestamp: "2026-12-01T10:03:00Z" },
        ],
      },
      executions,
      [{ id: "a1", gate: "post_architect", status: "approved", createdAt: "2026-12-01T10:03:00Z" }],
    );
    expect(rows.map((r) => [r.id, r.status])).toEqual([
      ["phase_0", "done"],
      ["guardrails", "done"],
      ["architect", "done"],
      ["approval:a1", "done"],
      ["executor", "failed"], // unfinished on a terminal run
      ["pr", "skipped"],
    ]);
  });

  it("an unfinished step on a live run is active; a pending gate is paused", () => {
    const rows = runPhaseRows({ status: "paused" }, [executions[2]!], [{ id: "a2", gate: "g", status: "pending" }]);
    expect(rows.find((r) => r.id === "executor")?.status).toBe("active");
    expect(rows.find((r) => r.id === "approval:a2")?.status).toBe("paused");
  });
});

describe("phasesInRunOrder", () => {
  it("is the run's step names in start order, once each, and feeds defaultPhase", () => {
    expect(phasesInRunOrder(executions).map((p) => p.name)).toEqual(["guardrails", "architect", "executor", "pr", "site_sandbox"]);
    expect(defaultPhase(phasesInRunOrder(executions), executions)).toBe("guardrails");
  });
});
