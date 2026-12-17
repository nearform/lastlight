/**
 * Boot recovery for queued runs.
 *
 * A run still `queued` (waiting on the concurrency cap) when the server died
 * carries the enqueue clock of the previous process. The admission TTL sweep
 * measures the wait from it, so on the first tick after boot it would expire
 * the run to the non-retryable `cancelled` with "dropped from queue", and the
 * work would be lost to a restart. So every owned queued row gets a fresh
 * enqueue clock (`db.runs.requeue`) at boot, and admission promotes it as slots
 * free. Nothing is dispatched here: admission owns promotion.
 *
 * Runs after `closeEngineLessRuns`, so the rows it finds are durable ones. Running
 * and paused rows are not touched: the durable worker re-claims a running
 * engine run once its lease lapses, the bridge's reconciler heals the row, and
 * a paused run waits for its approval.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import { isOwnedRun, type StateDb } from "../state/db.js";
import { logger } from "../logging/logger.js";

export async function refreshQueuedRuns(db: StateDb, log: LoggerPort = logger("boot-recovery")): Promise<number> {
  // `listActive` is a display read and returns every engine's rows; recovery
  // only ever touches runs this build owns (KNOWN_RUN_ENGINES). A newer
  // engine's runs are left exactly as they are, for that engine to reclaim.
  const all = await db.runs.listActive();
  const foreign = all.filter((r) => !isOwnedRun(r));
  if (foreign.length > 0) {
    log.warn("Leaving run(s) owned by another workflow engine untouched", {
      count: foreign.length,
      engines: [...new Set(foreign.map((r) => r.engine))],
    });
  }
  let requeued = 0;
  for (const run of all) {
    if (run.status !== "queued" || !isOwnedRun(run)) continue;
    requeued += await db.runs.requeue(run.id);
  }
  if (requeued > 0) log.info("Refreshed queue clock for queued run(s) — admission will promote them", { requeued });
  return requeued;
}
