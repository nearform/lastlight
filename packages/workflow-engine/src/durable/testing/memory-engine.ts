/**
 * An in-memory durable engine (#435, decisions 16 and 23).
 *
 * It implements the {@link DurableStep} port with the semantics OpenWorkflow
 * gives it — replay from the top, memoized step results, unbuffered signals,
 * per-step retry caps, cancellation through the step's `AbortSignal` — with
 * no database, no worker loop and a fake clock. Workflow unit tests run on it
 * in milliseconds, and it passes the same conformance suite as the
 * OpenWorkflow adapter (`./conformance.ts`).
 *
 * What it deliberately does not model: backoff delays (a retry runs at once),
 * leases and heartbeats, and more than one worker.
 */

import {
  isCancellation,
  parseDuration,
  StepCancelledError,
  type DurableStep,
  type Json,
  type StepFn,
  type StepRunOptions,
} from "../step.js";

export type RunStatus = "running" | "parked" | "completed" | "failed" | "cancelled" | "crashed";

export interface RunSnapshot {
  runId: string;
  status: RunStatus;
  /** The workflow function's return value, once `completed`. */
  output?: unknown;
  /** The failure, once `failed`. */
  error?: string;
  /** What a parked run waits on: signal names and sleep step names. */
  waitingOn: string[];
}

/** One executed (not replayed) step attempt, in order. */
export interface StepAttemptLog {
  name: string;
  kind: StepRunOptions["kind"] | "wait" | "sleep";
  attempt: number;
  outcome: "completed" | "failed" | "cancelled";
  error?: string;
}

/** Thrown by `replay()` when a run that already finished would execute a step again. */
export class ReplayDivergenceError extends Error {
  constructor(
    readonly runId: string,
    readonly stepName: string,
  ) {
    super(`replay of run "${runId}" executed step "${stepName}", which its recorded history does not have`);
    this.name = "ReplayDivergenceError";
  }
}

export type WorkflowFn = (step: DurableStep, run: { runId: string }) => Promise<unknown>;

interface Wait {
  name: string;
  kind: "signal" | "sleep";
  signal?: string;
  /** Fake-clock deadline (sleep end or signal timeout), or none. */
  at?: number;
}

interface Run {
  id: string;
  fn: WorkflowFn;
  status: RunStatus;
  output?: unknown;
  error?: string;
  history: Map<string, { value: unknown }>;
  failures: Map<string, number>;
  waits: Wait[];
  cancelRequested: boolean;
  controller: AbortController;
  crashAfter?: string;
  /** Set while `replay()` checks a finished run. */
  verifying: boolean;
}

interface Execution {
  failed?: { name: string; err: unknown; maximumAttempts: number };
  parked: boolean;
}

/** Control-flow sentinels. They unwind the workflow function; they are never a failure. */
class Park extends Error {
  constructor() {
    super("run parked");
    this.name = "DurablePark";
  }
}
class Crash extends Error {
  constructor(step: string) {
    super(`simulated crash after step "${step}"`);
    this.name = "DurableCrash";
  }
}

const clone = (v: unknown): unknown => (v === undefined ? null : (JSON.parse(JSON.stringify(v)) as unknown));
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class MemoryDurableEngine {
  private readonly runs = new Map<string, Run>();
  private clock: number;
  /** Every step attempt that executed, across runs, in order. */
  readonly attempts: Array<StepAttemptLog & { runId: string }> = [];

  constructor(opts: { now?: number } = {}) {
    this.clock = opts.now ?? Date.UTC(2026, 0, 1);
  }

  /** The fake clock (ms). `elapse` moves it. */
  now(): number {
    return this.clock;
  }

  /** Start a run and drive it until it parks or finishes. */
  async start(runId: string, fn: WorkflowFn, opts: { crashAfter?: string } = {}): Promise<RunSnapshot> {
    if (this.runs.has(runId)) throw new Error(`run "${runId}" already exists`);
    const run: Run = {
      id: runId,
      fn,
      status: "running",
      history: new Map(),
      failures: new Map(),
      waits: [],
      cancelRequested: false,
      controller: new AbortController(),
      crashAfter: opts.crashAfter,
      verifying: false,
    };
    this.runs.set(runId, run);
    return this.drive(run);
  }

  snapshot(runId: string): RunSnapshot {
    const run = this.get(runId);
    return {
      runId,
      status: run.status,
      output: run.output,
      error: run.error,
      waitingOn: run.waits.map((w) => w.signal ?? w.name),
    };
  }

  /** The recorded value of a completed step (or `undefined`). */
  recorded(runId: string, stepName: string): unknown {
    return this.get(runId).history.get(stepName)?.value;
  }

  /** Step names with a recorded result, in the order they were recorded. */
  history(runId: string): string[] {
    return [...this.get(runId).history.keys()];
  }

  /**
   * Deliver `data` to every parked run waiting on `signal`, then drive each.
   * Signals are NOT buffered: with no waiter, the signal is lost.
   */
  async signal(signal: string, data: Json = null): Promise<{ delivered: string[] }> {
    const delivered: string[] = [];
    for (const run of this.runs.values()) {
      if (run.status !== "parked") continue;
      const wait = run.waits.find((w) => w.kind === "signal" && w.signal === signal);
      if (!wait) continue;
      run.history.set(wait.name, { value: { data: clone(data) } });
      delivered.push(run.id);
    }
    for (const id of delivered) await this.drive(this.get(id));
    return { delivered };
  }

  /** Move the fake clock: due sleeps complete, expired signal waits resolve `null`. */
  async elapse(ms: number): Promise<void> {
    this.clock += ms;
    const due: Run[] = [];
    for (const run of this.runs.values()) {
      if (run.status !== "parked") continue;
      const expired = run.waits.filter((w) => w.at !== undefined && w.at <= this.clock);
      if (!expired.length) continue;
      // A due sleep completes; an expired signal wait resolves `null`. Both record null.
      for (const w of expired) run.history.set(w.name, { value: null });
      due.push(run);
    }
    for (const run of due) await this.drive(run);
  }

  /**
   * Cancel a run. A parked run ends `cancelled` at once; a running one has
   * its steps' signals aborted with {@link StepCancelledError}, and ends
   * `cancelled` (never retried) when the step settles.
   */
  async cancel(runId: string): Promise<RunSnapshot> {
    const run = this.get(runId);
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") return this.snapshot(runId);
    run.cancelRequested = true;
    run.controller.abort(new StepCancelledError());
    if (run.status !== "running") {
      run.status = "cancelled";
      run.waits = [];
    }
    return this.snapshot(runId);
  }

  /**
   * Re-execute a run from the top, as a worker would after a crash or a
   * redeploy. A crashed or running run resumes; a parked run replays to the
   * same park. A completed run is replayed to check determinism: if the
   * replay would execute any step, that throws {@link ReplayDivergenceError}
   * (any other error the replay throws propagates as well)
   * and the run's state is left unchanged. A failed or cancelled run is final
   * and is returned as is.
   */
  async replay(runId: string, fn?: WorkflowFn): Promise<RunSnapshot> {
    const run = this.get(runId);
    if (fn) run.fn = fn;
    if (run.status === "failed" || run.status === "cancelled") return this.snapshot(runId);
    if (run.status === "completed") {
      run.verifying = true;
      // Any throw is a failed check: a completed run's replay must reach the same
      // end, so a divergence or any other error propagates to the caller.
      try {
        await run.fn(this.portFor(run, new AbortController().signal), { runId });
      } finally {
        run.verifying = false;
      }
      return this.snapshot(runId);
    }
    run.status = "running";
    return this.drive(run);
  }

  private get(runId: string): Run {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`no run "${runId}"`);
    return run;
  }

  private async drive(run: Run): Promise<RunSnapshot> {
    for (;;) {
      if (run.cancelRequested) {
        run.status = "cancelled";
        return this.snapshot(run.id);
      }
      run.status = "running";
      run.waits = [];
      run.controller = new AbortController();
      const execution: Execution = { parked: false };
      this.current.set(run.id, execution);
      try {
        const output = await run.fn(this.portFor(run, run.controller.signal), { runId: run.id });
        if (execution.parked) throw new Park();
        if (execution.failed) throw execution.failed.err;
        if (run.cancelRequested) {
          // Cancelled while the last step settled: cancel wins over completion.
          run.status = "cancelled";
          run.waits = [];
          return this.snapshot(run.id);
        }
        run.status = "completed";
        run.output = clone(output);
        return this.snapshot(run.id);
      } catch (err) {
        if (err instanceof Crash) {
          run.status = "crashed";
          return this.snapshot(run.id);
        }
        // What the ENGINE saw decides the outcome, not what propagated: workflow
        // code may wrap or swallow errors, but a failed step is still failed.
        if (run.cancelRequested || isCancellation(execution.failed?.err ?? err)) {
          run.status = "cancelled";
          run.waits = [];
          return this.snapshot(run.id);
        }
        if (execution.failed) {
          const { name, maximumAttempts } = execution.failed;
          if ((run.failures.get(name) ?? 0) < maximumAttempts) continue; // retry: replay from the top
          run.status = "failed";
          run.error = `step "${name}" failed after ${maximumAttempts} attempt(s): ${message(execution.failed.err)}`;
          run.waits = [];
          return this.snapshot(run.id);
        }
        if (execution.parked || err instanceof Park) {
          run.status = "parked";
          return this.snapshot(run.id);
        }
        run.status = "failed";
        run.error = message(err);
        run.waits = [];
        return this.snapshot(run.id);
      } finally {
        this.current.delete(run.id);
      }
    }
  }

  /** Per-run state of the execution in progress: what the engine itself saw. */
  private readonly current = new Map<string, Execution>();

  private portFor(run: Run, signal: AbortSignal): DurableStep {
    const engine = this;
    const exec = () => this.current.get(run.id);
    const recordedValue = (name: string, renamedFrom?: string) =>
      run.history.get(name) ?? (renamedFrom !== undefined ? run.history.get(renamedFrom) : undefined);
    const diverge = (name: string): never => {
      throw new ReplayDivergenceError(run.id, name);
    };
    const park = (wait: Wait): never => {
      run.waits.push(wait);
      const e = exec();
      if (e) e.parked = true;
      throw new Park();
    };
    return {
      async run<T>(name: string, fn: StepFn<T>, opts: StepRunOptions): Promise<T> {
        const hit = recordedValue(name, opts.renamedFrom);
        if (hit) return clone(hit.value) as T;
        if (run.verifying) return diverge(name);
        if (run.cancelRequested || signal.aborted) throw new StepCancelledError(name);
        const attempt = (run.failures.get(name) ?? 0) + 1;
        try {
          const value = clone(await fn({ signal }));
          run.history.set(name, { value });
          engine.attempts.push({ runId: run.id, name, kind: opts.kind, attempt, outcome: "completed" });
        } catch (err) {
          const cancelled = isCancellation(err) || (signal.aborted && isCancellation(signal.reason));
          run.failures.set(name, attempt);
          engine.attempts.push({
            runId: run.id,
            name,
            kind: opts.kind,
            attempt,
            outcome: cancelled ? "cancelled" : "failed",
            error: message(err),
          });
          const e = exec();
          if (e && !e.failed) e.failed = { name, err, maximumAttempts: opts.retry?.maximumAttempts ?? 1 };
          throw err;
        }
        if (run.crashAfter === name) {
          run.crashAfter = undefined;
          throw new Crash(name);
        }
        return clone(run.history.get(name)!.value) as T;
      },

      async waitForSignal<T>(name: string, signalName: string, timeout?: string) {
        const hit = run.history.get(name);
        if (hit) return clone(hit.value) as { data: T } | null;
        if (run.verifying) return diverge(name);
        return park({
          name,
          kind: "signal",
          signal: signalName,
          at: timeout ? engine.clock + parseDuration(timeout) : undefined,
        });
      },

      async sleep(name: string, duration: string) {
        if (run.history.has(name)) return;
        if (run.verifying) return diverge(name);
        park({ name, kind: "sleep", at: engine.clock + parseDuration(duration) });
      },
    };
  }
}
