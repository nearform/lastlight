/**
 * The `DurableStep` port: the only way workflow code reaches a durable
 * execution engine (#435, decision 16).
 *
 * A workflow function is re-invoked from the top after a crash, a park or a
 * retry. Every `run` / `waitForSignal` / `sleep` whose name already completed
 * returns its recorded result instead of executing again. Names are the memo
 * key, so they MUST be unique and deterministic within one run: never derive
 * one from `Date.now()`, randomness or iteration order of a concurrent branch.
 *
 * Engine-pure. The concrete engine (OpenWorkflow, behind
 * `apps/server/src/workflows/durable/engine/`) and the in-memory engine
 * (`./testing`) both implement this port, and both pass the same conformance
 * suite (`./testing/conformance.ts`).
 */

/** JSON-serialisable value. Step results are recorded as JSON, so they must be plain data. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/**
 * What a kernel method a step belongs to. Middleware reads it to pick per-kind
 * policy (retries, timeouts) and to decide what to project or record.
 *
 * - `step`: a plain TS step (`ctx.step`).
 * - `agent` / `bash`: an agent turn or a command (`ctx.agent`, `ctx.bash`).
 * - `notify`: a progress message (`ctx.notify`).
 * - `gate`: the bookkeeping step in front of a park (`ctx.approval`'s request,
 *   `ctx.admit`'s park).
 */
export type StepKind = "step" | "agent" | "bash" | "notify" | "gate";

/**
 * How often a THROWING step is attempted before the run fails. A throw is an
 * infra failure (provisioning, a dropped connection). An agent that merely did
 * badly returns `success: false` and is never retried by this.
 *
 * A retry is not a loop inside the step: the engine records the failed
 * attempt, reschedules the run after the backoff, and the workflow function
 * replays from the top. Completed steps come back from storage and only the
 * failed one runs again.
 */
export interface StepRetryPolicy {
  /** Total attempts, including the first. `1` = never retry. */
  maximumAttempts?: number;
  /** Delay before the first retry, e.g. "5s". */
  initialInterval?: string;
  backoffCoefficient?: number;
  maximumInterval?: string;
}

export interface StepRunOptions {
  kind: StepKind;
  retry?: StepRetryPolicy;
  /**
   * Abort the attempt after this long. Applied by the timeout middleware
   * (`./middleware.ts`); a timeout fails the attempt, then the retry policy
   * applies as for any other failure.
   */
  timeoutMs?: number;
  /**
   * A previous name of this step (decision 21's escape hatch). When the step
   * has no recorded result under `name` but has one under `renamedFrom`, the
   * engine returns that result instead of executing. A rename then needs no
   * version bump.
   */
  renamedFrom?: string;
}

/** What the engine hands a step body. */
export interface StepEnv {
  /**
   * Aborted when the run is cancelled ({@link StepCancelledError} as the
   * reason) or the attempt times out ({@link StepTimeoutError}). A step that
   * can run for long must pass it on (to `fetch`, a child process, an agent
   * session) — the durable lint rule `abort-signal` flags one that doesn't.
   */
  signal: AbortSignal;
}

export type StepFn<T> = (env: StepEnv) => Promise<T>;

export interface DurableStep {
  /** Run `fn` once per run; on replay return its recorded output. */
  run<T>(name: string, fn: StepFn<T>, opts: StepRunOptions): Promise<T>;
  /**
   * Park the run until `signal` is delivered, or until `timeout` elapses
   * (→ `null`). The process may exit while parked; the run resumes on any
   * worker. Signals are NOT buffered: one sent while nothing waits is lost,
   * which is why every park checks its own source of truth first.
   */
  waitForSignal<T>(name: string, signal: string, timeout?: string): Promise<{ data: T } | null>;
  /** Park the run for `duration` (e.g. "10m", "3d"). */
  sleep(name: string, duration: string): Promise<void>;
}

// ── Signals ──────────────────────────────────────────────────────────────────
//
// Signal names are global in the engine, so they are scoped to the run that
// waits on them. Core computes the same names when it delivers a wake.

export function approvalSignal(runId: string, gate: string): string {
  return `lastlight:approval:${runId}:${gate}`;
}

export function admitSignal(runId: string, key: string): string {
  return `lastlight:admit:${runId}:${key}`;
}

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * Thrown when one execution of a workflow function names two steps the same.
 * Names are the memo key: a repeated name would either replay the wrong
 * output or (OpenWorkflow's behaviour) be silently renamed `name:1`, whose
 * index then depends on call ORDER, and concurrent branches have no
 * deterministic order. Both are replay bugs, so the name is refused.
 */
export class DuplicateStepNameError extends Error {
  constructor(readonly stepName: string) {
    super(
      `non-deterministic workflow: step name "${stepName}" was used twice in one execution. ` +
        `Every ctx.step/agent/bash/sleep/approval/admit name must be unique within a run ` +
        `(suffix it with the item id or iteration)`,
    );
    this.name = "DuplicateStepNameError";
  }
}

/** The abort reason when a run is cancelled. A cancelled step is never retried. */
export class StepCancelledError extends Error {
  constructor(readonly stepName?: string) {
    super(stepName ? `step "${stepName}" cancelled: the run was cancelled` : "the run was cancelled");
    this.name = "StepCancelledError";
  }
}

/** The abort reason, and the thrown error, when an attempt outlives its `timeoutMs`. */
export class StepTimeoutError extends Error {
  constructor(
    readonly stepName: string,
    readonly timeoutMs: number,
  ) {
    super(`step "${stepName}" timed out after ${timeoutMs}ms`);
    this.name = "StepTimeoutError";
  }
}

/**
 * True for a cancellation, however it surfaced. Engines must check this before
 * retrying: a cancelled step ends `cancelled`, not `failed`.
 */
export function isCancellation(err: unknown): boolean {
  return err instanceof StepCancelledError || (err instanceof Error && err.name === "StepCancelledError");
}

// ── The duplicate-name guard ─────────────────────────────────────────────────

/**
 * Wrap a {@link DurableStep} so every name — across `run`, `waitForSignal` and
 * `sleep`, which share one namespace in the engine — is claimed once per
 * execution. Build a fresh guard per execution: the function replays from the
 * top, so the same names are legitimately claimed again next time.
 */
export function guardStepNames(step: DurableStep): DurableStep {
  const seen = new Set<string>();
  const claim = (name: string) => {
    if (seen.has(name)) throw new DuplicateStepNameError(name);
    seen.add(name);
  };
  return {
    run: async (name, fn, opts) => {
      claim(name);
      return step.run(name, fn, opts);
    },
    waitForSignal: async (name, signal, timeout) => {
      claim(name);
      return step.waitForSignal(name, signal, timeout);
    },
    sleep: async (name, duration) => {
      claim(name);
      return step.sleep(name, duration);
    },
  };
}

// ── Durations ────────────────────────────────────────────────────────────────

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** Parse "500ms", "30s", "10m", "2h", "3d", "1w" to milliseconds. Throws on anything else. */
export function parseDuration(duration: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/.exec(duration.trim());
  if (!m) throw new Error(`invalid duration "${duration}" (expected e.g. "500ms", "30s", "10m", "2h", "3d")`);
  return Number(m[1]) * UNIT_MS[m[2]];
}
