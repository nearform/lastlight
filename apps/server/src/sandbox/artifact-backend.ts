import { sep } from "node:path";
import type { Readable } from "node:stream";
import type { BlobStore } from "../storage/blob-store.js";
import { LocalBlobStore } from "../storage/local-blob-store.js";

/**
 * Harness-owned store for agent-written `.lastlight/` artifacts produced inside
 * a sandbox run. The k8s sandbox backend has no shared filesystem with the
 * harness, so it hands artifacts back through this seam instead: the sandbox
 * pod streams bytes in (`put`) via the harness's proxy API, and review/build
 * code streams them back out (`get`/`list`) exactly like it already does for
 * the docker backend's local checkout.
 */
export interface ArtifactBackend {
  /** Stream one artifact's bytes in (proxy mode). `relPath` is run-relative,
   *  already traversal-validated by the store. */
  put(runKey: string, relPath: string, body: Readable): Promise<void>;
  /** Stream one artifact's bytes out (proxy mode / harness self-read). */
  get(runKey: string, relPath: string): Promise<Readable>;
  /** List a run's artifact rel-paths. */
  list(runKey: string): Promise<string[]>;
  /** GC a run's whole namespace. */
  remove(runKey: string): Promise<void>;
  /** OPTIONAL broker capability — return a direct URL the POD uses to bypass the
   *  harness (e.g. S3 pre-signed), or null/omit for proxy mode. Not implemented
   *  by the local backend. */
  presign?(
    runKey: string,
    relPath: string,
    op: "put" | "get",
  ): Promise<{ url: string; headers?: Record<string, string> } | null>;
}

/**
 * An `ArtifactBackend` over the durable `BlobStore` port (`src/storage/`,
 * engine design decision 17): each run's artifacts are blobs in a store chosen
 * per run, keyed by their run-relative path with `/` separators. This is the
 * rebase decision 17 asks for — the backend owns no I/O of its own any more,
 * so pointing artifacts at another store is a matter of which store
 * `storeFor` returns.
 */
export class BlobArtifactBackend implements ArtifactBackend {
  constructor(private readonly storeFor: (runKey: string) => BlobStore) {}

  async put(runKey: string, relPath: string, body: Readable): Promise<void> {
    await this.storeFor(runKey).put(toKey(relPath), body);
  }

  get(runKey: string, relPath: string): Promise<Readable> {
    return this.storeFor(runKey).get(toKey(relPath));
  }

  list(runKey: string): Promise<string[]> {
    return this.storeFor(runKey).list("");
  }

  async remove(runKey: string): Promise<void> {
    await this.storeFor(runKey).deletePrefix(".lastlight/");
  }
}

/** The store's keys are `/`-separated whatever the host's separator is. */
function toKey(relPath: string): string {
  return relPath.split(sep).join("/");
}

/**
 * Local-durable backend. `rootFor(runKey)` maps a run to a host directory; the
 * store passes a resolver so the root is the SAME dir post-review.ts reads
 * (`$STATE_DIR/sandboxes/<taskId>/<repo>`). Proxy-only: no `presign`.
 *
 * Now a local-fs `BlobStore` rooted at that directory: the bytes land at
 * exactly the paths they always did, and the store's key rules (no `..`, no
 * absolute path, no empty segment) replace the old `resolveWithin` check as
 * the traversal guard beneath the artifact store's own.
 */
export class LocalArtifactBackend extends BlobArtifactBackend {
  constructor(rootFor: (runKey: string) => string) {
    super((runKey) => new LocalBlobStore(rootFor(runKey)));
  }
}
