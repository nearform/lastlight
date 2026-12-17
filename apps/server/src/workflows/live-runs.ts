/**
 * Which workflow runs are executing IN THIS PROCESS right now.
 *
 * The run row's `status` says what a run is supposed to be doing; this says
 * whether its runner is actually still going. They disagree in exactly the
 * window that matters for a shared workspace: a run flipped to `cancelled`
 * keeps executing its current step until the sandbox turn has been killed, and a run whose row the run lock failed to see (the stale-read bug
 * behind nearform/skillspro#2008) is `running` in memory whatever a read says.
 *
 * Two readers:
 * - `prePopulateWorkspace` refuses to reset a per-target workspace whose
 *   marker names a run that is still live here — the second run fails cleanly
 *   instead of `git clean`-ing the first run's `.lastlight/` out from under it.
 * - a superseding review waits for the run it cancelled to stop before it
 *   provisions the same workspace.
 *
 * Process-local on purpose: the harness is one process, and the durable
 * engine's worker runs inside it. `DurableRuntime` (`durable/runtime.ts`)
 * registers a run for each execution and for each step body until that body
 * settles: on a cancel the engine abandons a step at once (it races the body
 * against the abort) while the sandbox turn is still being killed, and the
 * run must read as live until it has really stopped. A parked run is not live.
 */

interface LiveEntry {
  holders: number;
  done: Promise<void>;
  resolve: () => void;
}

const live = new Map<string, LiveEntry>();

/**
 * Mark `runId` live until the returned release is called. Re-entrant for the
 * same id: registrations are COUNTED, so the run stays live until every holder
 * has released, in any order (issue #488). Each release is idempotent.
 */
export function markRunLive(runId: string): () => void {
  let entry = live.get(runId);
  if (!entry) {
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    entry = { holders: 0, done, resolve };
    live.set(runId, entry);
  }
  entry.holders += 1;
  const held = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.holders -= 1;
    if (held.holders === 0) {
      held.resolve();
      if (live.get(runId) === held) live.delete(runId);
    }
  };
}

/** Is `runId`'s runner still executing in this process? */
export function isRunLive(runId: string): boolean {
  return live.has(runId);
}

/**
 * Resolve once `runId` is no longer live (every registration released), or
 * after `timeoutMs`. `true` when it stopped, `false` on timeout. A run that is
 * not live resolves `true` at once. With no `timeoutMs` it waits for the stop
 * however long that takes (never `Infinity`: `setTimeout` clamps it to ~1 ms).
 */
export async function waitForRunToStop(runId: string, timeoutMs?: number): Promise<boolean> {
  const done = live.get(runId)?.done;
  if (!done) return true;
  if (timeoutMs === undefined) {
    await done;
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([done.then(() => true as const), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Tests only. */
export function __resetLiveRunsForTest(): void {
  live.clear();
}
