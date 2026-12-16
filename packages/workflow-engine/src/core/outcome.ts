/**
 * Execution-outcome classifiers — whether a failed agent result was a manual
 * termination, and whether it was *soft* (recoverable) or *hard*. Pure, and
 * shared by the durable step context / `iterate` and the (legacy) YAML phase
 * executor, so their recovery logic keys off one definition.
 */
import type { ExecutionResult } from "./types.js";

/** Check if an error was caused by manual termination (OOM/cancel/kill). */
export function isTerminated(error?: string): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return (
    lower.includes("terminated") ||
    lower.includes("killed") ||
    lower.includes("exit undefined") ||
    (lower.includes("container") && lower.includes("not running"))
  );
}

/**
 * Classify an execution outcome as *soft* — a clean exit that produced no
 * usable output — versus *hard* (a real crash). Generic and phase-agnostic:
 * it reads only the result fields, with no notion of reviewer/socratic. Both
 * the reviewer loop and the generic loop consume it so their recovery logic
 * stays in lockstep. A soft outcome is recoverable (retry / trust an on-disk
 * artifact / advance); a hard one — terminated, fatal, tool error, non-zero
 * exit — is not. See `mapStopReason` in the executors for the stop-reason
 * vocabulary this keys off (`unknown` / `error_truncated` are the soft ones).
 */
export function isSoftOutcome(
  r: Pick<ExecutionResult, "success" | "error" | "stopReason">,
): boolean {
  if (r.success) return true;
  if (isTerminated(r.error)) return false;
  return r.stopReason === "unknown" || r.stopReason === "error_truncated";
}
