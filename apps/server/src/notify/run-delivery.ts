/**
 * Where a fresh dispatch's output goes: the Slack thread poster or the GitHub
 * issue/PR comment poster, and the in-place status checklist. Moved verbatim
 * out of `dispatchWorkflow` (`src/index.ts`) so it can be tested; resume
 * (`workflows/resume.ts`) and admission (`workflows/admission.ts`) still build
 * their own.
 */
import type { SlackConnector, SessionManager } from "../connectors/index.js";
import { recordThreadMessageForThread } from "../connectors/index.js";
import { registerSlackAnchor } from "../engine/feedback/slack.js";
import type { GitHubClient } from "../engine/github/github.js";
import { logger } from "../logging/logger.js";
import type { StateDb } from "../state/db.js";
import { getWorkflow } from "../workflows/loader.js";
import type { RunnerCallbacks } from "../workflows/runner.js";
import {
  ProgressNotifier,
  GitHubTransport,
  SlackTransport,
  type NotifierTransport,
  type NotifierState,
  type ProgressReporter,
} from "./index.js";

const log = logger("dispatch");

export interface RunDeliveryDeps {
  github: GitHubClient | null;
  slackConnector: SlackConnector | null;
  db: StateDb;
  sessionManager: SessionManager;
  feedbackEnabled: boolean;
}

/** What the dispatch context says about where the run lives. */
export interface RunDeliveryTarget {
  workflowName: string;
  owner: string;
  repo: string;
  issueNumber: unknown;
  /** Set only for a `slack:` trigger id. */
  slackTriggerId: string | undefined;
  channelId: unknown;
  threadId: unknown;
}

export interface RunDelivery {
  postComment: RunnerCallbacks["postComment"];
  reporter: ProgressReporter | undefined;
  /** Call at the start of the run's `onRunStart`: records the run id and sets up the checklist. */
  onRunStart(runId: string): Promise<void>;
  /** Call from `onPhaseStart`: refreshes the Slack typing indicator. */
  onPhaseStart(): void;
}

export function buildRunDelivery(deps: RunDeliveryDeps, target: RunDeliveryTarget): RunDelivery {
  const { github, slackConnector, db, sessionManager, feedbackEnabled } = deps;
  const { workflowName, owner, repo, issueNumber, slackTriggerId, channelId, threadId } = target;

  // Set by `onRunStart` below, read by the Slack poster's feedback anchor.
  let harvestRunId: string | undefined;

  const slackPost = slackTriggerId && slackConnector && typeof channelId === "string" && typeof threadId === "string"
    ? async (msg: string) => {
        try {
          const ts = await slackConnector!.sendMessage(channelId, threadId, msg);
          // This message IS the run's answer, so it is the one most worth a
          // 👍/👎 (issue #255). Registering it here — with the run id — is
          // what lets a reaction minutes later resolve to this exact run
          // rather than merely to the thread.
          if (typeof ts === "string" && feedbackEnabled) {
            await registerSlackAnchor(db, {
              channelId,
              threadId,
              messageId: ts,
              workflowRunId: harvestRunId,
              workflowName,
            });
          }
          // This is the workflow's ANSWER — the substantive thing the thread
          // will be asked follow-up questions about — so it belongs in the
          // thread's conversation alongside the turns `ChatRunner` records.
          // Addressed by thread because the runner never sees a messaging
          // session id; a thread with no live session records nothing.
          //
          // INSIDE the try, after the await: this transport swallows a send
          // failure, so recording outside it would write a message the user
          // never saw and have the next chat turn rehydrate it as fact —
          // the exact context drift the transcript exists to prevent.
          await recordThreadMessageForThread(
            sessionManager,
            "slack",
            channelId,
            threadId,
            "assistant",
            msg,
          );
        } catch (err: unknown) {
          log.warn("Failed to post to Slack thread", { err });
        }
      }
    : undefined;

  // In-place "task list" progress checklist — opt-in per workflow via
  // `status_checklist: true` in the YAML. Build a transport for whichever
  // surface triggered the run (GitHub comment and/or Slack thread) and hand
  // the runner a ProgressNotifier instead of letting it post a comment per
  // phase. The notifier is created inside onRunStart because it needs the
  // workflow-run id (only known once simple.ts creates the row) to persist
  // its in-place update handles to scratch.notifier. It is ready in time
  // because **simple.ts AWAITS onRunStart** before dispatching — the
  // guarantee used to come from the driver being synchronous, which it no
  // longer is, so the ordering is now explicit rather than incidental. The
  // proxy still guards the brief window before assignment.
  // Which in-place surface(s) can the checklist edit? Knowable synchronously
  // (transport existence needs only github/issue or slack/channel/thread —
  // the run id is needed solely for persistence + resume handles).
  const ghChecklist = !!(github && typeof issueNumber === "number");
  const slackChecklist = !!(
    slackConnector && typeof channelId === "string" && typeof threadId === "string"
  );
  let statusChecklist = false;
  try {
    // Only activate the checklist when the workflow opts in AND there's a
    // surface to render it on — otherwise leave `reporter` undefined so the
    // runner keeps its legacy per-phase comment behavior instead of going
    // silent.
    statusChecklist =
      getWorkflow(workflowName).status_checklist === true && (ghChecklist || slackChecklist);
  } catch {
    /* unknown workflow — surfaced downstream by runSimpleWorkflow */
  }

  let notifier: ProgressNotifier | undefined;
  const reporterProxy: ProgressReporter | undefined = statusChecklist
    ? {
        start: (m) => notifier?.start(m) ?? Promise.resolve(),
        step: (k, s, d) => notifier?.step(k, s, d) ?? Promise.resolve(),
        insertStep: (st, b) => notifier?.insertStep(st, b) ?? Promise.resolve(),
        note: (m) => notifier?.note(m) ?? Promise.resolve(),
        noteApproval: (m, meta) => notifier?.noteApproval(m, meta) ?? Promise.resolve(),
        footer: (m) => notifier?.footer(m) ?? Promise.resolve(),
        noteTerminal: (m) => notifier?.noteTerminal(m) ?? Promise.resolve(),
      }
    : undefined;

  const notifierOnRunStart = statusChecklist
    ? async (runId: string): Promise<void> => {
        try {
          const saved = (((await db.runs.getRun(runId))?.scratch?.notifier) ?? {}) as NotifierState;
          // Read-modify-write of the notifier handles. The transports' `save`
          // hooks stay SYNCHRONOUS on purpose — they fire from inside
          // `publish()`, mid-post — so this is invoked fire-and-forget there.
          // Losing a handle is cosmetic: a fresh status comment after a
          // restart, never a lost run.
          const persist = async (patch: Partial<NotifierState>) => {
            const cur = (((await db.runs.getRun(runId))?.scratch?.notifier) ?? {}) as NotifierState;
            await db.runs.mergeScratch(runId, { notifier: { ...cur, ...patch } });
          };
          const persistHandle = (patch: Partial<NotifierState>) => {
            void persist(patch).catch((err: unknown) => {
              log.warn("Failed to persist notifier handle", { runId, err });
            });
          };
          const transports: NotifierTransport[] = [];
          if (ghChecklist && github && typeof issueNumber === "number") {
            transports.push(
              new GitHubTransport({
                github,
                owner,
                repo,
                issueNumber,
                commentId: saved.githubCommentId,
                save: (id) => persistHandle({ githubCommentId: id }),
              }),
            );
          }
          if (slackChecklist && slackConnector && typeof channelId === "string" && typeof threadId === "string") {
            transports.push(
              new SlackTransport({
                slack: slackConnector,
                channel: channelId,
                thread: threadId,
                ts: saved.slackTs,
                save: (ts) =>
                  persistHandle({ slackTs: ts, slackChannel: channelId, slackThread: threadId }),
                // Every message the notifier posts is reactable: the status
                // checklist, the terminal summary, an approval prompt
                // (issue #255).
                onPost: feedbackEnabled
                  ? (ts) => {
                      // Synchronous hook (nothing awaits it), so the anchor
                      // write is fired and its failure logged here.
                      void registerSlackAnchor(db, {
                        channelId,
                        threadId,
                        messageId: ts,
                        workflowRunId: runId,
                        workflowName,
                      }).catch((err: unknown) => {
                        log.warn("Failed to register a Slack feedback anchor", { runId, err });
                      });
                    }
                  : undefined,
              }),
            );
          }
          if (transports.length > 0) notifier = new ProgressNotifier(transports);
        } catch (err: unknown) {
          log.warn("Notifier setup failed", { err });
        }
      }
    : undefined;

  const postComment: RunnerCallbacks["postComment"] = slackPost
      ?? (github && issueNumber
        ? async (msg: string) => {
            try {
              // Return the new comment id: a transient comment (the enqueue
              // ack) needs a handle to retract itself with later (#244).
              return await github.postComment(owner, repo, issueNumber as number, msg);
            } catch (err: unknown) {
              log.warn("Failed to post comment", { err });
            }
          }
        : undefined);

  return {
    postComment,
    reporter: reporterProxy,
    onRunStart: async (runId: string) => {
      harvestRunId = runId;
      if (notifierOnRunStart) await notifierOnRunStart(runId);
    },
    onPhaseStart: () => {
      // Refresh the Slack thinking indicator so long-running phases
      // don't leave the thread looking dead. threadId doubles as both
      // the message anchor and the thread root for DM threads.
      if (slackPost && slackConnector && typeof channelId === "string" && typeof threadId === "string") {
        slackConnector.showTyping(channelId as string, threadId as string, threadId as string).catch(() => {});
      }
    },
  };
}
