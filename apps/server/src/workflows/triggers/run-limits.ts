/**
 * Per-author and per-repo caps on runs anyone can start (an issue opened,
 * reopened or commented on; a review of a fork PR), counted over the last hour.
 *
 * The count and the decision are one step: the guard returns `run: true`
 * long before dispatch writes the run's row, so counting rows alone lets a
 * burst of events read the same count and all pass. Every run a guard admits
 * is therefore RESERVED here, synchronously, in the same tick that checks the
 * limit (no `await` between the check and the reservation), and the count is
 *
 *     rows started before this process + max(rows since, reservations)
 *
 * Rows started before the process are a stable number (no new row can have
 * an earlier start), reservations cover every run this process admitted that
 * may not have its row yet, and the `max` with the rows since start covers
 * runs of the same workflow started another way (a maintainer's command).
 * A reservation whose dispatch was later refused still counts for the hour:
 * the cap errs on the side of fewer runs.
 */
import type { GuardInput } from "./guard.js";

const HOUR_MS = 60 * 60 * 1000;

export interface RunLimits {
  perAuthorPerHour: number;
  perRepoPerHour: number;
}

type Db = NonNullable<GuardInput["deps"]["db"]>;

/** One event's counts, read; see {@link RunRateLimiter.read}. */
export interface RunLimitTicket {
  /** The limit already engaged, or undefined. Reserves nothing. */
  check(): string | undefined;
  /** Check again and, when under every limit, reserve a slot (undefined). */
  reserve(): string | undefined;
}

export class RunRateLimiter {
  private readonly reservations = new Map<string, number[]>();

  constructor(
    private readonly now: () => number = Date.now,
    /** When this process started counting; rows from before it are read from the DB. */
    private readonly startedAt: number = Date.now(),
  ) {}

  /**
   * Check `limits` for one event and reserve a slot when under them. Answers
   * the limit that would be exceeded (nothing reserved), or undefined
   * (reserved). A failed count reads as zero rows: reservations still cap a
   * burst, and a read error must not drop the event.
   */
  async reserve(
    db: Db | undefined,
    workflowName: string,
    repo: string,
    author: string | undefined,
    limits: RunLimits,
    label: string,
    onCountError?: (err: unknown) => void,
    /**
     * False when `author` is not the run row's `triggered_by` (a fork PR's
     * author, whose review may be started by a check suite or the sweep): the
     * author limit then counts this process's reservations only.
     */
    authorIsTriggeredBy = true,
  ): Promise<string | undefined> {
    const ticket = await this.read(db, workflowName, repo, author, limits, label, onCountError, authorIsTriggeredBy);
    return ticket.reserve();
  }

  /**
   * Read the counts for one event, for a caller with work to do between the
   * check and the reservation (a model call that decides whether the event
   * wants a run at all): `check()` answers the limit already engaged without
   * reserving, so the caller can skip that work; `reserve()` checks again
   * against the reservations made since and reserves, synchronously, as
   * {@link reserve} does.
   */
  async read(
    db: Db | undefined,
    workflowName: string,
    repo: string,
    author: string | undefined,
    limits: RunLimits,
    label: string,
    onCountError?: (err: unknown) => void,
    authorIsTriggeredBy = true,
  ): Promise<RunLimitTicket> {
    const now = this.now();
    const since = new Date(now - HOUR_MS).toISOString();
    const startIso = new Date(Math.max(this.startedAt, now - HOUR_MS)).toISOString();
    const keys: Array<{ key: string; limit: number; author?: string; what: string }> = [];
    if (limits.perRepoPerHour > 0) keys.push({ key: `${workflowName}\u0000${repo.toLowerCase()}`, limit: limits.perRepoPerHour, what: `runs on ${repo}` });
    if (limits.perAuthorPerHour > 0 && author) {
      keys.push({
        key: `${workflowName}\u0000${repo.toLowerCase()}\u0000${author.toLowerCase()}`,
        limit: limits.perAuthorPerHour,
        author,
        what: "runs by this author",
      });
    }
    // Every read first; the check and the reservation then run with no await in between.
    const counts = await Promise.all(
      keys.map(async (k) => {
        if (!db || (k.author !== undefined && !authorIsTriggeredBy)) return { before: 0, after: 0 };
        try {
          const [all, after] = await Promise.all([
            db.runs.countRunsForRepoSince(workflowName, repo, since, k.author),
            db.runs.countRunsForRepoSince(workflowName, repo, startIso, k.author),
          ]);
          return { before: Math.max(0, all - after), after };
        } catch (err) {
          onCountError?.(err);
          return { before: 0, after: 0 };
        }
      }),
    );
    const check = (): string | undefined => {
      const t = this.now();
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        const held = this.live(k.key, t);
        const n = counts[i]!.before + Math.max(counts[i]!.after, held.length);
        if (n >= k.limit) return `${n} ${workflowName} ${k.what} in the last hour (${label}.${k.author ? "perAuthorPerHour" : "perRepoPerHour"}: ${k.limit})`;
      }
      return undefined;
    };
    return {
      check,
      reserve: () => {
        const limited = check();
        if (limited) return limited;
        const t = this.now();
        for (const k of keys) this.live(k.key, t).push(t);
        return undefined;
      },
    };
  }

  private live(key: string, t: number): number[] {
    const kept = (this.reservations.get(key) ?? []).filter((at) => at > t - HOUR_MS);
    this.reservations.set(key, kept);
    return kept;
  }
}

let shared = new RunRateLimiter();

/** The process's limiter, shared by every guard. */
export function runRateLimiter(): RunRateLimiter {
  return shared;
}

/** Test seam: a fresh limiter (optionally with a clock). */
export function resetRunRateLimiterForTests(limiter: RunRateLimiter = new RunRateLimiter()): void {
  shared = limiter;
}
