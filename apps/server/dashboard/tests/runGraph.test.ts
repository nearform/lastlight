/**
 * The durable graphs in the dashboard (#435 Phase 3, slice 3, item 5):
 *
 * - every committed graph (`apps/server/workflow-graphs/*.json`) lays out with
 *   the component's own layout (`openworkflow-graph/react`'s `layoutGraph`, the
 *   ELK pass `WorkflowGraph` runs) with no opaque node;
 * - the run overlay places a recorded `build` run, with a fix loop and a parked
 *   approval, on the right nodes, and node clicks select the session the
 *   pipeline's panels already read.
 */
import { describe, expect, it } from "vitest";
import { layoutGraph } from "openworkflow-graph/react";
import { summarize } from "openworkflow-graph/render";
import type { GraphDocument } from "openworkflow-graph/schema";
import buildStepNames from "../../tests/workflows/durable/fixtures/step-names/build.json";
import {
  approvalsByNode,
  GRAPH_SUMMARY,
  executionsByNode,
  nodeIdForSelection,
  opaqueNodes,
  parkPoints,
  runOverlay,
  selectionForNode,
  workflowOf,
  type RunGraphAttempt,
} from "../src/lib/run-graph";

const docs = import.meta.glob<GraphDocument>("../../workflow-graphs/*.json", { eager: true, import: "default" });
const buildDoc = Object.entries(docs).find(([path]) => path.endsWith("/build@1.json"))![1];
const build = workflowOf(buildDoc, "build")!;

/**
 * The server names each attempt as its graph node (`graph-names.ts`
 * `graphStepName`) before the dashboard sees it. Mirrored here (no import edge
 * to core) to turn a recorded step sequence into what the route sends.
 */
function serverFold(recorded: string): string {
  const usageLimit = /^admit:(.+):usage-limit:\d+(?::park|:check)?$/.exec(recorded);
  if (usageLimit) return usageLimit[1]!;
  const resume = /^(.+):resume:\d+$/.exec(recorded);
  if (resume) return resume[1]!;
  const gate = /^((?:approval|admit):.+):(?:request|check|park)$/.exec(recorded);
  if (gate) return gate[1]!;
  return recorded;
}

/** A recorded port test's step sequence, replays dropped, as the run's attempts. */
function attemptsFrom(log: string[], parkedOn?: string): RunGraphAttempt[] {
  const seen = new Set<string>();
  const out: RunGraphAttempt[] = [];
  for (const entry of log) {
    const [kind, ...rest] = entry.split(":");
    const name = rest.join(":");
    if (seen.has(name)) continue;
    seen.add(name);
    const waiting = name === parkedOn;
    out.push({
      stepName: serverFold(name),
      recordedName: name,
      kind: kind === "wait" ? "signal-wait" : "function",
      status: waiting ? "running" : "completed",
      stepIndex: out.length,
    });
  }
  return out;
}

describe("the definition view's graphs", () => {
  const entries = Object.entries(docs);

  it("has a committed graph for every port", () => {
    expect(entries.length).toBeGreaterThanOrEqual(16);
  });

  for (const [path, doc] of entries) {
    it(`${path.split("/").pop()} lays out with no opaque node`, async () => {
      const wf = workflowOf(doc)!;
      expect(opaqueNodes(wf)).toEqual([]);
      const layout = await layoutGraph(wf);
      const placed = new Set(layout.nodes.map((n) => n.id));
      for (const n of wf.graph.nodes) expect(placed.has(n.id), `${n.id} (${n.label}) placed`).toBe(true);
    });
  }

  it("lists the park points: build parks on its approvals", () => {
    const parks = parkPoints(build).map((n) => n.label);
    expect(parks).toContain("approval:post_architect");
  });
});

describe("a recorded build run on the build graph", () => {
  // The port test with both gates on (post_architect approved, post_reviewer:1
  // approved, then REQUEST_CHANGES → fix → re-review), cut before the PR and
  // ended on a second reviewer gate left pending: a fix loop and a parked approval.
  const fixLoop = Object.entries(buildStepNames as Record<string, string[][]>).find(([k]) =>
    k.includes("the gates are the run's FROZEN options"),
  )![1][0]!;
  const log = [
    ...fixLoop.filter((s) => !s.includes(":pr")),
    "gate:approval:post_reviewer:2:request",
    "gate:approval:post_reviewer:2:check",
    "wait:approval:post_reviewer:2",
  ];
  const attempts = attemptsFrom(log, "approval:post_reviewer:2");
  const executions = [
    { phase: "guardrails", startedAt: "2026-12-15T10:00:00Z", success: true },
    { phase: "guardrails_gate", startedAt: "2026-12-15T10:01:00Z", success: true },
    { phase: "architect", startedAt: "2026-12-15T10:02:00Z", success: true },
    { phase: "executor", startedAt: "2026-12-15T10:03:00Z", success: true },
    { phase: "reviewer", startedAt: "2026-12-15T10:04:00Z", success: true },
    { phase: "reviewer_fix_1", startedAt: "2026-12-15T10:05:00Z", success: true },
    { phase: "reviewer_recheck_1", startedAt: "2026-12-15T10:06:00Z", success: true },
  ];
  const approvals = [{ id: "ap-2", gate: "post_reviewer:2", status: "pending", createdAt: "2026-12-15T10:07:00Z" }];
  const node = (label: string) => build.graph.nodes.find((n) => n.label === label)!;
  const overlay = runOverlay(build, attempts, { status: "sleeping" }, { executions, approvals });

  it("draws each agent step on its own node, succeeded", () => {
    for (const label of ["guardrails", "architect", "executor", "reviewer", "reviewer_fix_*", "reviewer_recheck_*"]) {
      expect(overlay.states?.[node(label).id]?.status, label).toBe("succeeded");
    }
    expect(overlay.states?.[node("guardrails_gate").id]?.status).toBe("succeeded");
  });

  it("parks on the pending reviewer gate, with its gate named, not on the pr", () => {
    const gate = node("approval:*:*");
    expect(overlay.parked).toBe(gate.id);
    expect(overlay.states?.[gate.id]).toMatchObject({ status: "waiting", detail: expect.stringContaining("post_reviewer:2") });
    expect(overlay.states?.[node("pr").id]).toBeUndefined();
  });

  it("counts a gate once, not once per bookkeeping step", () => {
    const pa = overlay.states?.[node("approval:post_architect").id];
    expect(pa?.status).toBe("succeeded");
    expect(pa?.attempts).toBe(1);
  });

  it("groups a repeated step's executions under its node, in order", () => {
    const byNode = executionsByNode(build, executions);
    expect(byNode.get(node("reviewer_fix_*").id)?.map((e) => e.phase)).toEqual(["reviewer_fix_1"]);
    const two = executionsByNode(build, [
      ...executions,
      { phase: "reviewer_fix_2", startedAt: "2026-12-15T10:08:00Z", success: true },
    ]);
    expect(two.get(node("reviewer_fix_*").id)?.map((e) => e.phase)).toEqual(["reviewer_fix_1", "reviewer_fix_2"]);
  });

  it("a node click selects the latest session, a gate its approval, and selection maps back to the node", () => {
    const execs = executionsByNode(build, executions);
    const gates = approvalsByNode(build, approvals);
    expect(selectionForNode(node("architect").id, execs, gates)).toBe("architect");
    expect(selectionForNode(node("approval:*:*").id, execs, gates)).toBe("approval:ap-2");
    expect(selectionForNode(node("notify:guardrails:start").id, execs, gates)).toBeNull();
    expect(nodeIdForSelection(build, "reviewer_fix_1", approvals)).toBe(node("reviewer_fix_*").id);
    expect(nodeIdForSelection(build, "approval:ap-2", approvals)).toBe(node("approval:*:*").id);
  });

  it("draws a step that only has skipped ledger rows as skipped", () => {
    const skipped = runOverlay(build, attemptsFrom(["notify:notify:guardrails:start", "agent:guardrails"]), { status: "failed" }, {
      executions: [{ phase: "architect", stopReason: "skipped", success: false }],
    });
    expect(skipped.states?.[node("architect").id]).toMatchObject({ status: "canceled", detail: "skipped" });
  });
});

describe("the summary keeps every agent step", () => {
  // Without `keep`, pr-review's summary folded `siteReview()` into one
  // "N steps inside" box and its agent lanes (each a transcript) were
  // unreachable from the run view.
  for (const [path, doc] of Object.entries(docs)) {
    const graph = doc.workflows[0]?.graph;
    if (!graph) continue;
    it(path.split("/").pop() ?? path, () => {
      const agents = graph.nodes.filter((n) => n.type === "step" && n.kind === "agent").map((n) => n.id);
      const shown = new Set(summarize(graph, GRAPH_SUMMARY).graph.nodes.map((n) => n.id));
      expect(agents.filter((id) => !shown.has(id))).toEqual([]);
    });
  }
});
