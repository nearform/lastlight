import {
  closeSync,
  createReadStream,
  createWriteStream,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { getRuntimeConfig } from "../config/config.js";
import type { ArtifactBackend } from "./artifact-backend.js";
import { LocalArtifactBackend } from "./artifact-backend.js";
import { removeAgentTree } from "./agent-fs.js";
import { logger } from "../logging/logger.js";

const log = logger("artifact-store");

const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
/** What one token may store across all its uploads (a run uploads once per
 *  turn, and each turn mints a fresh token). Env-overridable for an operator
 *  whose bundles really are larger. */
const DEFAULT_MAX_RUN_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_RUN_ENTRIES = 10_000;
const LASTLIGHT_PREFIX = `.lastlight${sep}`;

/** Thrown by `unpack` when the uploaded bundle exceeds `maxBundleBytes`
 *  (compressed) or `maxDecompressedBytes` (a zip-bomb guard — a small
 *  compressed upload expanding far past what a `.lastlight/` bundle needs).
 *  Route handlers should map this to HTTP 413. */
export class ArtifactTooLarge extends Error {
  constructor(maxBytes: number, kind: "compressed" | "decompressed" | "per-token" | "per-token entry" = "compressed") {
    super(
      kind === "per-token entry"
        ? `artifact uploads exceed the ${maxBytes}-entry per-token cap`
        : `artifact bundle exceeds the ${maxBytes}-byte ${kind} cap`,
    );
    this.name = "ArtifactTooLarge";
  }
}

/**
 * An upload refused because the token, or the run it belongs to, already has
 * one unpacking, or the harness already has {@link DEFAULT_MAX_CONCURRENT_UNPACKS}
 * in flight. Each unpack can hold its decompressed cap twice in scratch space
 * before the token is charged, so parallel uploads are refused rather than
 * queued. The per-run share keeps one run (every token it was minted) from
 * holding every harness slot.
 */
export class ArtifactBusy extends Error {
  constructor(scope: "token" | "run" | "harness") {
    super(
      scope === "token"
        ? "an artifact upload for this token is already in progress"
        : scope === "run"
          ? "an artifact upload for this run is already in progress"
          : "too many artifact uploads in progress; retry later",
    );
    this.name = "ArtifactBusy";
  }
}

/** Unpacks in flight across every token, by default. */
export const DEFAULT_MAX_CONCURRENT_UNPACKS = 4;

/**
 * Harness-owned authority over a run's `.lastlight/` artifacts. Sits above the
 * `ArtifactBackend` (Task 1): it mints the per-run bearer token a sandbox pod
 * presents, enforces the upload size cap, and guards every extracted tar entry
 * before handing bytes to the backend.
 */
export interface ArtifactStore {
  /** Register a run's upload target; returns the per-run artifact token the pod
   *  presents. `runKey` keys the backend namespace. */
  register(runKey: string): string;
  /** Resolve a bearer token to its runKey (or undefined → the route 401s). */
  resolve(token: string): string | undefined;
  /** Stream a gzipped-tar upload body into the run's namespace via the backend,
   *  enforcing the compressed + decompressed size caps and per-entry traversal
   *  guards. Throws (`ArtifactTooLarge` or a plain `Error`) on cap/traversal. */
  unpack(token: string, body: Readable): Promise<void>;
  /** True while an upload for `token` is unpacking (one at a time per token). */
  busy(token: string): boolean;
  /** Drop a run's token (called on dispose) — the bytes are GC'd separately. */
  evict(token: string): void;
  /** GC a run's artifacts (backend.remove) — called on run completion. */
  gc(runKey: string): Promise<void>;
}

/**
 * In-memory token→runKey registry. Mirrors `SkillBundleRegistry`
 * (`k8s/skill-bundle.ts`): `randomUUID` token, lazy TTL (an expired entry is
 * only dropped the next time it's looked up), explicit `evict` as the primary
 * reclaim path.
 */
class TokenRegistry {
  private readonly entries = new Map<
    string,
    { runKey: string; expires: number; bytes: number; files: number }
  >();

  constructor(private readonly ttlMs: number) {}

  register(runKey: string): string {
    const token = randomUUID();
    this.entries.set(token, { runKey, expires: Date.now() + this.ttlMs, bytes: 0, files: 0 });
    return token;
  }

  /** Charge an upload's extracted bytes and files to its token, or throw
   *  without charging when it would cross either cap. Synchronous, so two
   *  concurrent uploads on one token can't both pass the check. */
  charge(token: string, bytes: number, files: number, maxBytes: number, maxFiles: number): void {
    const entry = this.entries.get(token);
    if (!entry) throw new Error("unknown artifact token");
    if (entry.bytes + bytes > maxBytes) throw new ArtifactTooLarge(maxBytes, "per-token");
    if (entry.files + files > maxFiles) throw new ArtifactTooLarge(maxFiles, "per-token entry");
    entry.bytes += bytes;
    entry.files += files;
  }

  resolve(token: string): string | undefined {
    const entry = this.entries.get(token);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      this.entries.delete(token);
      return undefined;
    }
    return entry.runKey;
  }

  evict(token: string): void {
    this.entries.delete(token);
  }
}

/** A `Transform` that counts bytes passing through and aborts (errors) the
 *  instant the running total crosses `maxBytes` — used both before gunzip
 *  (compressed cap) and after it (decompressed cap, the zip-bomb guard). */
function capTransform(maxBytes: number, kind: "compressed" | "decompressed"): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        callback(new ArtifactTooLarge(maxBytes, kind));
        return;
      }
      callback(null, chunk);
    },
  });
}

/** Tar entry types a bundle may carry: regular files ("0", NUL, "7"),
 *  directories, hard and symbolic links (a symlink is never read back, see
 *  `listExtractedFiles`; a hard link is counted at its full size there), and
 *  the metadata headers (PAX "x"/"g", GNU long names "L"/"K"). Everything else
 *  is refused, notably GNU sparse ("S") and devices/FIFOs. */
const ALLOWED_TAR_TYPES = new Set(["0", "\0", "7", "5", "1", "2", "x", "g", "L", "K"]);

/** Parse a tar numeric field: octal text, or GNU base-256 when the high bit is set. */
function tarNumber(field: Buffer): number {
  if (field[0]! & 0x80) {
    let n = 0;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i]!;
    return n;
  }
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  return text ? parseInt(text, 8) : 0;
}

/**
 * Walk the decompressed tar's headers before extraction and refuse sparse
 * members. A sparse member (GNU "S" type, or a PAX header carrying
 * `GNU.sparse.*` / `SCHILY.sparse*` / `SCHILY.realsize` keys) declares a
 * logical size far larger than the bytes it stores, so the stream byte caps
 * never see it, and `tar` would restore it at its full size. The upload script
 * (`tar -czf - .lastlight`) never writes one, so these are refused outright
 * rather than counted. Devices and FIFOs are refused for the same reason. The
 * logical sizes of the files actually extracted are summed again afterwards
 * (`listExtractedFiles`), which is the backstop for anything this misses.
 */
function assertNoSparseMembers(tarFile: string): void {
  const fd = openSync(tarFile, "r");
  try {
    const fileSize = fstatSync(fd).size;
    const header = Buffer.alloc(512);
    let offset = 0;
    while (offset + 512 <= fileSize) {
      readSync(fd, header, 0, 512, offset);
      if (header.every((b) => b === 0)) return; // end-of-archive marker
      const type = String.fromCharCode(header[156]!);
      const size = tarNumber(header.subarray(124, 136));
      if (!ALLOWED_TAR_TYPES.has(type)) {
        throw new Error(
          type === "S"
            ? "artifact bundle has a sparse member; refused"
            : `artifact bundle has an unsupported tar entry type ${JSON.stringify(type)}; refused`,
        );
      }
      if (type === "x" || type === "g") {
        const data = Buffer.alloc(Math.min(size, fileSize));
        readSync(fd, data, 0, data.length, offset + 512);
        if (/(^|\n)\d+ (GNU\.sparse\.|SCHILY\.sparse|SCHILY\.realsize)/.test(data.toString("latin1"))) {
          throw new Error("artifact bundle has a sparse member; refused");
        }
      }
      offset += 512 + Math.ceil(size / 512) * 512;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Stream `body` (gzipped tar) into `destDir` via system `tar` (no npm dep —
 * matches `skill-bundle.ts`'s style). Decompress the upload to a temp tar file
 * FIRST — `body` → compressed-byte cap → gunzip → decompressed-byte cap → temp
 * file — then extract it with a single awaited `tar -xf <file>` spawn. Both
 * caps abort the decompress pipeline (throwing `ArtifactTooLarge`) the instant
 * they're crossed, before the excess bytes ever reach disk.
 *
 * Why the temp file and not `pipeline(body, …, tar.stdin)`: under process/CPU
 * contention (a busy CI runner's parallel test workers) the `tar` child is slow
 * to exec and closes its stdin before the pipeline finishes writing, so the
 * pipeline rejects with `ERR_STREAM_PREMATURE_CLOSE` — an intermittent
 * extraction failure that only surfaced in CI. A file writable can't be
 * premature-closed by the child, and one `tar -xf <file>` spawn awaited via
 * `execFile` removes the coordination race entirely.
 *
 * Traversal defense: both GNU tar and bsdtar refuse to extract entries whose
 * name contains `..` (or an absolute path), exiting non-zero — that's the
 * first guard, before the store's own `.lastlight/`-prefix check ever runs.
 */
async function extractTarStream(
  body: Readable,
  destDir: string,
  maxBundleBytes: number,
  maxDecompressedBytes: number,
): Promise<void> {
  const tarDir = mkdtempSync(join(tmpdir(), "ll-artifact-tar-"));
  const tarFile = join(tarDir, "bundle.tar");
  try {
    await pipeline(
      body,
      capTransform(maxBundleBytes, "compressed"),
      createGunzip(),
      capTransform(maxDecompressedBytes, "decompressed"),
      createWriteStream(tarFile),
    );
    assertNoSparseMembers(tarFile);
    await new Promise<void>((resolveExit, rejectExit) => {
      execFile("tar", ["-xf", tarFile, "-C", destDir], (err, _stdout, stderr) => {
        if (err) {
          const detail = stderr.trim() || err.message;
          rejectExit(new Error(`artifact bundle extraction failed: ${detail}`));
          return;
        }
        resolveExit();
      });
    });
  } finally {
    rmSync(tarDir, { recursive: true, force: true });
  }
}

/** Recursively collect file paths under `dir`, relative to `base`, with the
 *  total logical size of those files (each hard-linked name counts in full,
 *  since `backend.put` writes each one as its own copy). */
function listExtractedFiles(base: string, dir: string, acc = { files: [] as string[], bytes: 0 }) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      listExtractedFiles(base, abs, acc);
    } else if (entry.isFile()) {
      acc.files.push(relative(base, abs));
      acc.bytes += lstatSync(abs).size;
    }
  }
  return acc;
}

/** Reject any extracted entry that doesn't land under `.lastlight/` — the only
 *  tree a bundle is allowed to contribute to a run's artifact namespace. */
function assertUnderLastlight(relPath: string): void {
  if (!relPath.startsWith(LASTLIGHT_PREFIX)) {
    throw new Error(`artifact bundle entry outside .lastlight/: ${relPath}`);
  }
}

/**
 * Unpack one upload: streamed + double-capped extract (compressed AND
 * decompressed byte caps — the second is the zip-bomb guard) to a scratch
 * dir → per-entry `.lastlight/`-prefix guard → `backend.put` each file →
 * scratch dir removed. Validates every entry before `put`-ing any of them, so
 * a bundle with one bad entry lands nothing.
 */
async function unpackBundle(
  backend: ArtifactBackend,
  runKey: string,
  body: Readable,
  maxBundleBytes: number,
  maxDecompressedBytes: number,
  charge: (bytes: number, files: number) => void,
): Promise<void> {
  const extractDir = mkdtempSync(join(tmpdir(), "ll-artifact-"));
  try {
    await extractTarStream(body, extractDir, maxBundleBytes, maxDecompressedBytes);
    const { files: relPaths, bytes } = listExtractedFiles(extractDir, extractDir);
    for (const relPath of relPaths) assertUnderLastlight(relPath);
    // What `put` will write, not what the tar stream carried: hard links and
    // anything restored past its stored bytes count at their real size.
    if (bytes > maxDecompressedBytes) throw new ArtifactTooLarge(maxDecompressedBytes, "decompressed");
    charge(bytes, relPaths.length);
    for (const relPath of relPaths) {
      await backend.put(runKey, relPath, createReadStream(join(extractDir, relPath)));
    }
  } finally {
    // The archive chose the modes of what it extracted, a directory without
    // owner write included: removeAgentTree restores owner access before it
    // removes. A failure here is logged, never thrown over the upload's own error.
    try {
      removeAgentTree(extractDir);
    } catch (err) {
      log.warn("Could not remove an artifact upload's scratch dir", { extractDir, err });
    }
  }
}

/** A positive integer from the environment, or undefined. */
function envPositiveInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function createArtifactStore(
  backend: ArtifactBackend,
  opts?: {
    maxBundleBytes?: number;
    maxDecompressedBytes?: number;
    /** Total extracted bytes one token may store across uploads
     *  (default 256 MiB, env `LASTLIGHT_ARTIFACT_MAX_TOKEN_BYTES`). */
    maxRunBytes?: number;
    /** Total files one token may store across uploads
     *  (default 10000, env `LASTLIGHT_ARTIFACT_MAX_TOKEN_ENTRIES`). */
    maxRunEntries?: number;
    ttlMs?: number;
    /** Unpacks in flight across every token (default {@link DEFAULT_MAX_CONCURRENT_UNPACKS}). */
    maxConcurrentUnpacks?: number;
  },
): ArtifactStore {
  const maxInFlight = opts?.maxConcurrentUnpacks ?? DEFAULT_MAX_CONCURRENT_UNPACKS;
  const inFlight = new Set<string>();
  // runKeys with an unpack in flight. One sandbox runs one pod at a time, so a
  // run never has two legitimate uploads at once.
  const inFlightRuns = new Set<string>();
  const maxBundleBytes = opts?.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  const maxDecompressedBytes = opts?.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const maxRunBytes =
    opts?.maxRunBytes ?? envPositiveInt("LASTLIGHT_ARTIFACT_MAX_TOKEN_BYTES") ?? DEFAULT_MAX_RUN_BYTES;
  const maxRunEntries =
    opts?.maxRunEntries ?? envPositiveInt("LASTLIGHT_ARTIFACT_MAX_TOKEN_ENTRIES") ?? DEFAULT_MAX_RUN_ENTRIES;
  const registry = new TokenRegistry(opts?.ttlMs ?? DEFAULT_TTL_MS);

  return {
    register(runKey) {
      return registry.register(runKey);
    },
    resolve(token) {
      return registry.resolve(token);
    },
    evict(token) {
      registry.evict(token);
    },
    busy(token) {
      return inFlight.has(token);
    },
    async unpack(token, body) {
      const runKey = registry.resolve(token);
      if (!runKey) throw new Error(`unknown artifact token`);
      // Checked and taken in one synchronous step, before the first await.
      if (inFlight.has(token)) throw new ArtifactBusy("token");
      if (inFlightRuns.has(runKey)) throw new ArtifactBusy("run");
      if (inFlight.size >= maxInFlight) throw new ArtifactBusy("harness");
      inFlight.add(token);
      inFlightRuns.add(runKey);
      try {
        await unpackBundle(backend, runKey, body, maxBundleBytes, maxDecompressedBytes, (bytes, files) =>
          registry.charge(token, bytes, files, maxRunBytes, maxRunEntries),
        );
      } finally {
        inFlight.delete(token);
        inFlightRuns.delete(runKey);
      }
    },
    async gc(runKey) {
      await backend.remove(runKey);
    },
  };
}

/**
 * Process-wide singleton — mirrors `skillBundleRegistry`
 * (`k8s/skill-bundle.ts`): the k8s adapter's default `register`s a run's
 * token here, and the `/internal/sandbox-artifacts` route (mounted on the
 * same instance) `resolve`s it here, so both sides of a real run agree on
 * the same in-memory token table. Wiring either side to a fresh
 * `createArtifactStore(...)` instead of this export is the bug Task 4 left
 * behind — every upload would 401 (the adapter's token lives in a registry
 * the route never reads). Inject an explicit `ArtifactStore` only in tests.
 *
 * `rootFor` mirrors `post-review.ts`'s `resolveHostRepoDir`: the run's host
 * dir is `<sandboxDir>/<taskId>` — the workDir itself, NOT a repo subdir,
 * because the in-pod upload script tars `.lastlight/` from its cwd, so the
 * bundle always unpacks to `<workDir>/.lastlight/`, which
 * `resolveHostRepoDir`'s existing `workDir/.lastlight` fallback already
 * reads. `sandboxDir` is resolved from `getRuntimeConfig()` LAZILY, per call
 * (not memoized at module-import time), because config loads after this
 * module is first imported.
 */
export const artifactStore: ArtifactStore = createArtifactStore(
  new LocalArtifactBackend((taskId) => {
    const sandboxBase =
      getRuntimeConfig()?.sandboxDir ?? join(process.env.STATE_DIR || "data", "sandboxes");
    return join(sandboxBase, taskId);
  }),
);
