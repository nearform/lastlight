/**
 * The cut-over's one-time stop for YAML runs (#435 Phase 3).
 *
 * From this release the durable engine is the only engine: nothing can resume
 * a run the (deleted) YAML runner started. So at boot, BEFORE boot recovery and
 * admission could pick one up, every non-terminal row with no engine (a YAML
 * row: `queued`, `running` or `paused`) is failed:
 *
 * 1. its pending approvals are rejected, so a late "approve" is "already
 *    resolved" rather than a resume of a run nothing can drive;
 * 2. the row is failed with {@link YAML_RETIRED_ERROR};
 * 3. the run's surface (issue/PR comment, Slack thread, Jira ticket) is told,
 *    best-effort, with a link to the run, that it stopped and must be started
 *    again.
 *
 * A row is failed before it is announced, so a crash in between leaves a
 * failed row and no message, never a message about a run still alive. Rows
 * are processed one at a time; a failure on one is logged and the rest go on.
 * After the first boot of this release there is nothing left to find, so
 * later boots cost one query.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import { logger } from "../../logging/logger.js";
import { runDashboardUrl } from "../../notify/model.js";
import type { StateDb } from "../../state/db.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";
import type { RunPoster } from "./notify.js";

export const YAML_RETIRED_ERROR = "stopped by the upgrade to the durable workflow engine; start it again";

/**
 * Why a run with no engine cannot be resumed, retried or approved: the YAML
 * engine that started it is gone (#435 Phase 3). Said by the retry and approval
 * routes, the GitHub/Slack approval path, and admission when one is promoted.
 */
export const PREDATES_DURABLE_ERROR =
  "this run predates the durable workflow engine and cannot be resumed; start it again";

export interface RetiredYamlRun {
  runId: string;
  workflow: string;
  status: WorkflowRun["status"];
}

export async function retireYamlRuns(
  db: StateDb,
  opts: { log?: LoggerPort; post?: RunPoster; publicUrl?: string } = {},
): Promise<RetiredYamlRun[]> {
  const log = opts.log ?? logger("durable-cutover");
  const retired: RetiredYamlRun[] = [];
  for (const run of await db.runs.listActive()) {
    if (run.engine != null) continue;
    try {
      for (const a of await db.approvals.listForWorkflow(run.id)) {
        if (a.status === "pending") await db.approvals.respond(a.id, "rejected", "lastlight", YAML_RETIRED_ERROR);
      }
      await db.runs.finishRun(run.id, "failed", { error: YAML_RETIRED_ERROR });
    } catch (err) {
      log.warn("could not stop a YAML run left in flight by the engine upgrade", { runId: run.id, err });
      continue;
    }
    retired.push({ runId: run.id, workflow: run.workflowName, status: run.status });
    log.warn("stopped a YAML run left in flight by the engine upgrade", {
      runId: run.id,
      workflow: run.workflowName,
      was: run.status,
    });
    if (opts.post) {
      const link = runDashboardUrl(opts.publicUrl, run.id, run.workflowName);
      await opts
        .post(run, yamlRetiredNotice(run.workflowName, link))
        .catch((err: unknown) => log.warn("could not post the engine-upgrade notice", { runId: run.id, err }));
    }
  }
  if (retired.length > 0) log.info("YAML runs stopped by the engine upgrade", { count: retired.length });
  return retired;
}

/** What a stopped YAML run's surface is told. */
export function yamlRetiredNotice(workflow: string, link?: string): string {
  return (
    `This \`${workflow}\` run was stopped: Last Light was upgraded to a new workflow engine, ` +
    `which cannot continue runs started before the upgrade.${link ? ` [Run details](${link}).` : ""} ` +
    `Start it again to run it on the new engine.`
  );
}
