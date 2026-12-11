/**
 * Where a fresh dispatch's output goes: the run's plain-message poster, its
 * in-place status checklist, and the Slack typing indicator — all from the
 * run's subject (`run-subject.ts`) and today's delivery rules
 * (`transport-for.ts`). Resume and admission use the same resolver on its
 * resume rules (`resumeTransports` in `workflows/resume.ts`).
 */
import { logger } from "../logging/logger.js";
import { getWorkflow } from "../workflows/loader.js";
import type { RunnerCallbacks } from "../workflows/runner.js";
import { ProgressNotifier, type NotifierState, type ProgressReporter } from "./index.js";
import { runSubject, type SubjectFields } from "./run-subject.js";
import { transportFor, type TransportDeps } from "./transport-for.js";

const log = logger("dispatch");

/** What the dispatch context says about where the run lives, and which workflow it is. */
export type RunDeliveryTarget = SubjectFields & { workflowName: string };

export interface RunDelivery {
  postComment: RunnerCallbacks["postComment"];
  reporter: ProgressReporter | undefined;
  /** Call at the start of the run's `onRunStart`: records the run id and sets up the checklist. */
  onRunStart(runId: string): Promise<void>;
  /** Call from `onPhaseStart`: refreshes the Slack typing indicator. */
  onPhaseStart(): void;
}

export function buildRunDelivery(deps: TransportDeps, target: RunDeliveryTarget): RunDelivery {
  const { db, slackConnector } = deps;
  const { workflowName } = target;

  // Set by `onRunStart` below, read by the Slack poster's feedback anchor.
  let harvestRunId: string | undefined;

  const subject = runSubject(target);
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
          const list = transports.checklist(runId, saved);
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
