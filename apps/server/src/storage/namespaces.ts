/**
 * The two namespaces of the `BlobStore` (engine design decision 17), with the
 * opposite failure rules that are the reason for having two:
 *
 * | Namespace            | Holds                                              | A miss is        |
 * |----------------------|----------------------------------------------------|------------------|
 * | `runs/<runId>/…`     | step outputs, checkpoints, prompt snapshots, …     | a loud failure   |
 * | `cache/<kind>/…`     | e.g. the unit-survey reply cache                   | normal: just slower |
 *
 * {@link RunBlobs} throws {@link RunBlobMissingError} on a miss, naming the run
 * and the key: run state that should exist and doesn't means the run cannot be
 * resumed correctly, and pretending otherwise replays the wrong thing.
 * {@link CacheBlobs} never throws on a read or a write. Any failure is a miss
 * (logged when it isn't the ordinary not-found), because a cache that can fail
 * a run is not a cache.
 */
import type { LoggerPort } from "lastlight-workflow-engine";
import { logger } from "../logging/logger.js";
import { assertBlobKey, isBlobNotFound, readBlob, type BlobBody, type BlobStat, type BlobStore } from "./blob-store.js";

/** A `runs/` read found nothing: the run's state is incomplete. */
export class RunBlobMissingError extends Error {
  readonly code = "RUN_BLOB_MISSING";
  constructor(
    readonly runId: string,
    readonly key: string,
  ) {
    super(`run ${runId}: required blob is missing: ${key}`);
    this.name = "RunBlobMissingError";
  }
}

/** One path segment: what a run id or cache kind must be to sit in a key. */
function assertSegment(value: string, what: string): void {
  if (!value || value.includes("/")) throw new Error(`${what} must be a single non-empty key segment: ${JSON.stringify(value)}`);
  assertBlobKey(value);
}

/** Everything about one run, under `runs/<runId>/`. Misses are loud. */
export class RunBlobs {
  readonly prefix: string;

  constructor(
    private readonly store: BlobStore,
    readonly runId: string,
  ) {
    assertSegment(runId, "runId");
    this.prefix = `runs/${runId}/`;
  }

  key(rel: string): string {
    assertBlobKey(rel);
    return this.prefix + rel;
  }

  put(rel: string, body: BlobBody): Promise<BlobStat> {
    return this.store.put(this.key(rel), body);
  }

  /** The blob's bytes. Throws {@link RunBlobMissingError} when it isn't there. */
  async read(rel: string): Promise<Buffer> {
    try {
      return await readBlob(this.store, this.key(rel));
    } catch (err) {
      if (isBlobNotFound(err)) throw new RunBlobMissingError(this.runId, rel);
      throw err;
    }
  }

  async exists(rel: string): Promise<boolean> {
    return (await this.store.stat(this.key(rel))) !== null;
  }

  /** Run-relative keys under `relPrefix` (`""` for all of them), sorted. */
  async list(relPrefix = ""): Promise<string[]> {
    const keys = await this.store.list(this.prefix + relPrefix);
    return keys.map((k) => k.slice(this.prefix.length));
  }

  /** Remove the whole run namespace — the retention sweep's job (decision 19). */
  deleteAll(): Promise<number> {
    return this.store.deletePrefix(this.prefix);
  }
}

/** A disposable cache under `cache/<kind>/`. Never fails its caller. */
export class CacheBlobs {
  readonly prefix: string;

  constructor(
    private readonly store: BlobStore,
    readonly kind: string,
    private readonly log: LoggerPort = logger("blob-cache"),
  ) {
    assertSegment(kind, "cache kind");
    this.prefix = `cache/${kind}/`;
  }

  /** The cached bytes, or `null` for a miss — including a store that is failing. */
  async read(key: string): Promise<Buffer | null> {
    try {
      return await readBlob(this.store, this.prefix + key);
    } catch (err) {
      if (!isBlobNotFound(err)) this.log.warn("Cache read failed; treating it as a miss", { cache: this.kind, key, err });
      return null;
    }
  }

  /** Store `body`; true when it was written. A failure is logged, never thrown. */
  async write(key: string, body: BlobBody): Promise<boolean> {
    try {
      await this.store.put(this.prefix + key, body);
      return true;
    } catch (err) {
      this.log.warn("Cache write failed; the entry is not cached", { cache: this.kind, key, err });
      return false;
    }
  }

  /** Drop one entry; true when there was one. Never throws. */
  async evict(key: string): Promise<boolean> {
    try {
      const k = this.prefix + key;
      if (!(await this.store.stat(k))) return false;
      await this.store.delete(k);
      return true;
    } catch (err) {
      this.log.warn("Cache evict failed", { cache: this.kind, key, err });
      return false;
    }
  }
}
