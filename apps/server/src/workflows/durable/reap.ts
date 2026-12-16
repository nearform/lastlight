/**
 * Reap-on-completion for a durable run (issue #106,
 * `cleanup.sandbox.reapOnCompletion`): the moment a run SUCCEEDS, its
 * ephemeral workspace (`$STATE_DIR/sandboxes/<taskId>/`) is removed, instead
 * of waiting up to `retentionHours` for the hourly sweep.
 *
 * Only `policy.workspace: per-run` workspaces. The per-target ones
 * (`per-target-reuse` / `per-target-recreate`) are a warm cache (issue #107)
 * the sweep's age + LRU budget owns. A failed or cancelled run keeps its
 * workspace for post-mortem (cancel reaps through the admin route). The run's
 * checkpoints live in the BlobStore, not the workspace, so removing it costs a
 * finished run nothing.
 *
 * The bridge's finish hook calls it exactly once per run (`finishRun` is a
 * compare-and-set), after the engine run ended, so no step of the run is still
 * using the directory. Best-effort: never throws into the finished run.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { reapSandboxWorkspace } from "../../sandbox/reap.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";

export interface ReapOnSuccessOptions {
  /** `cleanup.sandbox.reapOnCompletion` (default on). */
  enabled: boolean;
  stateDir: string;
  sandboxDir?: string;
  /** The artifact-store namespace of the workspace, collected once the dir went. */
  gc?: (taskId: string) => Promise<void>;
  /** Test seam: the live-container probe (`reapSandboxWorkspace`'s default runs `docker ps`). */
  isLive?: (taskId: string) => boolean;
  log: LoggerPort;
}

/** Reap the workspace of a run that just succeeded. Returns whether it was removed. */
export async function reapSucceededRunWorkspace(
  run: WorkflowRun,
  def: Pick<WorkflowDefinition, "policy"> | undefined,
  o: ReapOnSuccessOptions,
): Promise<boolean> {
  if (!o.enabled || run.status !== "succeeded") return false;
  if (def?.policy?.workspace !== "per-run") return false;
  const taskId = (run.context as { taskId?: unknown } | undefined)?.taskId;
  if (typeof taskId !== "string" || !taskId) return false;
  try {
    const { removed } = reapSandboxWorkspace({
      taskId,
      stateDir: o.stateDir,
      sandboxDir: o.sandboxDir,
      ...(o.isLive ? { isLive: o.isLive } : {}),
    });
    // The artifact namespace only once the dir itself went: redundant on the
    // local backend (same tree), the hook a remote backend needs.
    if (removed && o.gc) {
      await o.gc(taskId).catch((err: unknown) => o.log.warn("artifact gc failed after reaping a run's workspace", { runId: run.id, taskId, err }));
    }
    return removed;
  } catch (err) {
    o.log.warn("could not reap a succeeded run's workspace; the sweep will", { runId: run.id, taskId, err });
    return false;
  }
}
