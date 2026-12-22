/**
 * Drive a dashboard SSE stream from change signals instead of a timer.
 *
 * The session list and the board used to recompute every 3 s per open tab,
 * changed or not. This loop recomputes when the state layer says something it
 * cares about was written (`StateDb.changes`, see `state/change-signal.ts`),
 * coalescing a burst of writes into one refresh. Two slow timers remain, both
 * deliberate:
 *
 * - a heartbeat, because a reverse proxy closes an idle stream — a board can
 *   sit unchanged for hours;
 * - a safety refresh, for what no write announces: a sandbox container dying
 *   (it flips a session's `live`), or a second process writing the database.
 */
import type { SSEStreamingApi } from "hono/streaming";

/** Heartbeat interval — matches the board's, well under common idle timeouts. */
export const STREAM_HEARTBEAT_MS = 25_000;
/** Safety refresh for changes no write announces. */
export const STREAM_SAFETY_REFRESH_MS = 60_000;
/** How long to let a burst of writes settle into one refresh. */
export const STREAM_DEBOUNCE_MS = 250;

export interface ChangeDrivenStreamOpts {
  /** Register a change listener; returns the unsubscribe. */
  subscribe: (listener: () => void) => () => void;
  /** Recompute and send if different; resolves true when a frame went out. */
  refresh: () => Promise<boolean>;
  /** Keep the connection alive when nothing has been sent for a while. */
  heartbeat: () => Promise<void>;
  heartbeatMs?: number;
  safetyMs?: number;
  debounceMs?: number;
}

export async function runChangeDrivenStream(
  stream: SSEStreamingApi,
  opts: ChangeDrivenStreamOpts,
): Promise<void> {
  const heartbeatMs = opts.heartbeatMs ?? STREAM_HEARTBEAT_MS;
  const safetyMs = opts.safetyMs ?? STREAM_SAFETY_REFRESH_MS;
  const debounceMs = opts.debounceMs ?? STREAM_DEBOUNCE_MS;

  let stopped = false;
  let changed = false;
  // The pending sleep's early-exit. A change ends only an IDLE sleep; the
  // debounce sleep ignores changes (so a burst settles into one refresh) and
  // is cut short only by the client going away.
  let wake: (() => void) | null = null;
  let wakeOnChange = false;

  const unsubscribe = opts.subscribe(() => {
    changed = true;
    if (wakeOnChange) wake?.();
  });
  stream.onAbort(() => {
    stopped = true;
    wake?.();
  });
  // An abort before this subscribed (the session ended while the handler set
  // up) has already run its subscribers.
  if (stream.aborted) stopped = true;

  const sleep = (ms: number, onChange: boolean) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, Math.max(0, ms));
      function done() {
        clearTimeout(timer);
        wake = null;
        wakeOnChange = false;
        resolve();
      }
      wake = done;
      wakeOnChange = onChange;
    });

  try {
    let lastFrame = Date.now();
    let lastRefresh = Date.now();
    if (await opts.refresh()) lastFrame = Date.now();

    while (!stopped) {
      if (!changed) {
        const now = Date.now();
        await sleep(Math.min(lastFrame + heartbeatMs, lastRefresh + safetyMs) - now, true);
      }
      if (stopped) break;

      if (changed) {
        // Let the rest of the burst land, then read once.
        await sleep(debounceMs, false);
        if (stopped) break;
        changed = false;
        lastRefresh = Date.now();
        if (await opts.refresh()) lastFrame = Date.now();
      } else if (Date.now() >= lastRefresh + safetyMs) {
        lastRefresh = Date.now();
        if (await opts.refresh()) lastFrame = Date.now();
      }

      if (!stopped && Date.now() >= lastFrame + heartbeatMs) {
        await opts.heartbeat();
        lastFrame = Date.now();
      }
    }
  } finally {
    unsubscribe();
  }
}
