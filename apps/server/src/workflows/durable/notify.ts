/**
 * Where a durable run's messages go (#435): the same plain poster a resumed
 * YAML run uses, resolved from the run ROW (`transportFor` on its resume
 * rules) — the issue/PR comment thread, or the Slack thread its dispatch
 * stored as `context.channelId` / `context.threadId`. A durable run has no
 * live dispatch to borrow a poster from: every message it posts (a gate's
 * "review & decide", a retired-version notice) is sent from a later process
 * than the one that started it.
 *
 * Two posters, one resolver (#501 §10, so a Jira subject arrives here with no
 * durable code once `transportFor` knows it):
 * - **`resume`** (the default): the bridge's own notices (a gate's message, a
 *   retired-version notice, the Slack completion line), on the rules a resumed
 *   YAML run's messages follow.
 * - **`dispatch`**: a workflow's own messages (`ctx.notify`: a reply, an
 *   answer, a start or failure note). A YAML run posts these through its
 *   dispatch-time poster, so a Slack answer registers its feedback anchor
 *   (#255); a durable run's must too, whichever execution posts them.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import { runSubject, type RunSubject } from "../../notify/run-subject.js";
import { transportFor, type DeliveryPath, type TransportDeps } from "../../notify/transport-for.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";

export type RunPoster = (run: WorkflowRun, message: string) => Promise<void>;

/** A durable run's subject, read from its row (the fields dispatch wrote). */
export function durableRunSubject(run: WorkflowRun): RunSubject {
  const stored = (run.context ?? {}) as Record<string, unknown>;
  return runSubject({
    owner: run.owner,
    repo: run.repo,
    issueNumber: run.issueNumber,
    triggerId: run.triggerId,
    channelId: stored.channelId,
    threadId: stored.threadId,
  });
}

export function durableRunPoster(deps: TransportDeps, log?: LoggerPort, path: DeliveryPath = "resume"): RunPoster {
  return async (run, message) => {
    const { plain } = transportFor(
      durableRunSubject(run),
      deps,
      { workflowName: run.workflowName, runId: () => run.id, ...(log ? { log } : {}) },
      path,
    );
    if (!plain) {
      log?.info("durable run has no surface to post to; message dropped", { runId: run.id });
      return;
    }
    await plain.post(message);
  };
}
