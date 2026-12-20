import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

/**
 * Shared ingress guards for the inbound webhook routes (`/webhooks/github`,
 * `/webhooks/slack*`, `/webhooks/jira`): a byte cap enforced while the body is
 * read — before it is buffered whole or hashed for the signature check — and a
 * bounded, time-limited cache of delivery keys already handled. The GitHub
 * route, whose cap is 25 MiB, also buffers a bounded number of unverified
 * bytes across all its deliveries and reads each body within a deadline
 * ({@link ByteBudget}, {@link readWebhookBody}).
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
 * How many bytes of unauthenticated webhook bodies may be buffered at once,
 * across every GitHub delivery whose signature is not yet checked. Bytes are
 * charged as they arrive, so a slow client holds only what it has sent; a
 * delivery is refused (503) when its next chunk, or its declared length, would
 * pass the budget. Must be at least the per-body cap for a full-size delivery
 * to be readable.
 */
export const WEBHOOK_UNVERIFIED_BODY_BUDGET_BYTES = 64 * 1024 * 1024;
/**
 * How long reading one webhook body may take. GitHub gives up on a delivery
 * after 10 s, so a body still arriving after this is not GitHub's.
 */
export const WEBHOOK_BODY_READ_DEADLINE_MS = 15_000;

/**
 * The unverified-body byte budget: `WEBHOOK_UNVERIFIED_BODY_BUDGET_BYTES` (env)
 * when it is a positive integer, else `defaultBytes`.
 */
export function webhookUnverifiedBodyBudgetBytes(
  defaultBytes: number = WEBHOOK_UNVERIFIED_BODY_BUDGET_BYTES,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const n = Number(env.WEBHOOK_UNVERIFIED_BODY_BUDGET_BYTES?.trim() || NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : defaultBytes;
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

/** One reader's share of a {@link ByteBudget}. */
export interface ByteLease {
  /** Charge `n` more bytes; false (nothing charged) when that would pass the budget. */
  charge(n: number): boolean;
  /** True when `n` more bytes would fit right now (nothing is charged). */
  fits(n: number): boolean;
  /** Give back every byte this lease charged (idempotent). */
  release(): void;
}

/** A shared byte budget that refuses rather than waits. */
export class ByteBudget {
  private used = 0;

  constructor(readonly max: number) {}

  get inUse(): number {
    return this.used;
  }

  lease(): ByteLease {
    let held = 0;
    let released = false;
    return {
      fits: (n) => !released && this.used + n <= this.max,
      charge: (n) => {
        if (released || this.used + n > this.max) return false;
        this.used += n;
        held += n;
        return true;
      },
      release: () => {
        if (released) return;
        released = true;
        this.used -= held;
        held = 0;
      },
    };
  }
}

export type WebhookBodyRead = { ok: true; body: string } | { ok: false; status: 400 | 408 | 413 | 503 };

/**
 * Read a request body as UTF-8, at most `maxBytes` of it and within
 * `deadlineMs`. A declared Content-Length over the cap is refused before any
 * byte is read; a streamed body at the first chunk over it (413). A body not
 * finished by the deadline is abandoned (408); one whose stream fails (the
 * client went away) is answered 400. With a `lease`, every chunk is charged to
 * it as it arrives, and the read is refused (503) when a chunk — or, up front,
 * the declared Content-Length — would pass the shared budget. Whenever the read
 * is refused the stream is cancelled, so nothing more is buffered. The caller
 * releases the lease once it is done with the body.
 */
export async function readWebhookBody(
  req: Request,
  opts: { maxBytes: number; deadlineMs: number; lease?: ByteLease },
): Promise<WebhookBodyRead> {
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > opts.maxBytes) return { ok: false, status: 413 };
  if (opts.lease && Number.isFinite(declared) && declared > 0 && !opts.lease.fits(declared)) return { ok: false, status: 503 };
  const body = req.body;
  if (!body) return { ok: true, body: "" };
  const reader = body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {});
  }, opts.deadlineMs);
  const refuse = (status: 413 | 503): WebhookBodyRead => {
    reader.cancel().catch(() => {});
    return { ok: false, status };
  };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch {
        return timedOut ? { ok: false, status: 408 } : { ok: false, status: 400 };
      }
      const { done, value } = next;
      if (timedOut) return { ok: false, status: 408 };
      if (done) break;
      bytes += value.byteLength;
      if (bytes > opts.maxBytes) return refuse(413);
      if (opts.lease && !opts.lease.charge(value.byteLength)) return refuse(503);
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
