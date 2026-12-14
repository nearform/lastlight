/**
 * The `durable:` config block (engine design decisions 17 and 19), and the one
 * process-wide `BlobStore` built from it.
 *
 * ```yaml
 * durable:
 *   blobStore:
 *     adapter: local          # local | s3
 *     local: { root: null }   # default: <stateDir>/blobs
 *     s3: { bucket, region, endpoint, prefix, forcePathStyle }
 *   retentionDays: 90
 *   gateTimeoutHours: null    # a durable approval gate left pending this long is rejected
 *   enabled: false            # run the durable-workflow runtime (#435; off until the cut-over)
 * ```
 *
 * S3 credentials are NOT config: they are env-only (`s3-blob-store.ts`), so
 * nothing here can put a key into a version-controlled overlay. A malformed
 * block fails the boot, naming the key: a store pointed somewhere other than
 * the operator meant is worse than no boot.
 */
import { join, resolve } from "node:path";
import type { BlobStore } from "./blob-store.js";
import { LocalBlobStore } from "./local-blob-store.js";
import { S3BlobStore } from "./s3-blob-store.js";

export interface DurableS3Config {
  bucket: string;
  region?: string;
  endpoint?: string;
  prefix?: string;
  forcePathStyle: boolean;
}

export interface DurableConfig {
  blobStore: { adapter: "local"; root: string | null } | ({ adapter: "s3" } & DurableS3Config);
  retentionDays: number;
  /**
   * Reject a durable approval gate still pending after this many hours, through
   * the decision path (the workflow sees `approved: false`). `null`: never, as
   * a YAML gate never expires.
   */
  gateTimeoutHours: number | null;
  /**
   * Boot the durable-workflow runtime (#435): the engine worker, admission's
   * durable branch, the bridge's sweeps. Off by default until the cut-over;
   * with no durable workflow registered it runs nothing even when on.
   */
  enabled: boolean;
}

export const DEFAULT_RETENTION_DAYS = 90;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function optString(raw: Record<string, unknown>, key: string, path: string): string | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new Error(`${path}.${key} must be a string`);
  return v.trim() || undefined;
}

/** Normalise the raw `durable:` block. Absent means the defaults; anything malformed throws. */
export function normalizeDurableConfig(raw: unknown): DurableConfig {
  const durable = isObj(raw) ? raw : {};
  const store = isObj(durable.blobStore) ? durable.blobStore : {};
  const adapter = store.adapter ?? "local";

  const retentionRaw = durable.retentionDays ?? DEFAULT_RETENTION_DAYS;
  if (typeof retentionRaw !== "number" || !Number.isInteger(retentionRaw) || retentionRaw < 1) {
    throw new Error("durable.retentionDays must be a whole number of days, at least 1");
  }

  const gateRaw = durable.gateTimeoutHours ?? null;
  if (gateRaw !== null && (typeof gateRaw !== "number" || !(gateRaw > 0))) {
    throw new Error("durable.gateTimeoutHours must be a positive number of hours, or null");
  }
  const enabledRaw = durable.enabled ?? false;
  if (typeof enabledRaw !== "boolean") throw new Error("durable.enabled must be true or false");
  const common = { retentionDays: retentionRaw, gateTimeoutHours: gateRaw, enabled: enabledRaw };

  if (adapter === "local") {
    const local = isObj(store.local) ? store.local : {};
    return { blobStore: { adapter: "local", root: optString(local, "root", "durable.blobStore.local") ?? null }, ...common };
  }
  if (adapter !== "s3") throw new Error("durable.blobStore.adapter must be one of local, s3");

  const s3 = isObj(store.s3) ? store.s3 : {};
  const path = "durable.blobStore.s3";
  const bucket = optString(s3, "bucket", path);
  if (!bucket) throw new Error(`${path}.bucket is required when durable.blobStore.adapter is s3`);
  const endpoint = optString(s3, "endpoint", path);
  if (endpoint) {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new Error(`${path}.endpoint is not a URL: ${endpoint}`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${path}.endpoint must be http(s)`);
    // Credentials are env-only. One pasted into the URL would sit in a
    // version-controlled overlay and in every log line that echoes config.
    if (url.username || url.password) throw new Error(`${path}.endpoint must not carry credentials; use the LASTLIGHT_BLOB_S3_* env vars`);
  }
  const forcePathStyle = s3.forcePathStyle ?? false;
  if (typeof forcePathStyle !== "boolean") throw new Error(`${path}.forcePathStyle must be true or false`);
  return {
    blobStore: {
      adapter: "s3",
      bucket,
      region: optString(s3, "region", path),
      endpoint,
      prefix: optString(s3, "prefix", path),
      forcePathStyle,
    },
    ...common,
  };
}

/** Where the local adapter keeps blobs when `durable.blobStore.local.root` is unset. */
export function defaultBlobRoot(stateDir: string): string {
  return join(stateDir, "blobs");
}

/** Build the store `config` describes. Never loads the S3 SDK; that happens on first use. */
export function createBlobStore(config: DurableConfig, stateDir: string): BlobStore {
  const b = config.blobStore;
  if (b.adapter === "local") return new LocalBlobStore(resolve(b.root ?? defaultBlobRoot(stateDir)));
  return new S3BlobStore({
    bucket: b.bucket,
    region: b.region,
    endpoint: b.endpoint,
    prefix: b.prefix,
    forcePathStyle: b.forcePathStyle,
  });
}

let installed: BlobStore | undefined;
const fallbacks = new Map<string, BlobStore>();

/** Install the process's store. `startServer` calls it once at boot, from config. */
export function installBlobStore(store: BlobStore | undefined): void {
  installed = store;
}

/** The store `installBlobStore` installed, if any. */
export function getInstalledBlobStore(): BlobStore | undefined {
  return installed;
}

/**
 * The process's store. Before boot installs one (unit tests, the evals harness
 * driving handlers directly), the local adapter at `<stateDir>/blobs` — the
 * same place a default deployment uses.
 */
export function getBlobStore(stateDir: string): BlobStore {
  if (installed) return installed;
  const root = resolve(defaultBlobRoot(stateDir));
  let store = fallbacks.get(root);
  if (!store) {
    store = new LocalBlobStore(root);
    fallbacks.set(root, store);
  }
  return store;
}
