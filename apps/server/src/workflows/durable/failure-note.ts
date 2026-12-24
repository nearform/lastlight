/**
 * The engine's failure note for a run that would otherwise fail silently
 * (#646).
 *
 * A failed run with a checklist shows it there (the failed step, the
 * completion ping); one started from a chat message gets the bridge's
 * "*<workflow>* failed" line in its thread; one bound to the `last-light/review`
 * check (`pr-review`, `scratch.reviewCheck`) turns it red. A run with none of these showed nothing
 * on its issue, PR or ticket unless its workflow posted a note of its own, and
 * one that forgot (an overlay workflow, `security-feedback`) failed silently.
 *
 * So when such a run fails, the engine posts a short note through the run's
 * usual poster, unless the workflow posted its own. How the engine knows: the
 * convention every built-in follows, `ctx.notify("failure-note", …)`, which
 * records the step {@link FAILURE_NOTE_STEP}. A workflow that posts its own
 * failure message under another name gets this note as well.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import type { WorkflowRun } from "../../state/workflow-run-store.js";
import { runDashboardUrl } from "../../notify/model.js";

/** The recorded step of `ctx.notify("failure-note", …)`: a workflow's own failure note. */
export const FAILURE_NOTE_STEP = "notify:failure-note";

/** The note: plain, naming the workflow, pointing at the run's page when there is one. */
export function fallbackFailureNote(workflowName: string, runUrl?: string): string {
  return runUrl
    ? `\`${workflowName}\` couldn't finish. The details are on the run's page: ${runUrl}.`
    : `\`${workflowName}\` couldn't finish. The details are on the Last Light dashboard.`;
}

export interface FailureNoteDeps {
  /** The run shows its outcome on a checklist (which already says it failed). */
  hasChecklist: boolean;
  /** The run's recorded steps (its engine run's step attempts). */
  steps: () => Promise<ReadonlyArray<{ stepName: string; status: string }>>;
  /** Posts on the run's surface; resolves even when there's nowhere to post. */
  post: (message: string) => Promise<unknown>;
  publicUrl?: string;
  log: LoggerPort;
}

export type FailureNoteOutcome = "posted" | "checklist" | "check" | "chat-line" | "own-note";

/** Post the note for a failed `run` when nothing else says it failed. */
export async function postFallbackFailureNote(run: WorkflowRun, deps: FailureNoteDeps): Promise<FailureNoteOutcome> {
  if (deps.hasChecklist) return "checklist";
  // The review check reports it (completed from the run's terminal transition, red on a failure).
  if ((run.scratch as { reviewCheck?: unknown } | undefined)?.reviewCheck) return "check";
  if ((run.context as { replyOnFinish?: unknown } | undefined)?.replyOnFinish === true) return "chat-line";
  if (run.durableRunId) {
    const steps = await deps.steps();
    // Its own note, posted (an attempt that failed to post doesn't count).
    if (steps.some((s) => s.stepName === FAILURE_NOTE_STEP && (s.status === "completed" || s.status === "succeeded"))) {
      return "own-note";
    }
  }
  await deps.post(fallbackFailureNote(run.workflowName, runDashboardUrl(deps.publicUrl, run.id, run.workflowName)));
  deps.log.info("posted the engine's failure note for a run with no checklist", { runId: run.id, workflow: run.workflowName });
  return "posted";
}
