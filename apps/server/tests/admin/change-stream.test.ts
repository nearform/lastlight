import { describe, it, expect, vi, afterEach } from "vitest";
import type { SSEStreamingApi } from "hono/streaming";
import { runChangeDrivenStream } from "#src/admin/change-stream.js";
import { ChangeSignal } from "#src/state/change-signal.js";

/**
 * The dashboard streams push on a state change instead of recomputing on a
 * 3 s timer. These pin the loop's contract with fake timers: a change reaches
 * the browser after the debounce (no tick needed), an idle stream gets only
 * heartbeats, and a slow safety refresh covers what no write announces.
 */
afterEach(() => vi.useRealTimers());

function fakeStream() {
  let abort: () => void = () => {};
  const stream = { onAbort: (fn: () => void) => { abort = fn; } } as unknown as SSEStreamingApi;
  return { stream, abort: () => abort() };
}

function harness(opts: { changes?: boolean } = {}) {
  vi.useFakeTimers();
  const signal = new ChangeSignal();
  const { stream, abort } = fakeStream();
  const refreshes: number[] = [];
  let heartbeats = 0;
  let dirty = true; // first refresh always sends
  const done = runChangeDrivenStream(stream, {
    subscribe: (l) => signal.subscribe(["executions"], l),
    refresh: async () => {
      refreshes.push(Date.now());
      const sent = dirty || !!opts.changes;
      dirty = false;
      return sent;
    },
    heartbeat: async () => { heartbeats++; },
    heartbeatMs: 25_000,
    safetyMs: 60_000,
    debounceMs: 250,
  });
  return {
    signal,
    refreshes,
    heartbeats: () => heartbeats,
    markDirty: () => { dirty = true; },
    stop: async () => { abort(); await vi.advanceTimersByTimeAsync(0); await done; },
    subscribers: () => (signal as unknown as { emitter: { listenerCount(t: string): number } }).emitter.listenerCount("executions"),
  };
}

describe("runChangeDrivenStream", () => {
  it("refreshes once on connect, then only when a change arrives", async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.refreshes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10_000); // well past the old 3 s tick
    expect(h.refreshes).toHaveLength(1);

    h.markDirty();
    h.signal.emit("executions");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.refreshes).toHaveLength(2);
    await h.stop();
  });

  it("coalesces a burst of writes into one refresh", async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 20; i++) h.signal.emit("executions");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.refreshes).toHaveLength(2);
    await h.stop();
  });

  it("does not let writes landing during the debounce cut it short", async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(0);
    h.signal.emit("executions");
    await vi.advanceTimersByTimeAsync(100);
    h.signal.emit("executions");
    await vi.advanceTimersByTimeAsync(100);
    h.signal.emit("executions");
    expect(h.refreshes).toHaveLength(1); // still settling
    await vi.advanceTimersByTimeAsync(100);
    expect(h.refreshes).toHaveLength(2); // one refresh for the whole burst
    await h.stop();
  });

  it("sends heartbeats while idle and re-checks on the safety interval", async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(h.heartbeats()).toBe(2);
    expect(h.refreshes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.refreshes).toHaveLength(2); // the 60 s safety refresh
    await h.stop();
  });

  it("unsubscribes when the client goes away", async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.subscribers()).toBe(1);
    await h.stop();
    expect(h.subscribers()).toBe(0);
  });
});
