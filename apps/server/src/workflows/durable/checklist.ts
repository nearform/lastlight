/**
 * A durable run's messages and its in-place status checklist (#435 Phase 2):
 * the durable form of the YAML `status_checklist: true` reporter.
 *
 * A YAML run builds one `ProgressNotifier` per process and drives it from the
 * phase lifecycle. A durable run's executions can each run in a different
 * process, days apart, so nothing here lives only in memory:
 *
 * - **The model** (title, steps, footer) is persisted on the row as
 *   `scratch.checklist`, and every update reads it back, mutates it and writes
 *   it again. The surface handles (GitHub comment id, Slack ts) sit beside it
 *   in `scratch.notifier`, the same key and shape a YAML run uses, so every
 *   execution edits the SAME comment / message in place.
 * - **The notifier** (with the transports' in-memory handles) is cached per
 *   run in this process; a new process rebuilds it from the row. Model
 *   updates go through one per-run chain; the handle saves the transports
 *   fire mid-publish (`transportFor`'s `persist` hook) go through
 *   `notifierHandleSaver`, one after another, and each update awaits them
 *   before writing the model.
 *
 * Where it posts is resolved from the row through `runSubject` →
 * `transportFor` on the DISPATCH rules (as every `ctx.notify` message is, see
 * `notify.ts`): a Slack thread keeps its checklist message across executions,
 * and a new surface (Jira, #501) needs no durable code.
 *
 * Without a checklist (the definition declares none, or the subject has no
 * surface that can show one) every message is a plain post and an empty one
 * is dropped: one comment per message.
 *
 * The lifecycle, from the bridge (`boot.ts` wires it):
 * - `start`: the run's first admission seeds the surface (a re-dispatch after a
 *   crash re-publishes the stored model rather than resetting it);
 * - `notify`: `ctx.notify` with its {@link NotifyMeta};
 * - `finish`: a failed run marks its running or awaiting step(s) failed; then the
 *   completion ping (`✅ … complete` / `❌ … failed`) goes to the surfaces that
 *   want one (Slack; GitHub's finished checklist is its own signal), exactly
 *   the line the YAML scheduler sends through `reporter.noteTerminal`. The
 *   bridge's `*<workflow>* completed.` line for a chat-started run follows it,
 *   as the dispatcher's does after a YAML run, so a Slack thread gets the same
 *   two lines in the same order.
 */

import type { LoggerPort, StepStatus } from "lastlight-workflow-engine";
import type { Json, NotifyMeta, WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { ProgressNotifier, type NoteDelivery, type NotifierState, type ProgressModel } from "../../notify/index.js";
import { progressModelFor, runDashboardUrl, setStep, upsertBefore } from "../../notify/model.js";
import { collapseDetail } from "../../notify/render.js";
import { notifierHandleSaver, transportFor, type TransportDeps } from "../../notify/transport-for.js";
import type { StateDb } from "../../state/db.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";
import { logger } from "../../logging/logger.js";
import { durableRunPoster, durableRunSubject } from "./notify.js";
import { runTarget } from "../run-target.js";

export interface DurableChecklistDeps {
  db: StateDb;
  transport: TransportDeps;
  /** The dashboard's base URL, for the "Live run" meta line. */
  publicUrl?: string;
  log?: LoggerPort;
}

export interface DurableChecklist {
  /** Seed (or re-publish) the run's checklist. No-op without one. */
  start(run: WorkflowRun, def: WorkflowDefinition): Promise<void>;
  /** One `ctx.notify`: a checklist update, or a plain post. */
  notify(run: WorkflowRun, def: WorkflowDefinition, message: string, meta?: NotifyMeta): Promise<void>;
  /**
   * An approve gate's "review & decide" message beside the checklist, as the
   * YAML reporter's `noteApproval`: Approve/Reject buttons on a surface that
   * has them (Slack, carrying the run id), a plain note elsewhere. Without a
   * checklist surface, a plain post.
   */
  noteApproval(run: WorkflowRun, def: WorkflowDefinition, message: string): Promise<void>;
  /**
   * A message that must reach someone (a gate's, #635): a note beside the
   * checklist (`approval`: as {@link noteApproval}), or a plain post without
   * one, saying what happened instead of only logging a failure. No surface to
   * post to at all is `attempted: 0`.
   */
  deliver(run: WorkflowRun, def: WorkflowDefinition, message: string, approval: boolean): Promise<NoteDelivery>;
  /** The run ended (`succeeded` / `failed`): fail what was running or awaiting a gate, then the completion ping. */
  finish(run: WorkflowRun, def: WorkflowDefinition, outcome: { status: "succeeded" | "failed"; prNumber?: number }): Promise<void>;
  /**
   * Whether the run shows its progress on a checklist (it has a surface that
   * can show one). A read: it never caches a surface, so asking after
   * `finish` released one leaves nothing behind.
   */
  hasSurface(run: WorkflowRun, def: WorkflowDefinition): boolean;
  /** Drop a run's cached surface (a cancelled run). */
  forget(runId: string): void;
}

interface Surface {
  notifier: ProgressNotifier;
  /** Handle saves the transports fired during the current publish. */
  saves: Promise<unknown>[];
  chain: Promise<void>;
}

const SCRATCH_KEY = "checklist";

/** The run's frozen input vars, as dispatch stored them on the row. */
function storedVars(run: WorkflowRun): Record<string, Json> {
  return ((run.context as { durable?: { vars?: Record<string, Json> } } | undefined)?.durable?.vars ?? {}) as Record<
    string,
    Json
  >;
}

const str = (v: Json | undefined) => (typeof v === "string" && v ? v : undefined);

/** A Jira-started run's ticket key, for the checklist's title. */
function ticketKeyOf(run: WorkflowRun): string | undefined {
  const target = runTarget({ triggerId: run.triggerId });
  return target?.kind === "jira" ? target.key : undefined;
}

export function durableChecklist(deps: DurableChecklistDeps): DurableChecklist {
  const { db } = deps;
  const log = deps.log ?? logger("durable");
  // A workflow's own messages go out on the dispatch rules (see notify.ts).
  const postPlain = durableRunPoster(deps.transport, log, "dispatch");
  const live = new Map<string, Surface>();

  /** The run's checklist surface, or undefined when it has none. */
  const surfaceOf = (run: WorkflowRun, def: WorkflowDefinition): Surface | undefined => {
    if (!def.checklist?.steps.length) return undefined;
    const cached = live.get(run.id);
    if (cached) return cached;
    const transports = transportFor(
      durableRunSubject(run),
      deps.transport,
      { workflowName: run.workflowName, runId: () => run.id, log },
      "dispatch",
    );
    if (!transports.checklistAvailable) return undefined;
    const saved = ((run.scratch as { notifier?: NotifierState } | undefined)?.notifier ?? {}) as NotifierState;
    const surface: Surface = { notifier: undefined as never, saves: [], chain: Promise.resolve() };
    // One after another (`notifierHandleSaver`): concurrent saves used to drop a handle.
    const handles = notifierHandleSaver(db, run.id, log);
    const list = transports.checklist(run.id, saved, (patch) => void surface.saves.push(handles.save(patch)));
    if (list.length === 0) return undefined;
    surface.notifier = new ProgressNotifier(list);
    live.set(run.id, surface);
    return surface;
  };

  const initialModel = (run: WorkflowRun, def: WorkflowDefinition): ProgressModel => {
    const vars = storedVars(run);
    return progressModelFor(
      def.checklist!.steps.map((s) => ({ key: s.key, label: s.label, status: "pending" as StepStatus })),
      {
        workflowName: def.name,
        number: run.issueNumber ?? undefined,
        // A Jira ticket names the checklist where an issue number would (#501).
        ref: ticketKeyOf(run),
        issueTitle: str(vars.issueTitle),
        owner: run.owner ?? undefined,
        repo: run.repo ?? undefined,
        // Every issue dispatch names a branch, but only a workflow that can
        // push ever creates it; a read-only run's (explore, triage, answer)
        // would link to a branch that does not exist (#168). A PR-targeted
        // run's branch is the PR's own, which does.
        branch: def.policy.gitAccess === "repo-write" || vars.prNumber != null ? str(vars.branch) : undefined,
        runUrl: runDashboardUrl(deps.publicUrl, run.id, def.name),
      },
    );
  };

  /**
   * One serialized update: read the stored model (seeding it when absent),
   * apply `mutate`, publish, then persist the handles and the model in that
   * order. `mutate` returning null publishes nothing.
   */
  const update = (
    surface: Surface,
    run: WorkflowRun,
    def: WorkflowDefinition,
    mutate: (model: ProgressModel) => ProgressModel | null | Promise<ProgressModel | null>,
  ): Promise<void> => {
    const op = async () => {
      const row = await db.runs.getRun(run.id);
      const stored = (row?.scratch as Record<string, unknown> | undefined)?.[SCRATCH_KEY] as ProgressModel | undefined;
      const next = await mutate(stored ?? initialModel(run, def));
      if (!next) return;
      await surface.notifier.start(next);
      await Promise.all(surface.saves.splice(0));
      await db.runs.mergeScratch(run.id, { [SCRATCH_KEY]: next });
    };
    const p = surface.chain.then(op, op);
    // The chain never rejects (the next update still runs); the caller sees
    // the failure, so the notify step's retry re-publishes (an in-place edit).
    surface.chain = p.catch((err: unknown) => log.warn("checklist update failed", { runId: run.id, err }));
    return p;
  };

  return {
    async start(run, def) {
      const surface = surfaceOf(run, def);
      if (surface) await update(surface, run, def, (model) => model);
    },

    async notify(run, def, message, meta) {
      const surface = surfaceOf(run, def);
      if (!surface) {
        if (message.trim()) await postPlain(run, message);
        return;
      }
      if (meta?.footer) {
        const footer = message.trim();
        // An empty render is a no-op, as the YAML `final_message` is.
        if (footer) await update(surface, run, def, (model) => ({ ...model, footer }));
        return;
      }
      if (meta?.step) {
        const key = meta.step;
        // A bare ledger note (no status, no text) changes nothing on the surface.
        if (!meta.status && !meta.insert && !message.trim()) return;
        if (meta.insert) {
          // The YAML reporter's `insertStep`: a new row above `before`, by
          // default the checklist's last declared step (the runner's
          // `lastPhaseKey`); an existing row is updated in place.
          const { label, before = def.checklist!.steps.at(-1)?.key } = meta.insert;
          const status = meta.status ?? "pending";
          await update(surface, run, def, (model) => ({
            ...model,
            steps: upsertBefore(model.steps, { key, label, status, detail: collapseDetail(message) }, before),
          }));
          return;
        }
        await update(surface, run, def, (model) => {
          const status = meta.status ?? model.steps.find((s) => s.key === key)?.status ?? "pending";
          return { ...model, steps: setStep(model.steps, key, status, collapseDetail(message)) };
        });
        return;
      }
      // A standalone message beside the checklist: a new post on every
      // surface it shows on (the YAML reporter's `note`).
      if (!message.trim()) return;
      const p = surface.chain.then(() => surface.notifier.note(message));
      surface.chain = p.catch((err: unknown) => log.warn("checklist note failed", { runId: run.id, err }));
      await surface.chain;
    },

    async noteApproval(run, def, message) {
      if (!message.trim()) return;
      const surface = surfaceOf(run, def);
      if (!surface) return postPlain(run, message);
      const p = surface.chain.then(() => surface.notifier.noteApproval(message, { workflowRunId: run.id }));
      surface.chain = p.catch((err: unknown) => log.warn("checklist approval note failed", { runId: run.id, err }));
      await surface.chain;
    },

    async deliver(run, def, message, approval) {
      if (!message.trim()) return { attempted: 0, delivered: 0, errors: [] };
      const surface = surfaceOf(run, def);
      if (!surface) {
        const { plain } = transportFor(
          durableRunSubject(run),
          deps.transport,
          { workflowName: run.workflowName, runId: () => run.id, log },
          "dispatch",
        );
        if (!plain) return { attempted: 0, delivered: 0, errors: [] };
        try {
          await plain.post(message);
          return { attempted: 1, delivered: 1, errors: [] };
        } catch (err) {
          return { attempted: 1, delivered: 0, errors: [err] };
        }
      }
      const p = surface.chain.then(() =>
        surface.notifier.deliver(message, approval ? { workflowRunId: run.id } : undefined),
      );
      surface.chain = p.then(
        () => undefined,
        (err: unknown) => log.warn("checklist note failed", { runId: run.id, err }),
      );
      return p;
    },

    hasSurface(run, def) {
      if (!def.checklist?.steps.length) return false;
      if (live.has(run.id)) return true;
      const transports = transportFor(
        durableRunSubject(run),
        deps.transport,
        { workflowName: run.workflowName, runId: () => run.id, log },
        "dispatch",
      );
      if (!transports.checklistAvailable) return false;
      const saved = ((run.scratch as { notifier?: NotifierState } | undefined)?.notifier ?? {}) as NotifierState;
      return transports.checklist(run.id, saved, () => {}).length > 0;
    },

    async finish(run, def, outcome) {
      const surface = surfaceOf(run, def);
      if (!surface) return;
      if (outcome.status === "failed") {
        // `awaiting` too: a run that ends at its gate (rejected, timed out)
        // otherwise leaves that step showing ⏸️ under a failed run.
        const open = (s: { status: StepStatus }) => s.status === "running" || s.status === "awaiting";
        await update(surface, run, def, (model) =>
          model.steps.some(open)
            ? { ...model, steps: model.steps.map((s) => (open(s) ? { ...s, status: "failed" as StepStatus } : s)) }
            : null,
        );
      }
      const prSuffix = outcome.prNumber ? ` — PR #${outcome.prNumber}` : "";
      const line =
        outcome.status === "succeeded"
          ? `✅ **${def.name} complete**${prSuffix}.`
          : `❌ **${def.name} failed** — see the checklist above for the failing step.`;
      // The final edit, for a surface that makes one (Jira: the one edit that
      // emails watchers, carrying the finished checklist and the line). From
      // the stored model: in a fresh process the notifier has none of its own.
      const final = async () => {
        const row = await db.runs.getRun(run.id);
        const stored = (row?.scratch as Record<string, unknown> | undefined)?.[SCRATCH_KEY] as ProgressModel | undefined;
        await surface.notifier.finalize(stored ?? initialModel(run, def), line);
        await Promise.all(surface.saves.splice(0));
      };
      const f = surface.chain.then(final, final);
      surface.chain = f.catch((err: unknown) => log.warn("checklist final edit failed", { runId: run.id, err }));
      await surface.chain;
      const p = surface.chain.then(() => surface.notifier.noteTerminal(line));
      surface.chain = p.catch((err: unknown) => log.warn("checklist completion ping failed", { runId: run.id, err }));
      await surface.chain;
      live.delete(run.id);
    },

    forget(runId) {
      live.delete(runId);
    },
  };
}
