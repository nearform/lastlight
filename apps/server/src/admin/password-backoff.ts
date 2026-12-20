import { noopLogger, type LoggerPort } from "lastlight-workflow-engine";

/**
 * Backoff on failed admin password logins.
 *
 * One GLOBAL counter, not per address: the server usually sits behind a proxy,
 * so the client address is either the proxy's or a header the caller writes.
 * After {@link PASSWORD_BACKOFF.threshold} failures within
 * {@link PASSWORD_BACKOFF.windowMs}, password login is refused (429) for
 * {@link PASSWORD_BACKOFF.baseMs}; each further failure once that lapses
 * doubles the delay, up to {@link PASSWORD_BACKOFF.maxMs}. A success resets it,
 * and so does a quiet spell of `maxMs` after the last lock lapsed.
 *
 * Only password login uses it: GitHub and Slack sign-in and token refresh stay
 * available while it is engaged, so an operator with OAuth is never locked out.
 * In memory: a restart clears it.
 *
 * The delay is capped at one minute. Being global, the backoff lets anyone who
 * can reach `/login` keep password login closed (there is no username to key a
 * narrower counter on, and no trustworthy client address); the low cap bounds
 * how long the operator waits once that stops. With a 16-character minimum
 * password, one guess per 15–60 s is still no brute-force budget. Accepted in
 * THREAT-MODEL.md (Not wanted).
 */
export const PASSWORD_BACKOFF = {
  threshold: 5,
  windowMs: 60_000,
  baseMs: 15_000,
  maxMs: 60_000,
} as const;

export interface PasswordBackoffOptions {
  /** Clock in ms (tests inject a fake). */
  now?: () => number;
  log?: LoggerPort;
}

export class PasswordLoginBackoff {
  private readonly now: () => number;
  private readonly log: LoggerPort;
  /** Failure times inside the window, before the backoff engages. */
  private failures: number[] = [];
  /** Locks imposed since the last reset; 0 = not engaged. */
  private strikes = 0;
  private lockedUntil = 0;

  constructor(opts: PasswordBackoffOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? noopLogger;
  }

  /** Seconds until a password attempt is accepted again; 0 when it is now. */
  retryAfterSeconds(): number {
    const left = this.lockedUntil - this.now();
    return left > 0 ? Math.ceil(left / 1000) : 0;
  }

  recordFailure(): void {
    const now = this.now();
    if (this.strikes > 0 && now >= this.lockedUntil + PASSWORD_BACKOFF.maxMs) this.reset();
    if (this.strikes > 0) {
      this.strikes += 1;
      this.lock(now);
      return;
    }
    this.failures = this.failures.filter((t) => now - t < PASSWORD_BACKOFF.windowMs);
    this.failures.push(now);
    if (this.failures.length >= PASSWORD_BACKOFF.threshold) {
      this.failures = [];
      this.strikes = 1;
      this.lock(now);
    }
  }

  recordSuccess(): void {
    this.reset();
  }

  private lock(now: number): void {
    const delayMs = Math.min(PASSWORD_BACKOFF.baseMs * 2 ** (this.strikes - 1), PASSWORD_BACKOFF.maxMs);
    this.lockedUntil = now + delayMs;
    this.log.warn("Password login backoff engaged after repeated failures", {
      retryAfterSeconds: Math.ceil(delayMs / 1000),
      strikes: this.strikes,
    });
  }

  private reset(): void {
    this.failures = [];
    this.strikes = 0;
    this.lockedUntil = 0;
  }
}
