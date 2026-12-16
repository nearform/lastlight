/**
 * Which transport delivers a run's output, given its subject (#501 plan §10).
 * The rules below are TODAY's, quirks included — `tests/workflows/
 * delivery-characterisation.test.ts` pins them — so changing where something
 * goes is a change to this one file:
 *
 * - **Plain messages** go to the Slack thread if it came with a `slack:`
 *   trigger and Slack is configured, else to the Jira ticket a `jira:` trigger
 *   names if Jira is configured, else to the GitHub issue/PR if its number is
 *   truthy, else nowhere. (A fresh PR-only dispatch carries no issue number,
 *   so it has no poster; a resumed one does, since the run row falls back to
 *   the PR number.)
 * - **The checklist** goes to every surface the subject names (both, if it
 *   names both), whether or not the thread came with a `slack:` trigger.
 *
 * A run resumed after a restart, an approval or the queue (`path: "resume"`)
 * differs in three ways, also today's:
 * - its Slack messages register no feedback anchor;
 * - it has no Slack checklist, and a GitHub checklist only with a truthy number
 *   and only when plain messages aren't going to Slack (so a Slack-delivered run
 *   on an issue has none);
 * - an empty stored channel or thread counts as none.
 */
import type { SlackConnector, SessionManager } from "../connectors/index.js";
import { recordThreadMessageForThread } from "../connectors/index.js";
import { registerSlackAnchor } from "../engine/feedback/slack.js";
import type { GitHubClient } from "../engine/github/github.js";
import type { JiraClient } from "../engine/jira/client.js";
import type { LoggerPort } from "lastlight-workflow-engine";
import { logger } from "../logging/logger.js";
import type { StateDb } from "../state/db.js";
import type { RunSubject } from "./run-subject.js";
import { GitHubTransport, SlackTransport, type NotifierState, type NotifierTransport } from "./index.js";
import { JiraTransport } from "./transports/jira.js";
import type { StoredNotice } from "./stored-notice.js";

const moduleLog = logger("dispatch");

export interface TransportDeps {
  github: GitHubClient | null;
  slackConnector: SlackConnector | null;
  db: StateDb;
  /** Where a Slack thread's conversation is recorded; absent ⇒ not recorded. */
  sessionManager?: SessionManager;
  /** The Jira runtime client; absent or null ⇒ Jira isn't configured. */
  jiraClient?: JiraClient | null;
  feedbackEnabled: boolean;
}

/** Which path is delivering: a fresh dispatch, or a run picked back up. */
export type DeliveryPath = "dispatch" | "resume";

/** The run the output belongs to. `runId` is a getter: the id exists only once the run starts. */
export interface RunRef {
  workflowName: string;
  runId: () => string | undefined;
  /** The caller's logger, so failures log under its component. */
  log?: LoggerPort;
}

export interface PlainPoster {
  /**
   * Post one message. Returns where it landed on GitHub or Jira, so a transient
   * message (the queued notice) can be edited or removed later; nothing for Slack.
   */
  post(markdown: string): Promise<StoredNotice | void>;
  /** Whether it posts to a Slack thread (which also gets a typing indicator). */
  slack: boolean;
}

export interface SubjectTransports {
  /** Where plain messages go; undefined ⇒ nowhere. */
  plain?: PlainPoster;
  /** Whether any surface the subject names can show the checklist. */
  checklistAvailable: boolean;
  /**
   * The checklist's transports, built at run start with the handles a resumed
   * run saved; each new handle is persisted to the run's `scratch.notifier`
   * (fire-and-forget), or handed to `persist` when the caller owns that write
   * (the durable checklist, which serializes it with its own scratch writes).
   */
  checklist(runId: string, saved: NotifierState, persist?: (patch: Partial<NotifierState>) => void): NotifierTransport[];
}

export function transportFor(
  subject: RunSubject,
  deps: TransportDeps,
  run: RunRef,
  path: DeliveryPath = "dispatch",
): SubjectTransports {
  const { github, slackConnector, db, sessionManager } = deps;
  const log = run.log ?? moduleLog;
  const resume = path === "resume";
  // The resume rules (see the header), named so they read as rules.
  const anchorsEnabled = deps.feedbackEnabled && !resume;
  const resumeIgnoresEmptyThread = resume && !(subject.slackThread?.channel && subject.slackThread?.thread);
  const thread = resumeIgnoresEmptyThread ? undefined : subject.slackThread;
  const issue = subject.github;

  let plain: PlainPoster | undefined;
  if (thread?.viaSlackTrigger && slackConnector) {
    const transport = new SlackTransport({ slack: slackConnector, channel: thread.channel, thread: thread.thread });
    plain = {
      slack: true,
      post: async (msg: string) => {
        try {
          const ts = await transport.note(msg);
          // This message IS the run's answer, so it is the one most worth a
          // 👍/👎 (issue #255). Registering it here — with the run id — is
          // what lets a reaction minutes later resolve to this exact run
          // rather than merely to the thread.
          if (typeof ts === "string" && anchorsEnabled) {
            await registerSlackAnchor(db, {
              channelId: thread.channel,
              threadId: thread.thread,
              messageId: ts,
              workflowRunId: run.runId(),
              workflowName: run.workflowName,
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
          if (sessionManager) {
            await recordThreadMessageForThread(sessionManager, "slack", thread.channel, thread.thread, "assistant", msg);
          }
        } catch (err: unknown) {
          log.warn("Failed to post to Slack thread", { runId: run.runId(), err });
        }
      },
    };
  } else if (subject.jira && deps.jiraClient) {
    const { key, threadRootId } = subject.jira;
    const transport = new JiraTransport({ client: deps.jiraClient, key, threadRootId });
    plain = {
      slack: false,
      post: async (msg: string) => {
        try {
          return { surface: "jira", key, commentId: await transport.note(msg) };
        } catch (err: unknown) {
          // Best effort (plan decision 8): a failed Jira post never fails the run.
          log.warn("Failed to post a Jira comment", { runId: run.runId(), key, err });
        }
      },
    };
  } else if (github && issue && issue.number) {
    const transport = new GitHubTransport({ github, owner: issue.owner, repo: issue.repo, issueNumber: issue.number });
    plain = {
      slack: false,
      post: async (msg: string) => {
        try {
          // Return where it landed: a transient comment (the enqueue ack)
          // needs a handle to retract itself with later (#244).
          return { surface: "github", commentId: await transport.note(msg) };
        } catch (err: unknown) {
          log.warn("Failed to post comment", { runId: run.runId(), err });
        }
      },
    };
  }

  const githubChecklist = resume ? !!(github && issue?.number && !plain?.slack) : !!(github && issue);
  // A resumed run re-attaches no Slack checklist.
  const slackChecklist = !resume && !!(slackConnector && thread);
  // A Jira ticket's checklist: one comment in the run's thread, its id saved
  // on the run, so it re-attaches on either path (#501 §7).
  const jiraChecklist = !!(subject.jira && deps.jiraClient);

  return {
    plain,
    checklistAvailable: githubChecklist || slackChecklist || jiraChecklist,
    checklist: (runId, saved, persist) => {
      // The transports' `save` hooks stay SYNCHRONOUS on purpose — they fire
      // from inside `publish()`, mid-post — so this runs fire-and-forget.
      // Losing a handle is cosmetic: a fresh status comment after a restart,
      // never a lost run.
      const save = persist ?? notifierHandleSaver(db, runId, log).save;
      const transports: NotifierTransport[] = [];
      if (githubChecklist && github && issue) {
        transports.push(
          new GitHubTransport({
            github,
            owner: issue.owner,
            repo: issue.repo,
            issueNumber: issue.number,
            commentId: saved.githubCommentId,
            save: (id) => save({ githubCommentId: id }),
          }),
        );
      }
      if (slackChecklist && slackConnector && thread) {
        transports.push(
          new SlackTransport({
            slack: slackConnector,
            channel: thread.channel,
            thread: thread.thread,
            ts: saved.slackTs,
            save: (ts) => save({ slackTs: ts, slackChannel: thread.channel, slackThread: thread.thread }),
            // Every message the notifier posts is reactable: the status
            // checklist, the terminal summary, an approval prompt
            // (issue #255).
            onPost: anchorsEnabled
              ? (ts) => {
                  // Synchronous hook (nothing awaits it), so the anchor
                  // write is fired and its failure logged here.
                  void registerSlackAnchor(db, {
                    channelId: thread.channel,
                    threadId: thread.thread,
                    messageId: ts,
                    workflowRunId: runId,
                    workflowName: run.workflowName,
                  }).catch((err: unknown) => {
                    log.warn("Failed to register a Slack feedback anchor", { runId, err });
                  });
                }
              : undefined,
          }),
        );
      }
      if (jiraChecklist && subject.jira && deps.jiraClient) {
        const { key, threadRootId } = subject.jira;
        transports.push(
          new JiraTransport({
            client: deps.jiraClient,
            key,
            threadRootId: threadRootId ?? saved.jiraThreadRootId,
            commentId: saved.jiraKey === key ? saved.jiraCommentId : undefined,
            save: (patch) => save(patch),
            // A label-started run's checklist roots the thread it talks in (#501, 2b).
            adoptThreadRoot: true,
          }),
        );
      }
      return transports;
    },
  };
}

/**
 * Persists a run's checklist handles (`scratch.notifier`): the GitHub comment
 * id, the Slack ts, and any surface added later. Each save is a
 * read-modify-write of the WHOLE record, and the transports publish (and so
 * save) concurrently, so the saves run one after another: unserialized, the
 * later write dropped the other transport's handle, and the next process
 * posted a second checklist instead of editing the first. `save` never
 * rejects (a failure is logged); its promise resolves once that save, and
 * every one queued before it, is written.
 */
export function notifierHandleSaver(
  db: StateDb,
  runId: string,
  log: LoggerPort,
): { save: (patch: Partial<NotifierState>) => Promise<void> } {
  let chain: Promise<void> = Promise.resolve();
  return {
    save: (patch) => {
      chain = chain
        .then(async () => {
          const cur = ((await db.runs.getRun(runId))?.scratch?.notifier ?? {}) as NotifierState;
          await db.runs.mergeScratch(runId, { notifier: { ...cur, ...patch } });
        })
        .catch((err: unknown) => log.warn("Failed to persist notifier handle", { runId, err }));
      return chain;
    },
  };
}
