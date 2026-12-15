/**
 * A durable run laid over its workflow's flow graph (#435 Phase 3, slice 3).
 *
 * Pure: the graph document (`GET /workflows/:name/graph`, or the run's own
 * version from `GET /workflow-runs/:id/graph`), the run's step attempts (each
 * already named as its graph node by the server's `graph-names.ts`), its
 * `executions` rows and its approvals go in; an `openworkflow-graph` overlay
 * and the node ↔ selection maps the run view needs come out. The component
 * (`DurableRunGraph`) only renders.
 *
 * The selection model is the pipeline's: a selected "phase" is an execution's
 * recorded step name (`reviewer_fix_2`), or `approval:<approvalId>` for a gate,
 * so the transcript / phase panels beside the graph work unchanged.
 */

import { overlayFromAttempts, type AttemptRecord, type NodeRunState, type RunOverlay } from "openworkflow-graph/live";
import { matchSteps } from "openworkflow-graph/match";
import type { GraphDocument, GraphNode, WorkflowGraph } from "openworkflow-graph/schema";

/** One step attempt as the server sends it: `stepName` is the graph node's name. */
export interface RunGraphAttempt extends AttemptRecord {
  /** What the kernel recorded (`approval:plan:request`, `architect:resume:1`). */
  recordedName?: string;
}

/** The fields of a `WorkflowRunExecution` read here. */
export interface ExecutionLike {
  phase: string;
  startedAt?: string;
  success?: boolean | null;
  stopReason?: string | null;
}

/** The fields of a `WorkflowApproval` read here. */
export interface ApprovalLike {
  id: string;
  gate: string;
  status: string;
  createdAt?: string;
}

/** The kinds of step a run can park on (`PARK_KINDS` server-side). */
export const PARK_KINDS = ["approval", "sleep", "admit"] as const;

/** The one workflow a committed graph document holds. */
export function workflowOf(doc: GraphDocument | null | undefined, name?: string): WorkflowGraph | undefined {
  if (!doc) return undefined;
  return doc.workflows.find((w) => w.name === name) ?? doc.workflows[0];
}

/**
 * A gate's own bookkeeping steps (`approval:<gate>:request`, `:check`,
 * `admit:<key>:park`) fold onto the gate's node server-side. Counted as
 * attempts they would read "(3 attempts)" on every gate, so they are dropped
 * whenever the gate's wait itself was recorded; alone (the run is still
 * asking), they stand in for it.
 */
const GATE_BOOKKEEPING = /^(?:approval|admit):.+:(?:request|check|park)$/;

export function overlayAttempts(attempts: readonly RunGraphAttempt[]): RunGraphAttempt[] {
  const hasWait = new Set(
    attempts.filter((a) => !GATE_BOOKKEEPING.test(a.recordedName ?? a.stepName)).map((a) => a.stepName),
  );
  return attempts.filter((a) => !(GATE_BOOKKEEPING.test(a.recordedName ?? a.stepName) && hasWait.has(a.stepName)));
}

/** The graph node a recorded step name is drawn on, if any. */
export function nodeForStep(graph: WorkflowGraph, stepName: string): GraphNode | undefined {
  return matchSteps(graph, [stepName]).matched[0]?.node;
}

/** Each node's executions, in start order: a fix loop's `reviewer_fix_1`, `_2` group under one node. */
export function executionsByNode<E extends ExecutionLike>(graph: WorkflowGraph, executions: readonly E[]): Map<string, E[]> {
  const out = new Map<string, E[]>();
  const sorted = [...executions].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  const { matched } = matchSteps(
    graph,
    sorted.map((e) => e.phase),
  );
  // matchSteps keeps input order and drops the unmatched; walk both together.
  let i = 0;
  for (const e of sorted) {
    const m = matched[i];
    if (m && m.stepName === e.phase) {
      out.set(m.node.id, [...(out.get(m.node.id) ?? []), e]);
      i++;
    }
  }
  return out;
}

/** Each gate node's approvals (`approval:<gate>` is the node's name). */
export function approvalsByNode<A extends ApprovalLike>(graph: WorkflowGraph, approvals: readonly A[]): Map<string, A[]> {
  const out = new Map<string, A[]>();
  for (const a of approvals) {
    const node = nodeForStep(graph, `approval:${a.gate}`);
    if (node) out.set(node.id, [...(out.get(node.id) ?? []), a]);
  }
  return out;
}

/**
 * What selecting a node selects: its latest execution's step name, else its
 * latest approval (`approval:<id>`), else nothing (a notify, a branch: no session).
 */
export function selectionForNode(
  nodeId: string,
  execs: ReadonlyMap<string, readonly ExecutionLike[]>,
  approvals: ReadonlyMap<string, readonly ApprovalLike[]>,
): string | null {
  const e = execs.get(nodeId);
  if (e?.length) return e[e.length - 1]!.phase;
  const a = approvals.get(nodeId);
  if (a?.length) return `approval:${a[a.length - 1]!.id}`;
  return null;
}

/** The node a selection is drawn on (the reverse of {@link selectionForNode}). */
export function nodeIdForSelection(
  graph: WorkflowGraph,
  selected: string | null | undefined,
  approvals: readonly ApprovalLike[],
): string | undefined {
  if (!selected) return undefined;
  if (selected.startsWith("approval:")) {
    const approval = approvals.find((a) => `approval:${a.id}` === selected);
    if (approval) return nodeForStep(graph, `approval:${approval.gate}`)?.id;
  }
  return nodeForStep(graph, selected)?.id;
}

const SKIPPED: NodeRunState = { status: "canceled", attempts: 0, runs: 0, succeeded: 0, detail: "skipped" };

/**
 * The run overlay: a status per node from the step attempts (completed,
 * failed, running, parked on a gate), repeated steps counted on their node
 * (`✓ ×3`), plus two things the attempts do not say:
 *
 * - a node whose only executions are skipped ledger rows (a cascade skip
 *   writes one per step it passes over) is drawn `canceled` / "skipped";
 * - the parked node carries why: the pending approval, or the `not_before`
 *   of a `ctx.admit` / usage-limit wait.
 */
export function runOverlay(
  graph: WorkflowGraph,
  attempts: readonly RunGraphAttempt[],
  run: { status: string; error?: string } | undefined,
  extras: {
    executions?: readonly ExecutionLike[];
    approvals?: readonly ApprovalLike[];
    /** The row's `notBefore`: when a parked admit may be admitted again. */
    notBefore?: string;
  } = {},
): RunOverlay {
  const overlay = overlayFromAttempts(graph, overlayAttempts(attempts), run, {
    // Every durable step is an OpenWorkflow `function` (or signal wait); the
    // graph's kinds (`agent`, `notify`, …) are Last Light's. Match by name.
    kindOf: () => undefined,
  });
  const states: Record<string, NodeRunState> = { ...overlay.states };

  for (const [nodeId, execs] of executionsByNode(graph, extras.executions ?? [])) {
    if (!states[nodeId] && execs.every((e) => e.stopReason === "skipped")) states[nodeId] = SKIPPED;
  }

  const pending = (extras.approvals ?? []).filter((a) => a.status === "pending");
  for (const [nodeId, list] of approvalsByNode(graph, pending)) {
    const prev = states[nodeId];
    states[nodeId] = {
      ...(prev ?? { attempts: 0, runs: 1, succeeded: 0 }),
      status: "waiting",
      detail: `awaiting approval (${list[list.length - 1]!.gate})`,
    };
    overlay.parked = nodeId;
    delete overlay.current;
  }

  if (overlay.parked && extras.notBefore) {
    const node = graph.graph.nodes.find((n) => n.id === overlay.parked);
    const prev = states[overlay.parked];
    if (node?.kind === "admit" && prev) states[overlay.parked] = { ...prev, detail: `until ${extras.notBefore}` };
  }

  return { ...overlay, states };
}

/**
 * The definition view's overlay: no run, just the park points marked, so a
 * reader sees at a glance where a run of this workflow can wait (and so where a
 * deploy can find it waiting).
 */
export function parkPointOverlay(graph: WorkflowGraph): RunOverlay {
  const states: Record<string, NodeRunState> = {};
  for (const n of graph.graph.nodes) {
    if (n.type !== "step" || !(PARK_KINDS as readonly string[]).includes(n.kind ?? "")) continue;
    states[n.id] = {
      status: n.kind === "sleep" ? "sleeping" : "waiting",
      attempts: 0,
      runs: 0,
      succeeded: 0,
      detail: `park point (${n.kind})`,
    };
  }
  return { states };
}

/** The park-point nodes of a graph, in graph order (the definition view's legend). */
export function parkPoints(graph: WorkflowGraph): GraphNode[] {
  return graph.graph.nodes.filter((n) => n.type === "step" && (PARK_KINDS as readonly string[]).includes(n.kind ?? ""));
}

/** Nodes the extractor could not follow. A committed graph has none (`graphs.test.ts`). */
export function opaqueNodes(graph: WorkflowGraph): GraphNode[] {
  return graph.graph.nodes.filter((n) => n.type === "opaque" || (n.type === "step" && n.name?.type === "opaque"));
}

/** A GitHub link to a span of the port's source, relative to `apps/server`. */
export function sourceUrl(file: string, line?: number, ref = "main"): string {
  return `https://github.com/nearform/lastlight/blob/${ref}/apps/server/${file}${line ? `#L${line}` : ""}`;
}
