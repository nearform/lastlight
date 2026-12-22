import crypto from "node:crypto";

/**
 * Short-lived, single-use random codes held in memory: the SSE stream tickets
 * and the login-handoff codes (OAuth return, CLI login). Each code carries a
 * value, answers {@link take} once, and is gone after `ttlMs` either way.
 *
 * In memory on purpose: a code lives for seconds and only between two requests
 * to this one process, so a restart simply means "sign in / reconnect again".
 */
export class OneTimeCodes<T> {
  private readonly codes = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
    /** A cap on codes outstanding at once; the oldest is dropped past it. */
    private readonly max = 10_000,
  ) {}

  /** Store `value` under a fresh random code and return the code. */
  issue(value: T): string {
    this.prune();
    while (this.codes.size >= this.max) {
      const oldest = this.codes.keys().next().value;
      if (oldest === undefined) break;
      this.codes.delete(oldest);
    }
    const code = crypto.randomBytes(32).toString("base64url");
    this.codes.set(code, { value, expiresAt: this.now() + this.ttlMs });
    return code;
  }

  /** The value stored under `code`, consuming it; undefined if unknown, used or expired. */
  take(code: string | undefined | null): T | undefined {
    if (!code) return undefined;
    const entry = this.codes.get(code);
    if (!entry) return undefined;
    this.codes.delete(code);
    return entry.expiresAt > this.now() ? entry.value : undefined;
  }

  private prune(): void {
    const now = this.now();
    for (const [code, entry] of this.codes) {
      if (entry.expiresAt <= now) this.codes.delete(code);
    }
  }
}

/** How long a stream ticket stays good: long enough to open the EventSource. */
export const STREAM_TICKET_TTL_MS = 60_000;
/** How long a login-handoff code stays good: one redirect and one POST. */
export const LOGIN_CODE_TTL_MS = 60_000;
