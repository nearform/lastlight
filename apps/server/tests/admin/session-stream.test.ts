/**
 * A long-lived stream is bound to the session that opened it: it ends when the
 * session stops verifying (expiry, ceiling, a lapsed method) on the periodic
 * re-check, or at once on revoke-all.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindStreamToSession, STREAM_SESSION_RECHECK_MS } from "#src/admin/session-stream.js";
import type { SessionWatch } from "#src/admin/auth.js";

function fakeStream() {
  const subscribers: Array<() => void> = [];
  const stream = {
    aborted: false,
    onAbort: (fn: () => void) => void subscribers.push(fn),
    abort: vi.fn(() => {
      if (stream.aborted) return;
      stream.aborted = true;
      for (const s of subscribers) s();
    }),
  };
  return stream;
}

function watch(valid: { now: boolean }) {
  const listeners = new Set<() => void>();
  const w: SessionWatch = {
    stillValid: () => valid.now,
    onRevoke: (l) => (listeners.add(l), () => void listeners.delete(l)),
  };
  return { w, revoke: () => listeners.forEach((l) => l()), listeners };
}

afterEach(() => vi.useRealTimers());

describe("bindStreamToSession", () => {
  it("ends the stream on the first re-check after the session stops verifying", () => {
    vi.useFakeTimers();
    const stream = fakeStream();
    const valid = { now: true };
    bindStreamToSession(stream, watch(valid).w);
    vi.advanceTimersByTime(STREAM_SESSION_RECHECK_MS);
    expect(stream.abort).not.toHaveBeenCalled();
    valid.now = false; // the token expired
    vi.advanceTimersByTime(STREAM_SESSION_RECHECK_MS);
    expect(stream.abort).toHaveBeenCalledTimes(1);
  });

  it("checks at once on revoke-all, and lets go of its listener when the stream ends", () => {
    vi.useFakeTimers();
    const stream = fakeStream();
    const valid = { now: true };
    const { w, revoke, listeners } = watch(valid);
    bindStreamToSession(stream, w);
    expect(listeners.size).toBe(1);
    valid.now = false;
    revoke();
    expect(stream.abort).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does nothing without a session (auth disabled)", () => {
    vi.useFakeTimers();
    const stream = fakeStream();
    bindStreamToSession(stream, undefined);
    expect(vi.getTimerCount()).toBe(0);
  });
});
