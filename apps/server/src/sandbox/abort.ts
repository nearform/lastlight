/**
 * Stopping a sandboxed agent turn or command early (#435, decision 24).
 *
 * A durable step carries an `AbortSignal` that fires when its run is cancelled
 * or the step times out. The engine settles the step at once either way (the
 * body is raced against the abort), so what the signal buys here is the
 * resources: the agent stops calling the model and the command's processes
 * die, instead of billing on until their own wall-clock budget ends.
 *
 * Each adapter wires the signal into the kill path its own timeout already
 * uses, so an abort is "a timeout now":
 *
 * - **docker / smol** kill the `exec` client. As with a timeout, a process the
 *   client started inside the container lives until the container is disposed
 *   (the end of the run's sandbox bracket, or the session's close).
 * - **kubernetes** deletes the turn's pod, which is the turn.
 * - **in-process** (gondolin / none) aborts the agentic-pi session, which kills
 *   a running tool call; a host command's process group is killed.
 *
 * The YAML engine never passes a signal, so none of this runs for it.
 */

/** Thrown by an adapter whose agent turn was stopped by its signal. */
export class SandboxAbortedError extends Error {
  constructor(what: string, reason?: unknown) {
    const why = reason instanceof Error ? reason.message : reason !== undefined ? String(reason) : "aborted";
    super(`${what} aborted: ${why}`);
    this.name = "SandboxAbortedError";
  }
}

/** The exit code an aborted command reports (128 + SIGINT, the shell's convention for an interrupt). */
export const ABORTED_EXIT_CODE = 130;

/**
 * Run `onAbort` once when `signal` aborts (at once when it already has).
 * Returns the cleanup that detaches the listener; call it when the work
 * settles on its own.
 */
export function whenAborted(signal: AbortSignal | undefined, onAbort: () => void): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}
