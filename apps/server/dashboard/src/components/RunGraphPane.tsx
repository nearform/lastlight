import { useCallback, useMemo } from "react";
import clsx from "clsx";
import type { GraphNode, WorkflowGraph } from "openworkflow-graph/schema";
import type {
  WorkflowApproval,
  WorkflowRun,
  WorkflowRunExecution,
  WorkflowRunGraph,
} from "../api";
import {
  approvalsByNode,
  executionsByNode,
  nodeIdForSelection,
  runOverlay,
  selectionForNode,
} from "../lib/run-graph";
import { runPhaseRows, type PhaseRowStatus } from "../lib/run-phase-list";
import { DurableGraphView } from "./DurableGraphView";

interface Props {
  run: WorkflowRun;
  /** The run's graph document's one workflow, identity-stable across polls (re-laid out only when it changes). */
  graph: WorkflowGraph | null;
  /** The latest `GET /workflow-runs/:id/graph` answer (attempts, run status), or null while loading. */
  data: WorkflowRunGraph | null;
  executions: WorkflowRunExecution[];
  approvals: WorkflowApproval[];
  selectedPhase: string | null;
  onPhaseClick: (phase: string) => void;
}

/**
 * The run view's left column (#435 Phase 3, slice 3): a durable run laid over
 * its workflow's graph, or — for a run with no graph to draw on (an old YAML
 * run, or a version with no committed graph) — the list of what it did. A
 * durable run can switch to that list too (the graph toolbar's `list`).
 * Either way a click selects the same `phase` the transcript and phase panels
 * already read, so the session / cost drill-downs are unchanged.
 */
export function RunGraphPane(props: Props) {
  const { graph, data } = props;
  if (!data)
    return <div className="p-4 text-sm text-muted">Loading run graph…</div>;
  if (!graph) {
    const label =
      data.engine === "durable"
        ? (data.reason ?? "no graph for this run")
        : `engine: ${data.engine} — run from before the durable cut-over`;
    return <RunPhaseList {...props} label={label} />;
  }
  return <DurableRunGraph {...props} graph={graph} data={data} />;
}

function DurableRunGraph({
  run,
  graph,
  data,
  executions,
  approvals,
  selectedPhase,
  onPhaseClick,
}: Props & { graph: WorkflowGraph; data: WorkflowRunGraph }) {
  const overlay = useMemo(
    () =>
      runOverlay(graph, data.attempts, data.run, {
        executions,
        approvals,
        ...(run.notBefore ? { notBefore: run.notBefore } : {}),
      }),
    [graph, data.attempts, data.run, executions, approvals, run.notBefore],
  );
  const execsByNode = useMemo(
    () => executionsByNode(graph, executions),
    [graph, executions],
  );
  const gatesByNode = useMemo(
    () => approvalsByNode(graph, approvals),
    [graph, approvals],
  );
  const selectedId = useMemo(
    () => nodeIdForSelection(graph, selectedPhase, approvals),
    [graph, selectedPhase, approvals],
  );

  const onNodeClick = useCallback(
    (node: GraphNode, id: string) => {
      const pick = selectionForNode(id, execsByNode, gatesByNode);
      // A node with no session (a notify, a branch) still selects its own
      // name, so the panel says so rather than keeping the last selection.
      onPhaseClick(pick ?? node.label);
    },
    [execsByNode, gatesByNode, onPhaseClick],
  );

  // Repeated steps (a fix loop's `reviewer_fix_N`, `site:<id>:N`) group on one
  // node; the selected node's runs are offered here, newest last.
  const runsOfSelected = selectedId ? (execsByNode.get(selectedId) ?? []) : [];

  return (
    <div className="flex flex-col h-full min-h-0 border border-hairline rounded bg-base-100 overflow-hidden">
      <DurableGraphView
        graph={graph}
        overlay={overlay}
        {...(selectedId ? { selectedId } : {})}
        onNodeClick={onNodeClick}
        list={
          <PhaseRows
            run={run}
            executions={executions}
            approvals={approvals}
            selectedPhase={selectedPhase}
            onPhaseClick={onPhaseClick}
          />
        }
        toolbar={
          <span className="font-mono">
            {run.workflowName}
            {data.version ? `@${data.version}` : ""} · {data.attempts.length}{" "}
            steps recorded
          </span>
        }
      />
      {runsOfSelected.length > 1 && (
        <div className="shrink-0 flex flex-wrap items-center gap-1 px-2 py-1 border-t border-hairline text-2xs">
          <span className="text-muted mr-1">{runsOfSelected.length} runs:</span>
          {runsOfSelected.map((e) => (
            <button
              key={e.id}
              className={clsx(
                "badge badge-sm font-mono cursor-pointer",
                e.phase === selectedPhase ? "badge-primary" : "badge-ghost",
              )}
              onClick={() => onPhaseClick(e.phase)}
            >
              {e.phase}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const ROW_TONE: Record<PhaseRowStatus, string> = {
  done: "text-success",
  failed: "text-error",
  skipped: "text-faint",
  active: "text-warning",
  paused: "text-info",
  unmet: "text-muted",
};
const ROW_GLYPH: Record<PhaseRowStatus, string> = {
  done: "✓",
  failed: "✕",
  skipped: "⊘",
  active: "▶",
  paused: "⏳",
  unmet: "↻",
};

function RunPhaseList(props: Props & { label: string }) {
  return (
    <div className="flex flex-col h-full min-h-0 border border-hairline rounded bg-base-100 overflow-hidden">
      <div className="shrink-0 px-3 py-1.5 border-b border-hairline text-2xs text-muted font-mono">
        {props.label}
      </div>
      <PhaseRows {...props} />
    </div>
  );
}

/** What a run did, in time order: one row per step and per approval gate. */
function PhaseRows({
  run,
  executions,
  approvals,
  selectedPhase,
  onPhaseClick,
}: Pick<
  Props,
  "run" | "executions" | "approvals" | "selectedPhase" | "onPhaseClick"
>) {
  const rows = useMemo(
    () => runPhaseRows(run, executions, approvals),
    [run, executions, approvals],
  );
  return (
    <ul className="flex-1 overflow-y-auto">
      {rows.map((r) => (
        <li key={r.id} className="border-b border-hairline">
          <button
            className={clsx(
              "w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-base-300/40",
              r.id === selectedPhase && "bg-primary/15",
            )}
            onClick={() => onPhaseClick(r.id)}
          >
            <span className={clsx("w-4 text-center", ROW_TONE[r.status])}>
              {ROW_GLYPH[r.status]}
            </span>
            <span
              className={clsx(
                "font-mono truncate",
                r.kind === "approval" && "italic",
              )}
            >
              {r.kind === "approval" ? `gate: ${r.label}` : r.label}
            </span>
            <span className="ml-auto text-2xs text-faint font-mono shrink-0">
              {r.durationMs !== undefined
                ? `${Math.round(r.durationMs / 1000)}s`
                : ""}
            </span>
          </button>
        </li>
      ))}
      {rows.length === 0 && (
        <li className="p-6 text-center text-faint text-xs">nothing recorded</li>
      )}
    </ul>
  );
}
