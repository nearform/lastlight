/**
 * The OpenWorkflow adapter behind the `DurableStep` port (#435 decision 16).
 *
 * This directory is the only place in core that may import `openworkflow*`
 * (`scripts/lint-import-boundaries.mjs`, rule `openworkflow-contained`).
 * Everything above it talks to {@link OpenWorkflowEngine} and the port, so a
 * different engine is one new adapter, proven by the same conformance suite
 * (`lastlight-workflow-engine/durable/testing`).
 *
 * OpenWorkflow is embedded: a polling worker in this process claims runs from
 * the `ow_*` tables in Last Light's own state database, through
 * `openworkflow-drizzle` over the `StateDb` client.
 *
 * - **SQLite:** the client `StateDb.open` built is wrapped in the single-writer
 *   lock, so every OpenWorkflow write (and each of its immediate transactions)
 *   holds the same lock the stores take. The order is always OpenWorkflow's own
 *   mutex, then the write lock; nothing in Last Light takes OpenWorkflow's
 *   mutex, so the two cannot invert (Spike A).
 * - **Postgres:** the same pool; claims use `FOR UPDATE SKIP LOCKED`.
 *
 * What the adapter adds on top of OpenWorkflow's step API:
 *
 * - **An abort signal per step.** OpenWorkflow's step functions take no
 *   arguments. Each execution gets an `AbortController`; {@link cancel} aborts
 *   it in this process at once, and the cancel watcher aborts it when another
 *   process cancelled the run. A step that ignores its signal still settles,
 *   because the body is raced against the abort.
 * - **`renamedFrom`** (decision 21). OpenWorkflow memoizes by name only, so the
 *   adapter looks the old name up in the run's step history and returns its
 *   recorded output, which OpenWorkflow then records under the new name.
 * - **Retry defaults that match the port.** No policy means one attempt, as on
 *   the in-memory engine; OpenWorkflow's own step default is 10.
 */

import { OpenWorkflow, type RetryPolicy as OwRetryPolicy } from "openworkflow";
import { DEFAULT_NAMESPACE_ID, type Backend, type StepAttempt, type WorkflowRun } from "openworkflow/backend";
import { and, eq } from "drizzle-orm";
import {
  BackendDrizzlePg,
  BackendDrizzleSqlite,
  type DrizzlePgDatabase,
  type DrizzlePgTables,
  type DrizzleSqliteDatabase,
  type DrizzleSqliteTables,
} from "openworkflow-drizzle";
import type { LoggerPort } from "lastlight-workflow-engine";
import {
  StepCancelledError,
  isCancellation,
  type DurableStep,
  type Json,
  type StepFn,
  type StepRetryPolicy,
} from "lastlight-workflow-engine/durable";
import { logger } from "../../../logging/logger.js";
import { redactThrown } from "../../../security/secret-redaction.js";
import { tablesOf } from "../../../state/client.js";
import type { StateDb } from "../../../state/db.js";

type OwLogger = NonNullable<ConstructorParameters<typeof OpenWorkflow>[0]["logger"]>;
type OwStepApi = Parameters<Parameters<OpenWorkflow["defineWorkflow"]>[1]>[0]["step"];
type DurationString = Parameters<OwStepApi["sleep"]>[1];
type Runnable = ReturnType<OpenWorkflow["defineWorkflow"]>;
type Worker = ReturnType<OpenWorkflow["newWorker"]>;

/** A workflow function as the engine runs it: the port, plus the run's id and input. */
export type EngineWorkflowFn = (step: DurableStep, run: { id: string; input: Json }) => Promise<Json>;

/**
 * Where a run stands, in the port's terms. `parked` is a run waiting on a
 * signal or a sleep with no worker holding it; OpenWorkflow reports that as
 * `running` or `sleeping` with a future `availableAt` and no lease, not as a
 * status of its own. `pending` is a run waiting to be claimed (new, or a retry
 * in backoff).
 */
export type EngineRunStatus = "pending" | "running" | "parked" | "completed" | "failed" | "cancelled";

export interface EngineRunSnapshot {
  id: string;
  workflowName: string;
  /** The workflow version the run was started under. */
  version?: string;
  status: EngineRunStatus;
  output?: Json;
  error?: string;
}

export interface OpenWorkflowEngineOptions {
  /** A run whose worker stops heartbeating can be reclaimed after this. OpenWorkflow's default is 30 s. */
  leaseDurationMs?: number;
  /** Maximum runs this worker executes at once. */
  concurrency?: number;
  /** Where OpenWorkflow's operational logs go. Default `logger("durable-engine")`. */
  log?: LoggerPort;
  namespaceId?: string;
  /**
   * How often the worker checks whether a run it is executing was cancelled by
   * another process, so the step's signal can abort. A cancel from this
   * process aborts at once. Default 5 s.
   */
  cancelPollMs?: number;
}

const DEFAULT_CANCEL_POLL_MS = 5_000;

/**
 * Adapt a structured logger to OpenWorkflow's console-shaped `Logger`
 * (`(message, ...args)`). An `Error` becomes `err` so the serializer expands
 * it; anything else rides along as `args`.
 */
export function owLogger(log: LoggerPort): OwLogger {
  const fields = (args: unknown[]): Record<string, unknown> | undefined => {
    if (args.length === 0) return undefined;
    const err = args.find((a) => a instanceof Error);
    const rest = args.filter((a) => a !== err);
    return { ...(err ? { err } : {}), ...(rest.length ? { args: rest } : {}) };
  };
  return {
    debug: (m, ...a) => log.debug(m, fields(a)),
    info: (m, ...a) => log.info(m, fields(a)),
    warn: (m, ...a) => log.warn(m, fields(a)),
    error: (m, ...a) => log.error(m, fields(a)),
  };
}

/**
 * Map the port's retry policy onto OpenWorkflow's. An unset policy is one
 * attempt (the port's contract and the in-memory engine's), never
 * OpenWorkflow's default of 10. `maximumAttempts: 0` means unlimited to
 * OpenWorkflow, so the floor is 1.
 */
export function owRetryPolicy(p: StepRetryPolicy | undefined): Partial<OwRetryPolicy> {
  const out: { -readonly [K in keyof OwRetryPolicy]?: OwRetryPolicy[K] } = {
    maximumAttempts: Math.max(1, Math.floor(p?.maximumAttempts ?? 1)),
  };
  if (p?.initialInterval !== undefined) out.initialInterval = p.initialInterval as DurationString;
  if (p?.backoffCoefficient !== undefined) out.backoffCoefficient = p.backoffCoefficient;
  if (p?.maximumInterval !== undefined) out.maximumInterval = p.maximumInterval as DurationString;
  return out;
}

/** The deadline of each running sleep or signal wait. OpenWorkflow parks a run until the earliest. */
export function waitDeadlines(attempts: readonly StepAttempt[]): number[] {
  const out: number[] = [];
  for (const a of attempts) {
    if (a.status !== "running" || !a.context) continue;
    const at = a.context.kind === "sleep" ? a.context.resumeAt : a.context.kind === "signal-wait" ? a.context.timeoutAt : null;
    if (at) out.push(Date.parse(at));
  }
  return out;
}

/**
 * The port's status for an OpenWorkflow run row.
 *
 * OpenWorkflow has no parked status: a parked run is `running` (or
 * `sleeping`) with no worker, scheduled for the deadline of its earliest wait.
 * A signal wakes it by moving `availableAt` to the DATABASE's now, which can be
 * ahead of this process's clock, so "availableAt is in the future" alone would
 * call a just-woken run parked. A run is parked only while it is scheduled for
 * exactly that wait deadline, and the deadline has not passed (a due run is
 * about to be claimed). `deadlines` comes from {@link waitDeadlines}.
 */
export function engineStatus(
  run: Pick<WorkflowRun, "status" | "workerId" | "availableAt">,
  deadlines: readonly number[],
  now = Date.now(),
): EngineRunStatus {
  switch (run.status) {
    case "completed":
    case "succeeded":
      return "completed";
    case "failed":
      return "failed";
    case "canceled":
      return "cancelled";
    case "pending":
      return "pending";
    case "running":
    case "sleeping": {
      if (run.workerId !== null || run.availableAt === null || deadlines.length === 0) return "running";
      const at = run.availableAt.getTime();
      return at === Math.min(...deadlines) && at > now ? "parked" : "running";
    }
  }
}

/** A completed `step.run` attempt's output, or `undefined` when there is none. */
function recordedOutput(attempts: readonly StepAttempt[], stepName: string): { output: Json } | undefined {
  const hit = attempts.find(
    (a) => a.stepName === stepName && a.kind === "function" && (a.status === "completed" || a.status === "succeeded"),
  );
  return hit ? { output: hit.output as Json } : undefined;
}

/** Settle `work`, or reject with the signal's reason as soon as it aborts. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

export class OpenWorkflowEngine {
  readonly backend: Backend;
  private readonly ow: OpenWorkflow;
  private readonly owLog: OwLogger;
  private readonly runnables = new Map<string, Runnable>();
  /** Abort controllers of the executions this process is running, by run id. */
  private readonly active = new Map<string, Set<AbortController>>();
  private worker?: Worker;
  private cancelWatch?: ReturnType<typeof setInterval>;
  private readonly db: StateDb;

  constructor(
    db: StateDb,
    private readonly opts: OpenWorkflowEngineOptions = {},
  ) {
    this.db = db;
    this.owLog = owLogger(opts.log ?? logger("durable-engine"));
    const t = tablesOf(db.client);
    const tables = {
      workflowRuns: t.owWorkflowRuns,
      stepAttempts: t.owStepAttempts,
      workflowSignals: t.owWorkflowSignals,
      workflowSchedules: t.owWorkflowSchedules,
    };
    this.backend =
      db.dialect === "sqlite"
        ? new BackendDrizzleSqlite({
            db: db.client as unknown as DrizzleSqliteDatabase,
            tables: tables as unknown as DrizzleSqliteTables,
            namespaceId: opts.namespaceId,
          })
        : new BackendDrizzlePg({
            db: db.client as unknown as DrizzlePgDatabase,
            tables: tables as unknown as DrizzlePgTables,
            namespaceId: opts.namespaceId,
          });
    this.ow = new OpenWorkflow({ backend: this.backend, logger: this.owLog });
  }

  /**
   * Register a workflow. Every name must be registered before the worker
   * starts, on every process that may run it.
   */
  register(name: string, version: string, fn: EngineWorkflowFn): void {
    if (this.worker) throw new Error(`register "${name}" before the worker starts`);
    if (this.runnables.has(name)) throw new Error(`durable workflow "${name}" is already registered`);
    const runnable = this.ow.defineWorkflow(
      // A throw outside any step fails the run outright. Step retries are per
      // step, from the port's policy.
      { name, version, retryPolicy: { maximumAttempts: 1 } },
      async ({ input, step, run }) => {
        const controller = new AbortController();
        this.track(run.id, controller);
        try {
          return (await fn(this.port(run.id, step, controller.signal), {
            id: run.id,
            input: (input ?? null) as Json,
          })) as never;
        } catch (err) {
          // OpenWorkflow persists the run's error; see `port().run`.
          throw redactThrown(err);
        } finally {
          this.untrack(run.id, controller);
        }
      },
    );
    this.runnables.set(name, runnable);
  }

  /** Create a run. Returns OpenWorkflow's run id. The same `idempotencyKey` yields the same run. */
  async start(name: string, input: Json, opts: { idempotencyKey?: string } = {}): Promise<string> {
    const runnable = this.runnables.get(name);
    if (!runnable) throw new Error(`durable workflow "${name}" is not registered`);
    const handle = await runnable.run(input as never, opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined);
    return handle.workflowRun.id;
  }

  /**
   * Deliver a signal to every run waiting on it. Not buffered: a signal sent
   * while nothing waits is lost. Returns the ids of the runs it woke.
   */
  async signal(signal: string, data: Json, idempotencyKey?: string): Promise<string[]> {
    const { workflowRunIds } = await this.ow.sendSignal({ signal, data, ...(idempotencyKey ? { idempotencyKey } : {}) });
    return workflowRunIds;
  }

  /**
   * Cancel a run. A step this process is executing for it aborts at once with
   * {@link StepCancelledError}; one executing elsewhere aborts when that
   * worker's cancel watcher sees the cancellation.
   */
  async cancel(runId: string): Promise<void> {
    await this.ow.cancelWorkflowRun(runId);
    this.abortLocal(runId);
  }

  async snapshot(runId: string): Promise<EngineRunSnapshot | undefined> {
    const run = await this.backend.getWorkflowRun({ workflowRunId: runId });
    if (!run) return undefined;
    const idle = (run.status === "running" || run.status === "sleeping") && run.workerId === null;
    const status = engineStatus(run, idle ? waitDeadlines(await this.listSteps(runId)) : []);
    return {
      id: run.id,
      workflowName: run.workflowName,
      ...(run.version ? { version: run.version } : {}),
      status,
      ...(status === "completed" ? { output: run.output as Json } : {}),
      ...(run.error ? { error: run.error.message } : {}),
    };
  }

  /**
   * Delete a TERMINAL run's whole engine history: its signals, step attempts
   * and run row (decision 19, retention). Refuses a run that is not terminal,
   * so it can never pull state out from under a live execution. Returns
   * whether there was anything to delete.
   */
  async purge(runId: string): Promise<boolean> {
    const run = await this.backend.getWorkflowRun({ workflowRunId: runId });
    if (!run) return false;
    if (!["completed", "succeeded", "failed", "canceled"].includes(run.status)) {
      throw new Error(`refusing to purge engine run ${runId}: status ${run.status} is not terminal`);
    }
    const t = tablesOf(this.db.client);
    const ns = this.opts.namespaceId ?? DEFAULT_NAMESPACE_ID;
    // Children first; the same client either dialect, one statement each.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the union client's delete() overloads don't unify
    const client = this.db.client as any;
    await client
      .delete(t.owWorkflowSignals)
      .where(and(eq(t.owWorkflowSignals.namespaceId, ns), eq(t.owWorkflowSignals.workflowRunId, runId)));
    await client
      .delete(t.owStepAttempts)
      .where(and(eq(t.owStepAttempts.namespaceId, ns), eq(t.owStepAttempts.workflowRunId, runId)));
    await client.delete(t.owWorkflowRuns).where(and(eq(t.owWorkflowRuns.namespaceId, ns), eq(t.owWorkflowRuns.id, runId)));
    return true;
  }

  /**
   * Every non-terminal run (pending, running, sleeping), with the
   * `(name, version)` it was started under and its input. For the
   * retired-version sweep.
   */
  async *activeRuns(): AsyncGenerator<{ id: string; workflowName: string; version: string | null; input: unknown }> {
    for (const status of ["pending", "running", "sleeping"] as const) {
      let after: string | undefined;
      do {
        const page = await this.backend.listWorkflowRuns({ status, limit: 100, ...(after ? { after } : {}) });
        for (const r of page.data) yield { id: r.id, workflowName: r.workflowName, version: r.version, input: r.input };
        after = page.pagination.next ?? undefined;
      } while (after);
    }
  }

  /** Every step attempt of a run, oldest first. */
  async listSteps(runId: string): Promise<StepAttempt[]> {
    const out: StepAttempt[] = [];
    let after: string | undefined;
    do {
      const page = await this.backend.listStepAttempts({ workflowRunId: runId, limit: 1000, ...(after ? { after } : {}) });
      out.push(...page.data);
      after = page.pagination.next ?? undefined;
    } while (after);
    return out;
  }

  /** Start the polling worker and the cancel watcher (server mode). */
  async startWorker(): Promise<void> {
    await this.ensureWorker().start();
  }

  /** Claim what is due once, starting it in the background. Tests drive the engine with this. */
  async tick(): Promise<number> {
    return this.ensureWorker().tick();
  }

  /**
   * Stop the worker, waiting for in-flight runs. The cancel watcher keeps
   * running until they have drained, so a run cancelled during shutdown still
   * aborts instead of holding the shutdown open. The state DB stays open: it
   * belongs to the caller.
   */
  async stop(): Promise<void> {
    try {
      await this.worker?.stop();
    } finally {
      if (this.cancelWatch) clearInterval(this.cancelWatch);
      this.cancelWatch = undefined;
    }
    await this.backend.stop();
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = this.ow.newWorker({
        concurrency: this.opts.concurrency,
        leaseDurationMs: this.opts.leaseDurationMs,
        logger: this.owLog,
      });
      this.cancelWatch = setInterval(() => void this.checkCancelled(), this.opts.cancelPollMs ?? DEFAULT_CANCEL_POLL_MS);
      this.cancelWatch.unref();
    }
    return this.worker;
  }

  /** The port over one execution's OpenWorkflow step API. */
  private port(runId: string, step: OwStepApi, signal: AbortSignal): DurableStep {
    let history: Promise<StepAttempt[]> | undefined;
    return {
      run: <T>(name: string, fn: StepFn<T>, opts: { retry?: StepRetryPolicy; renamedFrom?: string }) =>
        step.run<T>({ name, retryPolicy: owRetryPolicy(opts.retry) }, async () => {
          if (opts.renamedFrom) {
            // Read once per execution: history only grows under this
            // execution's own steps, and a renamed step's old record predates it.
            history ??= this.listSteps(runId);
            const prior = recordedOutput(await history, opts.renamedFrom);
            if (prior) return prior.output as T;
          }
          // Checked before the body starts: a run cancelled between steps (or
          // during the history read above) must not begin a new side effect.
          if (signal.aborted) throw signal.reason as Error;
          try {
            return await raceAbort(fn({ signal }), signal);
          } catch (err) {
            // The one place a step fails into OpenWorkflow, which persists the
            // error's message and stack (a thrown string whole) on the attempt
            // row. A command's stderr/stdout often rides that message, so every
            // registered secret is masked here, before it is written.
            throw redactThrown(err);
          }
        }),
      waitForSignal: <T>(name: string, signalName: string, timeout?: string) =>
        step.waitForSignal<T>({ name, signal: signalName, ...(timeout ? { timeout: timeout as DurationString } : {}) }),
      sleep: (name: string, duration: string) => step.sleep(name, duration as DurationString),
    };
  }

  private track(runId: string, controller: AbortController): void {
    let set = this.active.get(runId);
    if (!set) this.active.set(runId, (set = new Set()));
    set.add(controller);
  }

  private untrack(runId: string, controller: AbortController): void {
    const set = this.active.get(runId);
    set?.delete(controller);
    if (set?.size === 0) this.active.delete(runId);
  }

  private abortLocal(runId: string): void {
    for (const c of this.active.get(runId) ?? []) if (!c.signal.aborted) c.abort(new StepCancelledError());
  }

  /** Abort executions whose run another process cancelled. */
  private async checkCancelled(): Promise<void> {
    for (const runId of [...this.active.keys()]) {
      try {
        const run = await this.backend.getWorkflowRun({ workflowRunId: runId });
        if (run?.status === "canceled") this.abortLocal(runId);
      } catch (err) {
        this.owLog.warn("cancel watcher could not read a run", err, { runId });
      }
    }
  }
}

export { isCancellation };
