/**
 * The step middleware chain (#435, decision 22).
 *
 * Cross-cutting concerns — retries, timeouts, the blob codec, redaction, the
 * executions projection, OTel spans, cost — are each one middleware, registered
 * once and tested once. A middleware decorates the {@link DurableStep} port:
 * it gets the next port down and returns a port of the same shape, so it can
 * act on both sides of the engine's memoization:
 *
 * - INSIDE the step body (wrap `fn`): runs only when the step really executes,
 *   never on replay. Projection, spans, cost, the codec's encode, redaction.
 * - OUTSIDE it (around `next.run`): runs on every execution, replay included.
 *   The codec's decode, which turns a recorded ref back into the value.
 *
 * This package ships the two engine-level middlewares (retry defaults and
 * timeouts). Core registers the rest (`apps/server/src/workflows/durable/`).
 */

import type { DurableStep, StepFn, StepKind, StepRetryPolicy, StepRunOptions } from "./step.js";
import { StepTimeoutError } from "./step.js";

export type StepMiddleware = (next: DurableStep) => DurableStep;

/**
 * Apply `middlewares` over `base`. The FIRST middleware is the OUTERMOST: it
 * sees a call first and its result last. Register redaction before the codec,
 * so the codec only ever writes redacted values.
 */
export function composeMiddleware(base: DurableStep, middlewares: readonly StepMiddleware[]): DurableStep {
  return middlewares.reduceRight<DurableStep>((next, mw) => mw(next), base);
}

/** A middleware that only touches `run` — the common case. */
export function runMiddleware(
  wrap: <T>(name: string, fn: StepFn<T>, opts: StepRunOptions, next: DurableStep) => Promise<T>,
): StepMiddleware {
  return (next) => ({
    run: (name, fn, opts) => wrap(name, fn, opts, next),
    waitForSignal: (name, signal, timeout) => next.waitForSignal(name, signal, timeout),
    sleep: (name, duration) => next.sleep(name, duration),
  });
}

// ── Retries ──────────────────────────────────────────────────────────────────

/**
 * Per-kind retry caps. An agent turn is the expensive one: two attempts. A
 * command, a TS step (GitHub calls) or a notification is cheap and usually a
 * transient failure: three. OpenWorkflow's own default is ten attempts
 * (1s → 100s), which for an agent turn is ten model bills — so every step
 * carries an explicit cap.
 */
export const DEFAULT_RETRY: Readonly<Record<StepKind, StepRetryPolicy>> = {
  agent: { maximumAttempts: 2, initialInterval: "5s", backoffCoefficient: 2, maximumInterval: "60s" },
  bash: { maximumAttempts: 3, initialInterval: "2s", backoffCoefficient: 2, maximumInterval: "30s" },
  step: { maximumAttempts: 3, initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "30s" },
  notify: { maximumAttempts: 3, initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "30s" },
  gate: { maximumAttempts: 3, initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "30s" },
};

/**
 * Fill each step's retry policy: the call's own fields win, then `overrides`
 * for its kind, then {@link DEFAULT_RETRY}.
 */
export function retryDefaults(overrides: Partial<Record<StepKind, StepRetryPolicy>> = {}): StepMiddleware {
  return runMiddleware((name, fn, opts, next) =>
    next.run(name, fn, { ...opts, retry: { ...DEFAULT_RETRY[opts.kind], ...overrides[opts.kind], ...opts.retry } }),
  );
}

// ── Timeouts ─────────────────────────────────────────────────────────────────

/**
 * Per-kind attempt timeouts (carried over from the retired YAML engine's
 * phase timeouts). `undefined`
 * means no timeout: an agent turn and a command already carry their own
 * `timeoutSeconds` down to the sandbox, so the durable timeout for them is set
 * per call (`ctx.agent(..., { timeoutSeconds })` passes it here as well).
 */
export const DEFAULT_TIMEOUT_MS: Readonly<Record<StepKind, number | undefined>> = {
  agent: undefined,
  bash: undefined,
  step: 10 * 60_000,
  notify: 60_000,
  gate: 60_000,
};

/**
 * Abort an attempt that outlives its timeout: the call's `timeoutMs`, else
 * `overrides` for its kind, else {@link DEFAULT_TIMEOUT_MS}.
 *
 * The step's signal is aborted with a {@link StepTimeoutError}, and the attempt
 * rejects with it at once, even if the body ignores the signal — the run must
 * not hang on a body that never returns. The normal retry policy then applies.
 * A body that ignores the signal keeps running in the background, which is
 * what the `abort-signal` lint rule exists to prevent.
 */
export function timeouts(overrides: Partial<Record<StepKind, number>> = {}): StepMiddleware {
  return runMiddleware((name, fn, opts, next) => {
    const ms = opts.timeoutMs ?? overrides[opts.kind] ?? DEFAULT_TIMEOUT_MS[opts.kind];
    if (ms === undefined || ms <= 0) return next.run(name, fn, opts);
    return next.run(
      name,
      (env) => {
        const ac = new AbortController();
        const timeoutError = new StepTimeoutError(name, ms);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onParentAbort = () => {};
        // Settles on whichever comes first: the timer, or the parent's abort. The
        // parent's reason wins over the timer's, so a cancelled step surfaces as a
        // cancellation (never retried) even when its body ignores the signal.
        const stopped = new Promise<never>((_, reject) => {
          onParentAbort = () => {
            ac.abort(env.signal.reason);
            reject(env.signal.reason);
          };
          if (env.signal.aborted) return onParentAbort();
          env.signal.addEventListener("abort", onParentAbort, { once: true });
          timer = setTimeout(() => {
            ac.abort(timeoutError);
            reject(timeoutError);
          }, ms);
        });
        return Promise.race([fn({ ...env, signal: ac.signal }), stopped]).finally(() => {
          clearTimeout(timer);
          env.signal.removeEventListener("abort", onParentAbort);
        });
      },
      opts,
    );
  });
}
