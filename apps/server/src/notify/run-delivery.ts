/**
 * Where a fresh dispatch's output goes: the run's plain-message poster, its
 * in-place status checklist, and the Slack typing indicator — all from the
 * run's subject (`run-subject.ts`) and today's delivery rules
 * (`transport-for.ts`). Resume (`workflows/resume.ts`) and admission
 * (`workflows/admission.ts`) still build their own.
 */
import type { SlackConnector, SessionManager } from "../connectors/index.js";
import type { GitHubClient } from "../engine/github/github.js";
import { logger } from "../logging/logger.js";
import type { StateDb } from "../state/db.js";
import { getWorkflow } from "../workflows/loader.js";
import type { RunnerCallbacks } from "../workflows/runner.js";
import { ProgressNotifier, type NotifierState, type ProgressReporter } from "./index.js";
import { runSubject } from "./run-subject.js";
import { transportFor } from "./transport-for.js";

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
  const { db, slackConnector } = deps;
  const { workflowName } = target;

  // Set by `onRunStart` below, read by the Slack poster's feedback anchor.
  let harvestRunId: string | undefined;

  const subject = runSubject({
    owner: target.owner,
    repo: target.repo,
    issueNumber: target.issueNumber,
    triggerId: target.slackTriggerId,
    channelId: target.channelId,
    threadId: target.threadId,
  });
  const transports = transportFor(subject, deps, { workflowName, runId: () => harvestRunId });

  // In-place "task list" progress checklist — opt-in per workflow via
  // `status_checklist: true` in the YAML — on whichever surfaces the subject
  // names, instead of letting the runner post a comment per phase. The
  // notifier is created inside onRunStart because it needs the workflow-run id
  // (only known once simple.ts creates the row) to persist its in-place update
  // handles to scratch.notifier. It is ready in time because **simple.ts
  // AWAITS onRunStart** before dispatching; the proxy still guards the brief
  // window before assignment.
  let statusChecklist = false;
  try {
    // Only activate the checklist when the workflow opts in AND there's a
    // surface to render it on — otherwise leave `reporter` undefined so the
    // runner keeps its legacy per-phase comment behavior instead of going
    // silent.
    statusChecklist = getWorkflow(workflowName).status_checklist === true && transports.checklistAvailable;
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
          const save = (patch: Partial<NotifierState>) => {
            void persist(patch).catch((err: unknown) => {
              log.warn("Failed to persist notifier handle", { runId, err });
            });
          };
          const list = transports.checklist({ runId, saved, save });
          if (list.length > 0) notifier = new ProgressNotifier(list);
        } catch (err: unknown) {
          log.warn("Notifier setup failed", { err });
        }
      }
    : undefined;

  const thread = subject.slackThread;
  return {
    postComment: transports.plain ? (msg: string) => transports.plain!.post(msg) : undefined,
    reporter: reporterProxy,
    onRunStart: async (runId: string) => {
      harvestRunId = runId;
      if (notifierOnRunStart) await notifierOnRunStart(runId);
    },
    onPhaseStart: () => {
      // Refresh the Slack thinking indicator so long-running phases
      // don't leave the thread looking dead. threadId doubles as both
      // the message anchor and the thread root for DM threads.
      if (transports.plain?.slack && slackConnector && thread) {
        slackConnector.showTyping(thread.channel, thread.thread, thread.thread).catch(() => {});
      }
    },
  };
}
