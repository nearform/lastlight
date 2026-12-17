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
import { recordThreadMessage } from "../../connectors/messaging/thread-transcript.js";
import { registerSlackAnchor } from "../../engine/feedback/slack.js";
import { runSubject, type RunSubject, jiraThreadRootOf } from "../../notify/run-subject.js";
import { transportFor, type DeliveryPath, type TransportDeps } from "../../notify/transport-for.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";

export type RunPoster = (run: WorkflowRun, message: string) => Promise<void>;

/** A durable run's subject, read from its row (the fields dispatch wrote). */
export function durableRunSubject(run: WorkflowRun): RunSubject {
  const stored = (run.context ?? {}) as Record<string, unknown>;
  // A label-started Jira run's thread is the first post it made (see
  // `jiraThreadRootOf`), so its later posts reply there too.
  const threadRootId = jiraThreadRootOf(run);
  const jira =
    threadRootId && stored.jira && typeof stored.jira === "object" ? { ...(stored.jira as object), threadRootId } : stored.jira;
  return runSubject({
    owner: run.owner,
    repo: run.repo,
    issueNumber: run.issueNumber,
    triggerId: run.triggerId,
    channelId: stored.channelId,
    threadId: stored.threadId,
    jira,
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

/**
 * The chat closing line's poster (`DurableBridge.replyPost`). A YAML run
 * started from a Slack message gets that line from the dispatcher's
 * `envelope.reply`: posted in the thread, recorded on the thread's
 * conversation, and registered as a `chat` feedback anchor on the thread's
 * messaging session by the connector's `onBotMessage` hook (`server.ts`). A
 * durable run has no envelope by the time it finishes, so this does the same
 * from the row. Without a Slack thread (a chat-started run always has one) it
 * falls back to the resume-rule poster.
 *
 * Any thread on the row, not only a `slack:`-keyed one: a build asked for from
 * a thread is keyed on its issue, and the thread (its requester, #501 §10) is
 * owed the "done", as the YAML dispatcher's `envelope.reply` gives it.
 */
export function durableReplyPoster(deps: TransportDeps, log?: LoggerPort): RunPoster {
  const fallback = durableRunPoster(deps, log);
  return async (run, message) => {
    const thread = durableRunSubject(run).slackThread;
    const { slackConnector, sessionManager, db } = deps;
    if (!thread?.channel || !thread.thread || !slackConnector) {
      await fallback(run, message);
      return;
    }
    const session = sessionManager
      ? await sessionManager
          .findActiveThreadSession("slack", thread.channel, thread.thread, { includeStale: true })
          .catch((err: unknown) => (log?.warn("could not resolve the Slack thread's session", { runId: run.id, err }), null))
      : null;
    try {
      const ts = await slackConnector.sendMessage(thread.channel, thread.thread, message);
      if (typeof ts === "string" && deps.feedbackEnabled) {
        await registerSlackAnchor(db, {
          channelId: thread.channel,
          messageId: ts,
          workflowName: "chat",
          ...(session ? { messagingSessionId: session.id } : {}),
        });
      }
      if (session && sessionManager) await recordThreadMessage(sessionManager, session.id, "assistant", message);
    } catch (err: unknown) {
      log?.warn("Failed to post to Slack thread", { runId: run.id, err });
    }
  };
}
