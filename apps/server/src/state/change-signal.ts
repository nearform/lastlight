/**
 * "Something in this table changed" — the push half of the dashboard's live
 * streams.
 *
 * The session list and the board used to re-query every 3 s per open tab,
 * whether or not anything had happened. Instead each store that backs a live
 * view emits its topic after a write, and a stream re-reads only when it hears
 * one (see `admin/change-stream.ts`). The signal carries no payload on purpose:
 * a listener re-reads through the same query its route already uses, so this
 * can never become a side channel around per-caller visibility.
 *
 * In-process only. One agent process owns the database today, so a write and
 * the streams that care about it share this emitter. A deployment that runs
 * several replicas against one Postgres would need a cross-process transport
 * (LISTEN/NOTIFY); the streams' slow safety re-check keeps them correct, just
 * slower, until then.
 */
import { EventEmitter } from "node:events";

export type ChangeTopic = "executions" | "runs";

export class ChangeSignal {
  private readonly emitter = new EventEmitter();

  constructor() {
    // One listener per open dashboard stream; there is no meaningful cap.
    this.emitter.setMaxListeners(0);
  }

  emit(topic: ChangeTopic): void {
    this.emitter.emit(topic);
  }

  /** Listen on one or more topics; returns the unsubscribe. */
  subscribe(topics: readonly ChangeTopic[], listener: () => void): () => void {
    for (const t of topics) this.emitter.on(t, listener);
    return () => {
      for (const t of topics) this.emitter.off(t, listener);
    };
  }
}

/**
 * Wrap the named async methods of `target` so each emits `topic` once it
 * settles — success or failure, since a failed write may still have written.
 *
 * Done by name from ONE list per store rather than an emit at the bottom of
 * each method, so "which writes wake the dashboard" is readable in one place
 * and a new mutating method is one word to add.
 */
export function emitAfter<T extends object>(
  target: T,
  methods: readonly (keyof T & string)[],
  signal: ChangeSignal,
  topic: ChangeTopic,
): void {
  for (const name of methods) {
    const original = target[name] as unknown;
    if (typeof original !== "function") throw new Error(`emitAfter: ${name} is not a method`);
    const fn = original as (...args: unknown[]) => Promise<unknown>;
    (target as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      try {
        return await fn.apply(target, args);
      } finally {
        signal.emit(topic);
      }
    };
  }
}
