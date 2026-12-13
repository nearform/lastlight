/**
 * The `BlobStore` port (durable workflows, engine design decision 17): where
 * run state lives, as opposed to the workspace, which is only a cache.
 *
 * Deliberately small: streaming put/get, stat, list by prefix, delete. Keys
 * are POSIX-style relative paths (`runs/<runId>/steps/<name>/<sha>`), so the
 * local-fs adapter can map them straight onto a directory tree and an object
 * store can use them as object names unchanged. Every adapter validates keys
 * the same way, through {@link assertBlobKey}, so a key that works on one
 * adapter works on all of them — the conformance suite
 * (`tests/storage/blob-store-conformance.ts`) holds them to that.
 *
 * What callers SHOULD use is one of the two namespaces in `namespaces.ts`,
 * which carry the opposite failure rules decision 17 gives `runs/` and
 * `cache/`. The raw port is for adapters and the namespaces themselves.
 */
import { Readable } from "node:stream";

/** Anything a blob can be written from. Strings are written as UTF-8. */
export type BlobBody = Readable | Buffer | Uint8Array | string;

export interface BlobStat {
  bytes: number;
}

export interface BlobStore {
  /** Which adapter this is — for logs and the boot line, never for branching. */
  readonly kind: "local" | "s3" | "memory";
  /**
   * Write `body` at `key`, replacing anything there. A reader never sees a
   * partly written blob: it sees the old one or the new one.
   */
  put(key: string, body: BlobBody): Promise<BlobStat>;
  /** A stream of the blob's bytes. Throws {@link BlobNotFoundError} on a miss. */
  get(key: string): Promise<Readable>;
  /** Size of the blob, or `null` when there is none. */
  stat(key: string): Promise<BlobStat | null>;
  /**
   * Every key that starts with `prefix`, sorted. `prefix` is a plain string
   * prefix, so `runs/a` matches `runs/a/x` and `runs/ab/y`; end it with `/` to
   * mean one directory. `""` lists everything.
   */
  list(prefix: string): Promise<string[]>;
  /** Remove one blob. Removing a missing blob is not an error. */
  delete(key: string): Promise<void>;
  /** Remove every blob whose key starts with `prefix`; returns how many went. */
  deletePrefix(prefix: string): Promise<number>;
}

/** A `get` (or a namespace read) found nothing at `key`. */
export class BlobNotFoundError extends Error {
  readonly code = "BLOB_NOT_FOUND";
  constructor(readonly key: string) {
    super(`blob not found: ${key}`);
    this.name = "BlobNotFoundError";
  }
}

export function isBlobNotFound(err: unknown): err is BlobNotFoundError {
  return err instanceof BlobNotFoundError || (err as { code?: unknown } | null)?.code === "BLOB_NOT_FOUND";
}

/** A key (or prefix) no adapter will accept. A programming error, never data-dependent noise. */
export class InvalidBlobKeyError extends Error {
  constructor(key: string, reason: string) {
    super(`invalid blob key ${JSON.stringify(key)}: ${reason}`);
    this.name = "InvalidBlobKeyError";
  }
}

/** S3's limit, applied everywhere so a key valid locally is valid in a bucket. */
const MAX_KEY_BYTES = 1024;

function checkSegments(key: string, segments: string[]): void {
  for (const s of segments) {
    if (s === "") throw new InvalidBlobKeyError(key, "empty path segment");
    if (s === "." || s === "..") throw new InvalidBlobKeyError(key, `"${s}" segment`);
  }
}

function checkCommon(key: string): void {
  if (Buffer.byteLength(key, "utf8") > MAX_KEY_BYTES) throw new InvalidBlobKeyError(key, `longer than ${MAX_KEY_BYTES} bytes`);
  if (key.startsWith("/")) throw new InvalidBlobKeyError(key, "absolute");
  if (key.includes("\\")) throw new InvalidBlobKeyError(key, "backslash");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(key)) throw new InvalidBlobKeyError(key, "control character");
}

/**
 * A blob key: non-empty, relative, `/`-separated, with no empty, `.` or `..`
 * segment, no backslash or control character, at most 1024 UTF-8 bytes. The
 * traversal rules are what make the local adapter safe to root anywhere; the
 * rest keep keys portable to object stores.
 */
export function assertBlobKey(key: string): void {
  if (typeof key !== "string" || key === "") throw new InvalidBlobKeyError(String(key), "empty");
  checkCommon(key);
  checkSegments(key, key.split("/"));
}

/**
 * A list/delete prefix: `""`, or a key, or a key followed by `/`. A partial
 * last segment is fine (`runs/a` is a prefix of `runs/ab`).
 */
export function assertBlobPrefix(prefix: string): void {
  if (typeof prefix !== "string") throw new InvalidBlobKeyError(String(prefix), "not a string");
  if (prefix === "") return;
  checkCommon(prefix);
  const segments = prefix.split("/");
  if (prefix.endsWith("/")) segments.pop();
  checkSegments(prefix, segments);
}

/** Read a whole blob into memory. Throws {@link BlobNotFoundError} on a miss. */
export async function readBlob(store: BlobStore, key: string): Promise<Buffer> {
  const stream = await store.get(key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  return Buffer.concat(chunks);
}

/** Normalise a {@link BlobBody} to a stream; Buffers and strings stay in memory. */
export function toReadable(body: BlobBody): Readable {
  if (body instanceof Readable) return body;
  return Readable.from([typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body)]);
}
