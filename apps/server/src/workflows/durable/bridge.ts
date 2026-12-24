/**
 * The bridge between Last Light's run lifecycle and the durable engine (#435).
 *
 * Last Light owns ADMISSION: the `workflow_runs` row, the concurrency cap, the
 * queue, approvals and cancel. The engine owns EXECUTION: step memoization,
 * parking, replay. The rules:
 *
 * 1. **Born queued.** A durable run is created `queued` with
 *    `engine = 'durable'`; its options are validated then, so a bad option
 *    never takes a slot. Admission's CAS (queued → running) is the only thing
 *    that starts its engine run, keyed on the row id, so the cap holds and a
 *    retried dispatch cannot start a second one.
 * 2. **A park hands the slot back.** An approval gate flips the row `paused`
 *    (`pauseForApproval`); a capacity park (`ctx.admit`, a usage limit)
 *    re-queues it (`requeueForAdmit`) with a WAKE: the signal admission owes
 *    it on re-admission.
 * 3. **A decision never wakes the engine directly.** It is recorded and the
 *    paused row re-queued with priority and the wake carrying the decision
 *    (`resolveGateAndRequeue`), in one transaction. Admission's CAS later
 *    delivers the wake, so a resumed run waits for a free slot too.
 * 4. **The row follows the engine.** After every execution the engine's
 *    snapshot decides: terminal → the row finishes; parked or retrying → it
 *    stays. A cancelled row cancels the engine run (terminal observer), so
 *    every cancel path (dashboard, supersede, TTL) reaches it; any finished
 *    row has its still-pending gates closed, so a late approve is refused.
 *
 * A wake is idempotent per (run, signal), so re-sending one is safe; one that
 * finds no waiter yet stays owed and the run's check-before-park step (or the
 * reconciler in {@link DurableBridge.sweep}) covers it.
 *
 * 5. **A run may owe more than one wake.** Parallel lanes (`ctx.parallel`) can
 *    park for capacity in the same execution (two turns hitting a usage limit
 *    or a quota together). The first park flips the row `queued` with its
 *    wake; the row holds one wake and the flip is a compare-and-set on
 *    `running`, so a second park finds the row already queued and JOINS that
 *    wait: its signal goes on `scratch.owedWakes`. Re-admission delivers the
 *    row's wake and every owed one, a lane's check step takes an owed wake as
 *    granted, and the reconciler re-sends both kinds.
 *
 * `bootDurable` (`boot.ts`) constructs it on every boot and calls
 * `registerRunEngine(DURABLE_ENGINE)` (without it every op here is refused as
 * a foreign engine's).
 */

import { randomUUID } from "node:crypto";
import type { LoggerPort } from "lastlight-workflow-engine";
import {
  admitSignal,
  approvalSignal,
  resolveWorkflowOptions,
  type ApprovalDecision,
  type ApprovalRequest,
  type Json,
  type WorkflowOutcome,
  type WorkflowServices,
} from "lastlight-workflow-engine/durable";
import type { StateDb } from "../../state/db.js";
import type { BlobStore } from "../../storage/blob-store.js";
import { RunBlobs } from "../../storage/namespaces.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";
import type { TriggerActorType } from "../../state/user-store.js";
import { recordWorkflowRunEnd } from "../../telemetry/index.js";
import { logger } from "../../logging/logger.js";
import { engineVersion } from "./engine/index.js";
import type { RunPoster } from "./notify.js";
import type { NoteDelivery } from "../../notify/index.js";
import { runDashboardUrl } from "../../notify/model.js";
import { sweepRetiredVersions } from "./retired-versions.js";
import type { DurableRuntime } from "./runtime.js";

export const DURABLE_ENGINE = "durable";

/** What a durable row's `context.durable` holds until its engine run starts. */
interface StoredInput {
  vars: Record<string, Json>;
  options: Record<string, Json>;
}

export interface EnqueueRequest {
  /** The new `workflow_runs` id. */
  id: string;
  workflow: string;
  triggerId: string;
  owner?: string;
  repo?: string;
  issueNumber?: number;
  /**
   * Who started the run and how (issue #205), as the YAML row records them:
   * the original trigger's handle and its actor category (`jira` for a run a
   * Jira ticket started, `slack`, `cron`, …).
   */
  triggeredBy?: string;
  triggerActorType?: TriggerActorType;
  vars: Record<string, Json>;
  /** Option layers, lowest precedence first. Resolved and validated here. */
  optionLayers?: readonly unknown[];
  /** Extra row context (dashboard display: issue title, sender, …). */
  context?: Record<string, unknown>;
  /**
   * Runs once the row exists and before admission is kicked, so whatever it
   * binds to the row (pr-review's `last-light/review` check) is there before
   * any execution or terminal transition can read it. A failure is logged;
   * the run is queued regardless.
   */
  afterCreate?: (runId: string) => Promise<void>;
}

/** Where a run's extra owed wakes live (rule 5): `scratch.owedWakes`, a list of signal names. */
const OWED_WAKES = "owedWakes";
const owedWakes = (run: WorkflowRun | null | undefined): string[] => {
  const v = (run?.scratch as Record<string, unknown> | undefined)?.[OWED_WAKES];
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
};

/** Re-checks after an execution ends, waiting for the engine to record its outcome. */
const SETTLE_DELAYS_MS = [0, 25, 100, 400, 1_500];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETENTION_EVERY_MS = 3_600_000;
/** Let the event loop breathe between rows of a bulk sweep. */
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

/** The waits between a gate message's attempts (#635): three attempts in all. */
export const GATE_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000];

/** One try at a gate's message: what the transports did, or what the send threw. */
interface DeliveryAttempt {
  delivery?: NoteDelivery;
  thrown?: unknown;
}

async function attemptDelivery(send: () => Promise<NoteDelivery>): Promise<DeliveryAttempt> {
  try {
    return { delivery: await send() };
  } catch (thrown) {
    return { thrown };
  }
}

/** What a gate message's failure was, for the gate row: the transports' errors, capped. */
function describeFailure(errors: unknown[]): string {
  const text = errors
    .map((e) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e)))
    .filter(Boolean)
    .join("; ");
  const capped = text.length > 500 ? `${text.slice(0, 500)}…` : text;
  return capped ? `The message couldn't be posted: ${capped}` : "The message couldn't be posted.";
}

/**
 * The short note posted when a gate's own message failed (#635): plain text,
 * no formatting (the failure seen in practice was a formatting rejection), and
 * where to see what the run is asking.
 */
export function gateFallbackNote(run: Pick<WorkflowRun, "id" | "workflowName">, kind: "approve" | "reply", publicUrl?: string): string {
  const url = runDashboardUrl(publicUrl, run.id, run.workflowName);
  const where = url ? `the run's page: ${url}` : "the Last Light dashboard";
  return kind === "reply"
    ? `I need your answer to carry on with ${run.workflowName}, but couldn't post my question here. You can read it in the run's transcript on ${where}. Then reply here.`
    : `${run.workflowName} is waiting for approval, but I couldn't post the request here. You can approve or reject it on ${where}.`;
}

export class DurableBridge {
  private readonly log: LoggerPort;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly blobs?: BlobStore;
  private lastRetention = 0;
  private readonly publicUrl?: string;
  /** Admission's `admitNext`: called whenever a slot frees or a run is re-queued. */
  kick: () => Promise<void> = async () => {};
  /**
   * Posts a message to the run's surface (`durableRunPoster` in production):
   * a gate's "review & decide", a retired-version notice. Unset: nowhere.
   */
  post: RunPoster = async () => {};
  /**
   * Posts the chat closing line (`*<workflow>* completed.`) the way the
   * dispatcher's `envelope.reply` does for a YAML run (`durableReplyPoster` in
   * production: the Slack thread, a `chat` feedback anchor on the thread's
   * session). Unset: {@link post}.
   */
  replyPost?: RunPoster;
  /**
   * A gate that holds a checklist step (`ApprovalRequest.step`): marks the
   * step `awaiting` and posts the message beside the run's checklist, as the
   * YAML loop's reply gate does (`checklist.ts` through `boot.ts`), saying
   * whether the message got through. Unset: the message goes to
   * {@link postNote}.
   */
  postGate?: (run: WorkflowRun, step: string, message: string, kind: "approve" | "reply") => Promise<NoteDelivery>;
  /**
   * Posts a message that must reach someone on the run's surface, saying
   * whether it got through (`checklist.deliver` in production): a gate's
   * message without a checklist step, and the fallback note when a gate's
   * message failed (#635). Unset: {@link post}, a throw read as undelivered.
   */
  postNote?: (run: WorkflowRun, message: string) => Promise<NoteDelivery>;
  /** The waits between a gate message's attempts (#635); tests pass zeros. */
  gateRetryDelaysMs: readonly number[] = GATE_RETRY_DELAYS_MS;
  /**
   * The run's first admission, before its engine run starts: seeds its
   * checklist (`checklist.ts`). A failure is logged, never blocks the start.
   */
  onStart: (run: WorkflowRun) => Promise<void> = async () => {};
  /**
   * The run's row just finished: fails its checklist's running step and sends
   * the completion ping (`checklist.ts`), BEFORE the chat closing line below.
   */
  onFinish: (
    run: WorkflowRun,
    status: "succeeded" | "failed" | "cancelled",
    outcome: WorkflowOutcome | null | undefined,
  ) => Promise<void> = async () => {};

  constructor(
    private readonly db: StateDb,
    private readonly runtime: DurableRuntime,
    opts: { log?: LoggerPort; blobs?: BlobStore; publicUrl?: string } = {},
  ) {
    this.log = opts.log ?? logger("durable-bridge");
    this.blobs = opts.blobs;
    this.publicUrl = opts.publicUrl;
    db.runs.addTerminalObserver((run, status) => {
      if (run.engine !== DURABLE_ENGINE) return;
      // A finished run answers no more gates: close any still pending, so a
      // late approve is "already resolved" rather than a decision nobody reads.
      this.track(this.closeGates(run.id, `run ${status}`));
      if (status === "cancelled" && run.durableRunId) this.track(this.runtime.engine.cancel(run.durableRunId));
    });
  }

  private track(p: Promise<unknown>): void {
    const q = p
      .catch((err: unknown) => this.log.warn("durable bridge background op failed", { err }))
      .finally(() => this.pending.delete(q));
    this.pending.add(q);
  }

  private async closeGates(runId: string, reason: string): Promise<void> {
    for (const a of await this.db.approvals.listForWorkflow(runId)) {
      // Compare-and-set on `pending`: one answered in the meantime is left alone.
      if (a.status === "pending") await this.db.approvals.respond(a.id, "rejected", "lastlight", reason);
    }
  }

  /** Per-run chain for `scratch.owedWakes` (a read-modify-write of one key). */
  private readonly owedChains = new Map<string, Promise<unknown>>();

  /** Change a run's owed wakes, one update at a time per run. */
  private updateOwed<T>(runId: string, fn: (owed: string[]) => { next: string[]; result: T }): Promise<T> {
    const prev = this.owedChains.get(runId) ?? Promise.resolve();
    const p = prev.then(async () => {
      const { next, result } = fn(owedWakes(await this.db.runs.getRun(runId)));
      await this.db.runs.mergeScratch(runId, { [OWED_WAKES]: next });
      return result;
    });
    const tail = p.catch(() => {});
    this.owedChains.set(runId, tail);
    void tail.then(() => {
      if (this.owedChains.get(runId) === tail) this.owedChains.delete(runId);
    });
    return p;
  }

  /** Take `signal` off the run's owed wakes; whether it was owed. */
  private takeOwed(runId: string, signal: string): Promise<boolean> {
    return this.updateOwed(runId, (owed) => ({ next: owed.filter((s) => s !== signal), result: owed.includes(signal) }));
  }

  /** Deliver every extra wake the run owes (rule 5); each one that found its waiter is no longer owed. */
  private async deliverOwed(runId: string): Promise<void> {
    for (const signal of owedWakes(await this.db.runs.getRun(runId))) {
      const woke = await this.runtime.engine.signal(signal, null, `wr:${runId}:${signal}`);
      if (woke.length > 0) await this.takeOwed(runId, signal);
      else this.log.info("owed wake found no waiter yet; the lane's check step or the reconciler covers it", { runId, signal });
    }
  }

  /** Await the bridge's fire-and-forget work (tests, shutdown). */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  /** Create a durable run, `queued`. Throws on an unknown workflow or invalid options. */
  async enqueue(req: EnqueueRequest): Promise<void> {
    const def = this.runtime.definition(req.workflow);
    if (!def) throw new Error(`durable workflow "${req.workflow}" is not registered`);
    const options = resolveWorkflowOptions(def, req.optionLayers ?? []) as Record<string, Json>;
    const durable: StoredInput = { vars: JSON.parse(JSON.stringify(req.vars)) as Record<string, Json>, options };
    await this.db.runs.createRun({
      id: req.id,
      workflowName: req.workflow,
      triggerId: req.triggerId,
      owner: req.owner,
      repo: req.repo,
      issueNumber: req.issueNumber,
      triggeredBy: req.triggeredBy,
      triggerActorType: req.triggerActorType,
      currentPhase: "queued",
      status: "queued",
      context: { ...req.context, durable },
      startedAt: new Date().toISOString(),
      engine: DURABLE_ENGINE,
    } as Parameters<StateDb["runs"]["createRun"]>[0]);
    if (req.afterCreate) {
      await req.afterCreate(req.id).catch((err: unknown) =>
        this.log.warn("durable run afterCreate hook failed", { runId: req.id, workflow: req.workflow, err }),
      );
    }
    this.track(this.kick());
  }

  /**
   * Retry a failed or cancelled durable run (#435 Phase 3): a NEW run of the
   * same workflow from the same frozen input (the stored vars and resolved
   * options), on the same trigger and workspace key. An engine run is keyed on
   * its row id and an ended one cannot be reopened, so a retry is a fresh run
   * that starts from the top, not a resume from the failed step. The two rows
   * link both ways (`context.retryOf` on the new one, `scratch.retriedAs` on
   * the old one), and a run already retried is not retried again: the second
   * click of a double-click gets the first one's id back.
   *
   * Returns the new run's id, or null when the row has no stored input (not a
   * durable row, or one created before inputs were stored).
   */
  async retry(run: WorkflowRun, sender: string): Promise<string | null> {
    const stored = (run.context as { durable?: StoredInput } | undefined)?.durable;
    if (!stored) return null;
    const already = (run.scratch as { retriedAs?: unknown } | undefined)?.retriedAs;
    if (typeof already === "string") return already;
    if (this.retrying.has(run.id)) return this.retrying.get(run.id)!;
    const id = randomUUID();
    this.retrying.set(run.id, id);
    try {
      // The row context, less what belongs to the old run's lifecycle: its
      // stored input (re-stored by enqueue), an error, a wake.
      const { durable: _input, error: _error, retryOf: _retryOf, ...context } = (run.context ?? {}) as Record<string, unknown>;
      await this.enqueue({
        id,
        workflow: run.workflowName,
        triggerId: run.triggerId,
        ...(run.owner ? { owner: run.owner } : {}),
        ...(run.repo ? { repo: run.repo } : {}),
        ...(run.issueNumber != null ? { issueNumber: run.issueNumber } : {}),
        triggeredBy: sender,
        triggerActorType: "admin",
        vars: stored.vars,
        // Already resolved: re-resolving a resolved value is the identity.
        optionLayers: [stored.options],
        context: { ...context, retryOf: run.id },
      });
      await this.db.runs.mergeScratch(run.id, { retriedAs: id });
      this.log.info("retried a durable run as a new run", { runId: run.id, retryRunId: id, workflow: run.workflowName, sender });
      return id;
    } finally {
      this.retrying.delete(run.id);
    }
  }

  /** In-flight retries, by the run being retried (a double-click in one process). */
  private readonly retrying = new Map<string, string>();

  /**
   * Admission's durable branch: the row just won queued → running. The first
   * admission starts the engine run; a re-admission delivers the wake it is owed.
   */
  async dispatch(run: WorkflowRun): Promise<void> {
    if (!run.durableRunId) {
      const stored = (run.context as { durable?: StoredInput } | undefined)?.durable;
      if (!stored) throw new Error(`durable run ${run.id} has no stored input`);
      await this.onStart(run).catch((err: unknown) =>
        this.log.warn("durable run start hook failed", { runId: run.id, err }),
      );
      const { engineRunId } = await this.runtime.start(run.workflowName, {
        runId: run.id,
        vars: stored.vars,
        // Already resolved and validated at enqueue: re-resolving a resolved
        // value is the identity.
        optionLayers: [stored.options],
      });
      await this.db.runs.setDurableRunId(run.id, engineRunId, engineVersion());
      return;
    }
    if (run.wakeSignal) await this.deliver(run.id, run.wakeSignal, run.wakeData);
    await this.deliverOwed(run.id);
  }

  /** Send an owed wake; clear it once a waiter took it. */
  private async deliver(runId: string, signal: string, data: unknown): Promise<boolean> {
    const woke = await this.runtime.engine.signal(signal, (data ?? null) as Json, `wr:${runId}:${signal}`);
    if (woke.length > 0) {
      await this.db.runs.clearWake(runId, signal);
      return true;
    }
    this.log.info("wake found no waiter yet; the run's check-before-park step or the reconciler covers it", {
      runId,
      signal,
    });
    return false;
  }

  /** The runtime's `onExecutionEnd`: finish the row once the engine run is terminal. */
  onExecutionEnd = (e: { runId: string; engineRunId: string }): void => {
    this.track(this.settle(e.runId, e.engineRunId));
  };

  private async settle(runId: string, engineRunId: string): Promise<void> {
    for (const delay of SETTLE_DELAYS_MS) {
      if (delay) await sleep(delay);
      const snap = await this.runtime.engine.snapshot(engineRunId);
      if (!snap) return;
      if (snap.status === "parked") return; // the park itself moved the row
      if (snap.status === "completed" || snap.status === "failed" || snap.status === "cancelled") {
        await this.finish(runId, snap.status, snap.output, snap.error);
        return;
      }
      // pending / running: a retry is scheduled, or the outcome is not written yet.
    }
  }

  private async finish(runId: string, status: "completed" | "failed" | "cancelled", output: unknown, error: unknown) {
    const outcome = output as WorkflowOutcome | null | undefined;
    const rowStatus =
      status === "cancelled" ? "cancelled" : status === "completed" && outcome?.success !== false ? "succeeded" : "failed";
    const message =
      rowStatus === "failed"
        ? (status === "completed" ? outcome?.summary : undefined) ??
          ((error as { message?: string } | null)?.message || (typeof error === "string" ? error : "durable run failed"))
        : undefined;
    // The YAML `on_success.set_phase` marker, in the same transaction as the flip.
    const terminalMarker =
      rowStatus === "succeeded" && outcome?.terminalPhase
        ? { phase: outcome.terminalPhase, ...(outcome.prNumber ? { summary: `PR #${outcome.prNumber}` } : {}) }
        : undefined;
    // The settle after an execution and the reconciler sweep can both see one
    // engine run end: only the caller whose flip lands owns the finish (the
    // store's flip is a compare-and-set on a not-yet-finished row), or the
    // terminal marker, the completion ping and the chat closing line go out
    // twice. The one exception is a row a cancel already finished (the engine
    // run ends `cancelled` after it): no flip, but its hook still runs, which
    // only drops the run's cached checklist surface and posts nothing.
    const current = await this.db.runs.getRun(runId);
    const cancelEcho = current?.status === "cancelled" && rowStatus === "cancelled";
    const alreadyFinished = current?.status === "succeeded" || current?.status === "failed" || current?.status === "cancelled";
    if (alreadyFinished && !cancelEcho) return;
    // Pending BEFORE the row turns terminal, released only once the finish
    // hook is itself tracked: `settled()` must never see a terminal row while
    // its finish work (the checklist's final edit, the completion ping) is
    // still untracked — the flip and the hook are separated by awaits.
    let releaseFinishing!: () => void;
    this.track(new Promise<void>((resolve) => (releaseFinishing = resolve)));
    try {
      await this.finishTerminal(runId, rowStatus, outcome, message, terminalMarker, cancelEcho);
    } finally {
      releaseFinishing();
    }
    this.track(this.kick());
  }

  /** The flip and the finish hook of {@link finish} (see there). */
  private async finishTerminal(
    runId: string,
    rowStatus: "succeeded" | "failed" | "cancelled",
    outcome: WorkflowOutcome | null | undefined,
    message: string | undefined,
    terminalMarker: { phase: string; summary?: string } | undefined,
    cancelEcho: boolean,
  ): Promise<void> {
    const flipped =
      !cancelEcho &&
      (await this.db.runs.finishRun(runId, rowStatus, message ? { error: message } : terminalMarker ? { terminalMarker } : {}));
    if (!flipped && !cancelEcho) return;
    const run = await this.db.runs.getRun(runId);
    if (flipped) recordWorkflowRunEnd({ "workflow.name": run?.workflowName, "workflow.engine": DURABLE_ENGINE, status: rowStatus });
    // A run started from a chat message gets the dispatcher's closing line, as
    // a YAML one does from `handleMessageDispatch` (a durable dispatch returns
    // `queued`, so the dispatcher never posts it). After the finish hook, as
    // the YAML run's checklist ping precedes the dispatcher's line.
    if (run) {
      const replyOnFinish =
        rowStatus !== "cancelled" && (run.context as { replyOnFinish?: unknown } | undefined)?.replyOnFinish === true;
      this.track(
        (async () => {
          await this.onFinish(run, rowStatus, outcome).catch((err: unknown) =>
            this.log.warn("durable run finish hook failed", { runId, err }),
          );
          if (!replyOnFinish) return;
          const line =
            rowStatus === "succeeded"
              ? `*${run.workflowName}* completed.`
              : `*${run.workflowName}* failed${message ? `: ${message}` : ""}.`;
          await (this.replyPost ?? this.post)(run, line);
        })(),
      );
    }
  }

  // ── Sweeps (admission's periodic sweep calls `sweep`) ──────────────────────

  /**
   * Heal what a crash or a lost race left behind, for every RUNNING durable row:
   * - no engine run yet (a crash between the admission CAS and the start) →
   *   dispatch again (the start is idempotent on the row id);
   * - the engine run is terminal but the row is not (a missed settle) → finish;
   * - a wake still owed and the engine run parked (a delivery that found no
   *   waiter, or was dropped) → send it again.
   * First, retire runs of unregistered workflow versions (`retired-versions.ts`).
   * Then reject the gates past `gateTimeoutHours`, and (at most hourly) run
   * retention when `retentionDays` is set.
   */
  async sweep(opts: { gateTimeoutHours?: number | null; retentionDays?: number } = {}): Promise<void> {
    // Retire before reconciling, so a retired run's row is already failed.
    await sweepRetiredVersions(this.db, this.runtime, { log: this.log, post: this.post, publicUrl: this.publicUrl }).catch((err: unknown) =>
      this.log.warn("retired-version sweep failed", { err }),
    );
    const active = (await this.db.runs.listActive()).filter((r) => r.engine === DURABLE_ENGINE);
    for (const run of active) {
      await yieldLoop();
      if (run.status !== "running") continue;
      try {
        if (!run.durableRunId) {
          this.log.warn("reconcile: a running durable row has no engine run; dispatching it again", { runId: run.id });
          await this.dispatch(run);
          continue;
        }
        const snap = await this.runtime.engine.snapshot(run.durableRunId);
        if (!snap) continue;
        if (snap.status === "completed" || snap.status === "failed" || snap.status === "cancelled") {
          await this.finish(run.id, snap.status, snap.output, snap.error);
        } else if (snap.status === "parked" && (run.wakeSignal || owedWakes(run).length > 0)) {
          if (run.wakeSignal) {
            this.log.info("reconcile: re-sending an owed wake", { runId: run.id, signal: run.wakeSignal });
            await this.deliver(run.id, run.wakeSignal, run.wakeData);
          }
          await this.deliverOwed(run.id);
        }
      } catch (err) {
        this.log.warn("reconcile failed for a durable run", { runId: run.id, err });
      }
    }
    if (opts.gateTimeoutHours) await this.expireGates(active, opts.gateTimeoutHours);
    if (opts.retentionDays && Date.now() - this.lastRetention >= RETENTION_EVERY_MS) {
      this.lastRetention = Date.now();
      await this.retention(opts.retentionDays);
    }
  }

  /**
   * Retention (decision 19): for durable runs that ended more than `days` ago,
   * delete the engine history (`ow_*` rows) and the run's blobs
   * (`runs/<runId>/`: step outputs, prompts, checkpoints). The
   * `workflow_runs` row, its approvals and its `executions` rows stay: they
   * are Last Light's record of the run. Bounded per call; returns how many
   * runs it purged.
   */
  async retention(days: number, opts: { limit?: number; now?: number } = {}): Promise<number> {
    const before = new Date((opts.now ?? Date.now()) - days * 86_400_000).toISOString();
    let purged = 0;
    for (const run of await this.db.runs.listPurgeable(DURABLE_ENGINE, before, opts.limit ?? 100)) {
      await yieldLoop();
      try {
        await this.runtime.engine.purge(run.durableRunId!);
        if (this.blobs) await new RunBlobs(this.blobs, run.id).deleteAll();
        // Last, so a failure above leaves the row for the next pass.
        await this.db.runs.markDurablePurged(run.id);
        purged++;
      } catch (err) {
        this.log.warn("retention: could not purge a durable run", { runId: run.id, err });
      }
    }
    if (purged) this.log.info("retention: purged durable run history", { purged, days });
    return purged;
  }

  /** Reject every pending gate of a paused durable run older than `hours`. */
  private async expireGates(active: WorkflowRun[], hours: number): Promise<void> {
    const cutoff = Date.now() - hours * 3_600_000;
    for (const run of active) {
      if (run.status !== "paused") continue;
      await yieldLoop();
      for (const a of await this.db.approvals.listForWorkflow(run.id)) {
        if (a.status !== "pending" || Date.parse(a.createdAt) > cutoff) continue;
        this.log.info("rejecting an overdue durable gate", { runId: run.id, gate: a.gate, hours });
        await this.decide(a.id, false, "lastlight", `approval timed out after ${hours}h`).catch((err: unknown) =>
          // Lost to a human responding at the same moment: theirs stands.
          this.log.debug("overdue gate was resolved concurrently", { runId: run.id, gate: a.gate, err }),
        );
      }
    }
  }

  // ── Decisions (the GitHub / Slack / dashboard responders call these) ───────

  /**
   * Record an approve/reject decision and re-queue the parked run with it.
   * A re-queued run is offered to admission before this returns, so
   * `resumed` says whether it got a slot at once (the YAML resume's
   * `resumed` vs `queued`, which the responders' replies tell apart).
   */
  async decide(
    approvalId: string,
    approved: boolean,
    responder: string,
    reason?: string,
  ): Promise<{ requeued: boolean; resumed?: boolean }> {
    const approval = await this.db.approvals.getById(approvalId);
    if (!approval) throw new Error(`approval ${approvalId} not found`);
    const decision: ApprovalDecision = { approved, by: responder, ...(reason ? { reason } : {}) };
    const { requeued } = await this.db.runs.resolveGateAndRequeue(approvalId, approved ? "approved" : "rejected", responder, {
      reason,
      wake: { signal: approvalSignal(approval.workflowRunId, approval.gate), data: decision },
    });
    if (!requeued) return { requeued };
    const kick = this.kick();
    this.track(kick);
    await kick.catch(() => {});
    return { requeued, resumed: (await this.db.runs.getRun(approval.workflowRunId))?.status === "running" };
  }

  /** Record a reply-gate reply and re-queue the parked run with it. */
  async reply(approvalId: string, text: string, responder: string): Promise<{ requeued: boolean }> {
    const approval = await this.db.approvals.getById(approvalId);
    if (!approval) throw new Error(`approval ${approvalId} not found`);
    const decision: ApprovalDecision = { approved: true, reply: text, by: responder, at: new Date().toISOString() };
    const { requeued } = await this.db.runs.resolveReplyGateAndRequeue(approval.workflowRunId, approvalId, text, responder, {
      wake: { signal: approvalSignal(approval.workflowRunId, approval.gate), data: decision },
    });
    if (requeued) this.track(this.kick());
    return { requeued };
  }

  // ── The services a run's context calls ─────────────────────────────────────

  /** `WorkflowServices.approvals` + `.admission`, for `createWorkflowServices`. */
  services(): Pick<WorkflowServices, "approvals" | "admission"> {
    return {
      approvals: {
        request: (req) => this.request(req),
        decision: (runId, gate) => this.decision(runId, gate),
      },
      admission: {
        park: async (runId, key, { notBefore }) => {
          const signal = admitSignal(runId, key);
          const flipped = await this.db.runs.requeueForAdmit(runId, { notBefore: notBefore ?? null, wake: { signal } });
          // Not running: another lane of this execution already parked the run
          // (rule 5). Join that wait rather than lose this lane's wake.
          if (!flipped) {
            await this.updateOwed(runId, (owed) => ({ next: owed.includes(signal) ? owed : [...owed, signal], result: undefined }));
            this.log.info("a second lane parked a run already waiting for admission; its wake joins that wait", { runId, signal });
          }
          this.track(this.kick());
        },
        granted: async (runId, key) => {
          const signal = admitSignal(runId, key);
          const run = await this.db.runs.getRun(runId);
          if (run?.status !== "running") return false;
          if (run.wakeSignal === signal) {
            await this.db.runs.clearWake(runId, signal);
            return true;
          }
          return owedWakes(run).includes(signal) && (await this.takeOwed(runId, signal));
        },
      },
    };
  }

  /**
   * Persist the gate (idempotent: a retried request step finds its own pending
   * row), pause the run, then post the message: the first attempt inside the
   * step, as always, and any retries in the background (#635).
   */
  private async request(req: ApprovalRequest): Promise<{ approvalId: string }> {
    const existing = (await this.db.approvals.listForWorkflow(req.runId)).find(
      (a) => a.gate === req.gate && a.status === "pending",
    );
    if (existing) return { approvalId: existing.id };
    const approvalId = randomUUID();
    await this.db.runs.pauseForApproval(
      req.runId,
      {
        id: approvalId,
        workflowRunId: req.runId,
        gate: req.gate,
        summary: req.summary,
        kind: req.kind,
        ...(req.artifact ? { artifact: req.artifact } : {}),
        createdAt: new Date().toISOString(),
      },
      { phase: "waiting_approval", summary: req.summary },
    );
    const step = req.step;
    const postGate = this.postGate;
    const run = step && postGate ? await this.db.runs.getRun(req.runId) : req.message ? await this.db.runs.getRun(req.runId) : null;
    if (run) {
      const message = req.message ? req.message(approvalId) : "";
      const send =
        step && postGate ? () => postGate(run, step, message, req.kind) : () => this.deliverNote(run, message);
      await this.deliverGateMessage(run, req, approvalId, message, send);
    }
    this.track(this.kick());
    return { approvalId };
  }

  /** {@link postNote}, or {@link post} read as one surface when that's unset. Always a plain note. */
  private async deliverNote(run: WorkflowRun, message: string): Promise<NoteDelivery> {
    if (this.postNote) return this.postNote(run, message);
    if (!message.trim()) return { attempted: 0, delivered: 0, errors: [] };
    try {
      await this.post(run, message);
      return { attempted: 1, delivered: 1, errors: [] };
    } catch (err) {
      return { attempted: 1, delivered: 0, errors: [err] };
    }
  }

  /**
   * A gate's message is the only way the person it waits for learns there's
   * something to answer, so unlike a progress update it isn't best effort
   * (#635). The first attempt runs inside the gate's request step, as the
   * post always did. If it fails, the retries, the short plain note pointing
   * at the run, the `error` log and the failure on the gate (`message_error`,
   * shown on the dashboard) run in the background: together they can outlast
   * the step's one-minute timeout, and nothing in the run waits on them. The
   * run keeps waiting either way (a failure note would use the channel that
   * just failed). Once the gate is no longer pending (answered, rejected,
   * timed out, the run cancelled), they stop: no more attempts, no fallback,
   * nothing recorded. A crash before they finish loses the message, as a
   * crash during the step always did.
   *
   * A decision, not an oversight: an attempt that landed but reported a
   * failure (a timeout after the surface stored it) is retried, so the person
   * may see the message twice. A duplicate question beats a missing one, and
   * telling the two apart would need a per-transport "did it land?" check.
   */
  private async deliverGateMessage(
    run: WorkflowRun,
    req: ApprovalRequest,
    approvalId: string,
    message: string,
    send: () => Promise<NoteDelivery>,
  ): Promise<void> {
    const first = await attemptDelivery(send);
    if (first.delivery && first.delivery.delivered > 0) return;
    if (!message.trim()) return;
    if (first.delivery && first.delivery.attempted === 0) {
      // Nowhere to post (a run with no issue, PR, ticket or thread): the
      // dashboard is the only place to answer it, and says so.
      this.log.info("A gate's message has nowhere to post; it can be answered from the dashboard", { runId: run.id, gate: req.gate, kind: req.kind });
      await this.recordMessageError(approvalId, "There was nowhere to post this gate's message: answer it here.");
      return;
    }
    this.track(this.retryGateMessage(run, req, approvalId, send, first));
  }

  /** {@link deliverGateMessage}'s background half: the retries, then the fallback. */
  private async retryGateMessage(
    run: WorkflowRun,
    req: ApprovalRequest,
    approvalId: string,
    send: () => Promise<NoteDelivery>,
    first: DeliveryAttempt,
  ): Promise<void> {
    const fields = { runId: run.id, gate: req.gate, kind: req.kind };
    let last = first;
    for (const wait of this.gateRetryDelaysMs) {
      this.log.warn("A gate's message didn't post; retrying", { ...fields, err: last.thrown ?? last.delivery?.errors[0] });
      await new Promise((r) => setTimeout(r, wait));
      if (!(await this.stillPending(approvalId))) return;
      last = await attemptDelivery(send);
      if (last.delivery && last.delivery.delivered > 0) return;
    }
    if (!(await this.stillPending(approvalId))) return;
    const cause = describeFailure(last.thrown !== undefined ? [last.thrown] : (last.delivery?.errors ?? []));
    this.log.error("A gate's message couldn't be posted: nobody has been asked", { ...fields, err: last.thrown ?? last.delivery?.errors[0] });
    const fallback = gateFallbackNote(run, req.kind, this.publicUrl);
    const fell = await this.deliverNote(run, fallback).catch((err: unknown): NoteDelivery => ({ attempted: 1, delivered: 0, errors: [err] }));
    if (fell.delivered === 0) this.log.error("The gate's fallback note couldn't be posted either", { ...fields, err: fell.errors[0] });
    await this.recordMessageError(
      approvalId,
      `${cause}${fell.delivered > 0 ? " (a short note pointing here was posted instead)" : " (a short fallback note failed too)"}`,
    );
  }

  /** Whether the gate still waits for an answer; a failed read counts as yes (keep trying). */
  private async stillPending(approvalId: string): Promise<boolean> {
    const gate = await this.db.approvals.getById(approvalId).catch(() => undefined);
    return gate === undefined || gate?.status === "pending";
  }

  private async recordMessageError(approvalId: string, error: string): Promise<void> {
    await this.db.approvals.setMessageError(approvalId, error).catch((err: unknown) =>
      this.log.warn("could not record a gate's message error", { approvalId, err }),
    );
  }

  /**
   * The decision recorded for `gate`, if any, but ONLY once the run holds a
   * slot (`running`): a decided run that is still queued must park, or it
   * would execute without one. Admission then delivers the decision as its
   * wake. A decision that landed before the run paused left it `running`.
   * Clears the wake the decision would have carried.
   */
  private async decision(runId: string, gate: string): Promise<ApprovalDecision | null> {
    if ((await this.db.runs.getRun(runId))?.status !== "running") return null;
    const decided = (await this.db.approvals.listForWorkflow(runId))
      .filter((a) => a.gate === gate && a.status !== "pending")
      .at(-1);
    if (!decided) return null;
    await this.db.runs.clearWake(runId, approvalSignal(runId, gate));
    return {
      approved: decided.status === "approved",
      ...(decided.kind === "reply" && decided.response ? { reply: decided.response } : {}),
      ...(decided.status === "rejected" && decided.response ? { reason: decided.response } : {}),
      ...(decided.respondedBy ? { by: decided.respondedBy } : {}),
      ...(decided.respondedAt ? { at: decided.respondedAt } : {}),
    };
  }
}
