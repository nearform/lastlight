/**
 * The retired-version sweep (#435 decision 5: "fail loudly on a retired
 * version"; spike E).
 *
 * OpenWorkflow's workers claim ANY due run. One whose `(name, version)` no
 * registered definition matches is failed with OpenWorkflow's
 * missing-definition retry policy (backoff, unlimited attempts) and claimed
 * again forever, silently: nothing is logged on that path. A parked run is not
 * due, so the churn starts the moment anything wakes it.
 *
 * So, at boot BEFORE the worker starts, and on every durable sweep after, for
 * each non-terminal engine run whose `(name, version)` is not registered:
 *
 * 1. reject its pending approvals, so a late "approve" cannot reach it;
 * 2. fail the `workflow_runs` row ("workflow version retired");
 * 3. cancel the engine run (a cancelled run is never claimable again).
 *
 * Row first, engine second: a crash in between leaves the engine run active
 * and the next sweep finishes the job (`finishRun` on a failed row is a
 * no-op). Then the run's surface (issue/PR comment, Slack thread) is told
 * the run stopped and how to get it going again, best-effort.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import type { StateDb } from "../../state/db.js";
import { logger } from "../../logging/logger.js";
import { runDashboardUrl } from "../../notify/model.js";
import type { RunPoster } from "./notify.js";
import type { DurableRunInput, DurableRuntime } from "./runtime.js";

export interface RetiredRun {
  engineRunId: string;
  /** The `workflow_runs` id, when the engine input carried one. */
  runId: string | null;
  workflow: string;
  version: string | null;
}

const key = (name: string, version: string | null) => `${name}@${version ?? ""}`;

export async function sweepRetiredVersions(
  db: StateDb,
  runtime: DurableRuntime,
  opts: { log?: LoggerPort; post?: RunPoster; publicUrl?: string } = {},
): Promise<RetiredRun[]> {
  const log = opts.log ?? logger("durable-retired");
  const known = new Set(runtime.definitions().map((d) => key(d.name, d.version)));
  const retired: RetiredRun[] = [];
  for await (const run of runtime.engine.activeRuns()) {
    if (known.has(key(run.workflowName, run.version))) continue;
    await new Promise<void>((r) => setImmediate(r));
    const runId = (run.input as Partial<DurableRunInput> | null)?.runId ?? null;
    const reason = `workflow version retired: ${key(run.workflowName, run.version)}`;
    try {
      if (runId) {
        for (const a of await db.approvals.listForWorkflow(runId)) {
          if (a.status === "pending") await db.approvals.respond(a.id, "rejected", "lastlight", reason);
        }
        await db.runs.finishRun(runId, "failed", { error: reason });
      }
      await runtime.engine.cancel(run.id);
    } catch (err) {
      log.warn("could not retire a run of an unregistered workflow version", { runId, engineRunId: run.id, err });
      continue;
    }
    log.warn("retired a run of an unregistered workflow version", {
      runId,
      engineRunId: run.id,
      workflow: run.workflowName,
      version: run.version,
    });
    retired.push({ engineRunId: run.id, runId, workflow: run.workflowName, version: run.version });
    const row = runId && opts.post ? await db.runs.getRun(runId) : null;
    if (row && opts.post) {
      const link = runDashboardUrl(opts.publicUrl, row.id, row.workflowName);
      await opts
        .post(row, retiredNotice(run.workflowName, run.version, link))
        .catch((err: unknown) => log.warn("could not post the retired-run notice", { runId, err }));
    }
  }
  return retired;
}

/** What the run's surface is told when a deploy retires its version. */
export function retiredNotice(workflow: string, version: string | null, link?: string): string {
  return (
    `This \`${workflow}\` run (version ${version ?? "unversioned"}) was stopped: a deploy retired that workflow version, ` +
    `so it cannot continue.${link ? ` [Run details](${link}).` : ""} Start it again to run on the current version.`
  );
}
