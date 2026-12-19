import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

/**
 * Shared ingress guards for the inbound webhook routes (`/webhooks/github`,
 * `/webhooks/slack*`, `/webhooks/jira`): a byte cap enforced while the body is
 * read — before it is buffered whole or hashed for the signature check — and a
 * bounded, time-limited cache of delivery keys already handled.
 */

/** GitHub's documented maximum webhook payload. */
export const GITHUB_WEBHOOK_MAX_BODY_BYTES = 25 * 1024 * 1024;
/** Slack and Jira deliveries are small; 1 MiB leaves ample headroom. */
export const SMALL_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

/**
 * The byte cap for a webhook route: `WEBHOOK_MAX_BODY_BYTES` when it is set to a
 * positive integer, else the route's default.
 */
export function webhookMaxBodyBytes(
  defaultBytes: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.WEBHOOK_MAX_BODY_BYTES?.trim();
  if (!raw) return defaultBytes;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : defaultBytes;
}

/**
 * Hono middleware that answers 413 once a request body passes `maxBytes`.
 * A declared Content-Length over the cap is refused before any byte is read;
 * a chunked body is counted as it streams and refused at the first chunk over.
 */
export function webhookBodyLimit(maxBytes: number): MiddlewareHandler {
  return bodyLimit({
    maxSize: maxBytes,
    onError: (c) => c.json({ error: "request body too large" }, 413),
  });
}

/**
 * Delivery keys seen within `ttlMs`, at most `maxEntries` of them (the oldest
 * is evicted first). In memory only: a restart clears it.
 */
export class ReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Record `key`; true when it was already recorded and hasn't expired. */
  checkAndMark(key: string): boolean {
    return this.checkAndMarkAny([key]);
  }

  /**
   * True when ANY of `keys` was recorded and hasn't expired (nothing is
   * recorded then); otherwise records every one of them and returns false.
   */
  checkAndMarkAny(keys: readonly string[]): boolean {
    const t = this.now();
    this.expire(t);
    if (keys.some((key) => this.seen.has(key))) return true;
    for (const key of keys) this.seen.set(key, t);
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value as string;
      this.seen.delete(oldest);
    }
    return false;
  }

  /** Forget `key`, so a redelivery of an unhandled delivery is handled. */
  forget(key: string): void {
    this.seen.delete(key);
  }

  get size(): number {
    return this.seen.size;
  }

  /** Insertion order is time order, so expired keys are at the front. */
  private expire(t: number): void {
    for (const [key, at] of this.seen) {
      if (t - at < this.ttlMs) break;
      this.seen.delete(key);
    }
  }
}
