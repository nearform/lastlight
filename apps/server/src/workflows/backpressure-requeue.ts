import type { StateDb } from "../state/db.js";
import { MAX_USAGE_LIMIT_REQUEUES } from "../engine/claude-code/model-ref.js";

/**
 * Put a run that stopped on backpressure back in the queue. Capacity
 * (`notBefore` unset) always requeues. A usage-limit wait (`notBefore` set,
 * #497) requeues at most {@link MAX_USAGE_LIMIT_REQUEUES} times per run; past
 * that the run fails with a message saying why, and `capped` is returned so the
 * caller can say so too. Shared by the fresh-dispatch and resume paths.
 */
export async function requeueOnBackpressure(
  db: Pick<StateDb, "runs">,
  runId: string,
  notBefore: string | undefined,
): Promise<"requeued" | "capped"> {
  if (!notBefore) {
    await db.runs.requeueRunning(runId);
    return "requeued";
  }
  const res = await db.runs.requeueForUsageLimit(runId, notBefore, MAX_USAGE_LIMIT_REQUEUES);
  if (res !== "capped") return "requeued";
  await db.runs.finishRun(runId, "failed", {
    error:
      `Hit the model's usage limit ${MAX_USAGE_LIMIT_REQUEUES + 1} times; not waiting again. ` +
      "Check the subscription's usage, then retry the run.",
  });
  return "capped";
}
