import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

/**
 * Shared ingress guards for the inbound webhook routes (`/webhooks/github`,
 * `/webhooks/slack*`, `/webhooks/jira`): a byte cap enforced while the body is
 * read — before it is buffered whole or hashed for the signature check — and a
 * bounded, time-limited cache of delivery keys already handled. The GitHub
 * route, whose cap is 25 MiB, also reads at most a few bodies at once and each
 * within a deadline ({@link InflightLimit}, {@link readWebhookBody}).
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
 * How many unauthenticated webhook bodies may be read at once. Each may be up
 * to the route's byte cap, so this bounds what is held in memory before any
 * signature is checked; GitHub's deliveries are read in milliseconds, so the
 * limit is reached only by a flood.
 */
export const WEBHOOK_MAX_INFLIGHT_BODIES = 16;
/**
 * How long reading one webhook body may take. GitHub gives up on a delivery
 * after 10 s, so a body still arriving after this is not GitHub's.
 */
export const WEBHOOK_BODY_READ_DEADLINE_MS = 15_000;

/**
 * The in-flight body limit: `WEBHOOK_MAX_INFLIGHT_BODIES` (env) when it is a
 * positive integer, else `defaultMax`.
 */
export function webhookMaxInflightBodies(defaultMax: number = WEBHOOK_MAX_INFLIGHT_BODIES, env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.WEBHOOK_MAX_INFLIGHT_BODIES?.trim() || NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : defaultMax;
}

/** A counting semaphore that refuses rather than waits. */
export class InflightLimit {
  private inflight = 0;

  constructor(private readonly max: number) {}

  /** A release function (idempotent), or undefined when `max` are in flight. */
  tryAcquire(): (() => void) | undefined {
    if (this.inflight >= this.max) return undefined;
    this.inflight++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inflight--;
    };
  }
}

export type WebhookBodyRead = { ok: true; body: string } | { ok: false; status: 408 | 413 };

/**
 * Read a request body as UTF-8, at most `maxBytes` of it and within
 * `deadlineMs`. A declared Content-Length over the cap is refused before any
 * byte is read; a streamed body at the first chunk over it (413). A body not
 * finished by the deadline is abandoned (408). Either way the stream is
 * cancelled, so nothing more is buffered.
 */
export async function readWebhookBody(req: Request, opts: { maxBytes: number; deadlineMs: number }): Promise<WebhookBodyRead> {
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > opts.maxBytes) return { ok: false, status: 413 };
  const body = req.body;
  if (!body) return { ok: true, body: "" };
  const reader = body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {});
  }, opts.deadlineMs);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return { ok: false, status: 408 };
      if (done) break;
      bytes += value.byteLength;
      if (bytes > opts.maxBytes) {
        reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, body: Buffer.concat(chunks).toString("utf8") };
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
