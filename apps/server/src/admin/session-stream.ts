import type { Context } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import { logger } from "../logging/logger.js";
import { sessionWatchFromContext, type SessionWatch } from "./auth.js";

/**
 * Bind a dashboard SSE stream to the session that opened it.
 *
 * `authMiddleware` verifies a token once, when the request opens; a stream
 * then runs for as long as the client holds it. So every stream re-checks its
 * session: every {@link STREAM_SESSION_RECHECK_MS}, and at once on revoke-all
 * (the session epoch's `onBump`). The first check that fails aborts the stream,
 * which ends the response; the dashboard reconnects with a fresh ticket from its
 * refreshed session, or is sent to sign in.
 */

const log = logger("admin-stream");

/** How often an open stream re-verifies its session (expiry, ceiling, method). */
export const STREAM_SESSION_RECHECK_MS = 30_000;

/** The part of a stream {@link bindStreamToSession} drives. */
export interface AbortableStream {
  readonly aborted: boolean;
  abort(): void;
  onAbort(listener: () => void): void;
}

/**
 * Abort `stream` once `watch` stops verifying. Returns the cleanup, which also
 * runs on its own when the stream aborts. No watch (auth disabled) binds nothing.
 */
export function bindStreamToSession(
  stream: AbortableStream,
  watch: SessionWatch | undefined,
  intervalMs = STREAM_SESSION_RECHECK_MS,
): () => void {
  if (!watch) return () => {};
  let done = false;
  const check = () => {
    if (done || watch.stillValid()) return;
    cleanup();
    log.info("Closing a stream: its session is no longer valid");
    stream.abort();
  };
  const timer = setInterval(check, intervalMs);
  timer.unref?.();
  const offRevoke = watch.onRevoke(check);
  function cleanup() {
    if (done) return;
    done = true;
    clearInterval(timer);
    offRevoke();
  }
  stream.onAbort(cleanup);
  return cleanup;
}

/** `streamSSE`, bound to the request's session ({@link bindStreamToSession}). Every admin stream uses it. */
export function sessionBoundSSE(c: Context, cb: (stream: SSEStreamingApi) => Promise<void>): Response {
  const watch = sessionWatchFromContext(c);
  return streamSSE(c, async (stream) => {
    const cleanup = bindStreamToSession(stream, watch);
    try {
      await cb(stream);
    } finally {
      cleanup();
    }
  });
}
