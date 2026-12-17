/**
 * Rows no engine owns (`workflow_runs.engine IS NULL`), closed at boot.
 *
 * Two kinds of row have no engine:
 *
 * - **records**: rows written to note an event, never admitted or resumed —
 *   the PR escalation, fork-notice and retry-intervention rows
 *   (`engine/pr-escalation.ts`) and an eval's bookkeeping row
 *   (`durable/evals.ts`). Each is created `running` and finished straight
 *   away, so only a crash between the two leaves one active;
 * - **runs from before the durable engine** (#435). The Phase 3 cut-over
 *   failed every one left in flight and told its surface; this sweep is what
 *   remains of that step, and finds none of them on a host that has booted any
 *   release since.
 *
 * Nothing can drive either kind, so at boot, before boot recovery and
 * admission could pick one up, every non-terminal engine-less row is failed
 * with {@link UNFINISHED_RECORD_ERROR} and its pending gates are rejected (a
 * late "approve" then reads "already resolved"). Rows are processed one at a
 * time; a failure on one is logged and the rest go on. A boot with nothing to
 * close costs one query.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import { logger } from "../../logging/logger.js";
import type { StateDb } from "../../state/db.js";

export const UNFINISHED_RECORD_ERROR = "left unfinished by a restart; no workflow engine owns this row";

/**
 * Why a row with no engine cannot be retried: there is no stored workflow
 * input to start from. Said by the dashboard's retry route.
 */
export const NO_ENGINE_ERROR =
  "this row has no workflow engine (it records an event, or predates the durable engine), so it cannot be retried; start the workflow again";

export async function closeEngineLessRuns(db: StateDb, opts: { log?: LoggerPort } = {}): Promise<string[]> {
  const log = opts.log ?? logger("durable-boot");
  const closed: string[] = [];
  for (const run of await db.runs.listActive()) {
    if (run.engine != null) continue;
    try {
      for (const a of await db.approvals.listForWorkflow(run.id)) {
        if (a.status === "pending") await db.approvals.respond(a.id, "rejected", "lastlight", UNFINISHED_RECORD_ERROR);
      }
      await db.runs.finishRun(run.id, "failed", { error: UNFINISHED_RECORD_ERROR });
    } catch (err) {
      log.warn("could not close an engine-less row", { runId: run.id, err });
      continue;
    }
    closed.push(run.id);
    log.warn("closed an engine-less row left unfinished", { runId: run.id, workflow: run.workflowName, was: run.status });
  }
  return closed;
}
