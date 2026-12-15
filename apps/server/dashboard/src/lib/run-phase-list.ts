/**
 * A run drawn as a plain list of what it did, in time order (#435 Phase 3,
 * slice 3, item 4): the view for a run with no graph to draw on — an old YAML
 * run (whose definitions go away with the YAML dialect), or a durable run of a
 * version with no committed graph. Built only from the run's own rows: its
 * executions, its phase history and its approvals; never a definition.
 */

export type PhaseRowStatus = "done" | "failed" | "skipped" | "active" | "paused" | "unmet";

export interface PhaseRow {
  /** The selection id: the step name, or `approval:<id>` for a gate. */
  id: string;
  label: string;
  status: PhaseRowStatus;
  at?: string;
  durationMs?: number;
  kind: "phase" | "approval";
}

interface ExecutionLike {
  phase: string;
  startedAt?: string;
  durationMs?: number;
  success?: boolean | null;
  stopReason?: string | null;
}
interface HistoryLike {
  phase?: string;
  success?: boolean;
  timestamp?: string;
}
interface ApprovalLike {
  id: string;
  gate: string;
  status: string;
  createdAt?: string;
  respondedAt?: string;
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
/** The server's bookkeeping row for a fan-out's sandbox reading (`RESOURCE_USAGE_STOP_REASON`). */
const RESOURCE_USAGE = "resource_usage";

function execStatus(e: ExecutionLike, terminal: boolean): PhaseRowStatus {
  if (e.success === true) return e.stopReason === "condition_not_met" ? "unmet" : "done";
  if (e.success === false) return e.stopReason === "skipped" ? "skipped" : "failed";
  return terminal ? "failed" : "active";
}

export function runPhaseRows(
  run: { status: string; phaseHistory?: readonly HistoryLike[] },
  executions: readonly ExecutionLike[],
  approvals: readonly ApprovalLike[] = [],
): PhaseRow[] {
  const terminal = TERMINAL.has(run.status);
  const rows = new Map<string, PhaseRow>();
  const sorted = [...executions].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  for (const e of sorted) {
    if (e.stopReason === RESOURCE_USAGE) continue;
    const prev = rows.get(e.phase);
    rows.set(e.phase, {
      id: e.phase,
      label: e.phase,
      status: execStatus(e, terminal),
      kind: "phase",
      ...((prev?.at ?? e.startedAt) ? { at: prev?.at ?? e.startedAt } : {}),
      ...(typeof e.durationMs === "number" ? { durationMs: (prev?.durationMs ?? 0) + e.durationMs } : {}),
    });
  }
  for (const h of run.phaseHistory ?? []) {
    if (!h?.phase || rows.has(h.phase)) continue;
    if (h.phase === "waiting_approval" && approvals.length > 0) continue;
    rows.set(h.phase, {
      id: h.phase,
      label: h.phase,
      status: h.success === false ? "failed" : "done",
      kind: "phase",
      ...(h.timestamp ? { at: h.timestamp } : {}),
    });
  }
  for (const a of approvals) {
    const id = `approval:${a.id}`;
    rows.set(id, {
      id,
      label: a.gate,
      status: a.status === "approved" ? "done" : a.status === "rejected" ? "failed" : "paused",
      kind: "approval",
      ...(a.createdAt ? { at: a.createdAt } : {}),
    });
  }
  return [...rows.values()].sort((a, b) => (a.at ?? "￿").localeCompare(b.at ?? "￿"));
}
