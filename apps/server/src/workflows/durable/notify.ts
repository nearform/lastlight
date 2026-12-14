/**
 * Where a durable run's messages go (#435): the same plain poster a resumed
 * YAML run uses, resolved from the run ROW (`transportFor` on its resume
 * rules) — the issue/PR comment thread, or the Slack thread its dispatch
 * stored as `context.channelId` / `context.threadId`. A durable run has no
 * live dispatch to borrow a poster from: every message it posts (a gate's
 * "review & decide", a retired-version notice) is sent from a later process
 * than the one that started it.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import { runSubject } from "../../notify/run-subject.js";
import { transportFor, type TransportDeps } from "../../notify/transport-for.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";

export type RunPoster = (run: WorkflowRun, message: string) => Promise<void>;

export function durableRunPoster(deps: TransportDeps, log?: LoggerPort): RunPoster {
  return async (run, message) => {
    const stored = (run.context ?? {}) as Record<string, unknown>;
    const { plain } = transportFor(
      runSubject({
        owner: run.owner,
        repo: run.repo,
        issueNumber: run.issueNumber,
        triggerId: run.triggerId,
        channelId: stored.channelId,
        threadId: stored.threadId,
        jira: stored.jira,
      }),
      deps,
      { workflowName: run.workflowName, runId: () => run.id, ...(log ? { log } : {}) },
      "resume",
    );
    if (!plain) {
      log?.info("durable run has no surface to post to; message dropped", { runId: run.id });
      return;
    }
    await plain.post(message);
  };
}
