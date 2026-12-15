/**
 * Is the state directory writable?
 *
 * The state store lives on disk the host can take away: on 2026-12-05 the host
 * disk filled, the state image was remounted read-only, and the harness kept
 * firing crons and dispatching runs for hours while every write failed (EROFS,
 * SQLITE_IOERR) and a run was stranded as "running". Nothing said so except
 * error lines.
 *
 * The guard writes and removes a small file in the state directory, at most
 * once per `ttlMs`, and remembers the answer. Callers that start new work ask
 * it first; `/health` reports it. It logs one error when writes start failing
 * and one line when they work again, and clears itself with no restart.
 */
import { writeFile, rm } from "fs/promises";
import { join } from "path";

export interface StorageStatus {
  writable: boolean;
  /** The probe's error message while not writable. */
  reason?: string;
  /** ISO time the current state began. */
  since?: string;
}

export interface StorageGuard {
  /** The current state, re-probed when the cached answer is older than the ttl. */
  check(): Promise<StorageStatus>;
}

/** The slice of a StorageGuard the scheduler, dispatcher and health route need. */
export type StorageCheck = Pick<StorageGuard, "check">;

export interface StorageGuardOptions {
  dir: string;
  ttlMs?: number;
  now?: () => number;
  probe?: (dir: string) => Promise<void>;
  log: { error(msg: string, fields?: object): void; info(msg: string, fields?: object): void };
}

const PROBE_FILE = ".lastlight-write-probe";

async function writeProbe(dir: string): Promise<void> {
  const file = join(dir, PROBE_FILE);
  await writeFile(file, String(Date.now()));
  await rm(file, { force: true });
}

export function createStorageGuard(opts: StorageGuardOptions): StorageGuard {
  const ttlMs = opts.ttlMs ?? 30_000;
  const now = opts.now ?? Date.now;
  const probe = opts.probe ?? writeProbe;
  let status: StorageStatus | undefined;
  let checkedAt = -Infinity;
  let pending: Promise<StorageStatus> | undefined;

  async function run(): Promise<StorageStatus> {
    const at = now();
    let next: StorageStatus;
    try {
      await probe(opts.dir);
      next = { writable: true };
    } catch (err: unknown) {
      next = { writable: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const changed = status === undefined ? !next.writable : status.writable !== next.writable;
    next.since = changed || status === undefined ? new Date(at).toISOString() : status.since;
    if (changed && !next.writable) {
      opts.log.error("State storage is not writable — pausing new crons and dispatches until it is", {
        dir: opts.dir,
        reason: next.reason,
      });
    } else if (changed && next.writable) {
      opts.log.info("State storage is writable again — resuming crons and dispatches", { dir: opts.dir });
    }
    status = next;
    checkedAt = at;
    return next;
  }

  return {
    async check() {
      if (status !== undefined && now() - checkedAt < ttlMs) return status;
      pending ??= run().finally(() => {
        pending = undefined;
      });
      return pending;
    },
  };
}
