/**
 * The local-filesystem `BlobStore` adapter — the default. A key maps straight
 * onto a path under the root (`runs/a/b` → `<root>/runs/a/b`), which is what
 * lets `ArtifactBackend` sit on it with its layout unchanged.
 *
 * Writes are atomic: the bytes go to a sibling temp file (`.<rand>.blobtmp`)
 * that is renamed over the target, so a reader sees the old blob or the new one.
 * `list` never reports a temp file. Keys are validated before any path is built
 * (`assertBlobKey`), and the resolved path is checked against the root again,
 * so no key escapes it.
 */
import { createWriteStream, type Dirent } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  assertBlobKey,
  assertBlobPrefix,
  BlobNotFoundError,
  toReadable,
  type BlobBody,
  type BlobStat,
  type BlobStore,
} from "./blob-store.js";

const TMP_SUFFIX = ".blobtmp";

const isTmp = (name: string) => name.startsWith(".") && name.endsWith(TMP_SUFFIX);

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

export class LocalBlobStore implements BlobStore {
  readonly kind = "local" as const;

  /**
   * `root` may be a function, resolved on every call: `artifactStore` is a
   * module singleton built before config loads, so its root (the sandbox dir)
   * is only known later.
   */
  constructor(private readonly root: string | (() => string)) {}

  /** The directory blobs live under. */
  rootPath(): string {
    return this.rootDir();
  }

  private rootDir(): string {
    return resolve(typeof this.root === "function" ? this.root() : this.root);
  }

  private pathFor(key: string): string {
    assertBlobKey(key);
    const root = this.rootDir();
    const abs = resolve(root, ...key.split("/"));
    if (!abs.startsWith(root + sep)) throw new Error(`blob key escapes the store root: ${key}`);
    return abs;
  }

  async put(key: string, body: BlobBody): Promise<BlobStat> {
    const dest = this.pathFor(key);
    await mkdir(dirname(dest), { recursive: true });
    // Fixed length, independent of the target's name: embedding the name would
    // push a 231–255-byte file name past NAME_MAX (255) and fail a write the
    // filesystem itself accepts.
    const tmp = join(dirname(dest), `.${randomUUID().replace(/-/g, "")}${TMP_SUFFIX}`);
    let bytes = 0;
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        cb(null, chunk);
      },
    });
    try {
      await pipeline(toReadable(body), count, createWriteStream(tmp));
      await rename(tmp, dest);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
    return { bytes };
  }

  async get(key: string): Promise<Readable> {
    const path = this.pathFor(key);
    let handle;
    try {
      handle = await open(path, "r");
      const s = await handle.stat();
      if (!s.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOENT" });
    } catch (err) {
      await handle?.close().catch(() => {});
      if (errCode(err) === "ENOENT" || errCode(err) === "EISDIR" || errCode(err) === "ENOTDIR") throw new BlobNotFoundError(key);
      throw err;
    }
    return handle.createReadStream();
  }

  async stat(key: string): Promise<BlobStat | null> {
    try {
      const s = await stat(this.pathFor(key));
      return s.isFile() ? { bytes: s.size } : null;
    } catch (err) {
      if (errCode(err) === "ENOENT" || errCode(err) === "ENOTDIR") return null;
      throw err;
    }
  }

  async list(prefix: string): Promise<string[]> {
    assertBlobPrefix(prefix);
    const root = this.rootDir();
    // Walk only the directory the prefix's complete segments name.
    const cut = prefix.lastIndexOf("/");
    const dirKey = cut === -1 ? "" : prefix.slice(0, cut);
    const out: string[] = [];
    const walk = async (dir: string, keyBase: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (errCode(err) === "ENOENT" || errCode(err) === "ENOTDIR") return;
        throw err;
      }
      for (const e of entries) {
        const key = keyBase ? `${keyBase}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (prefix.startsWith(key + "/") || key.startsWith(prefix) || (key + "/").startsWith(prefix)) await walk(join(dir, e.name), key);
        } else if (e.isFile() && !isTmp(e.name) && key.startsWith(prefix)) {
          out.push(key);
        }
      }
    };
    await walk(dirKey ? join(root, ...dirKey.split("/")) : root, dirKey);
    return out.sort();
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.pathFor(key));
    } catch (err) {
      if (errCode(err) === "ENOENT" || errCode(err) === "ENOTDIR") return;
      throw err;
    }
  }

  async deletePrefix(prefix: string): Promise<number> {
    const keys = await this.list(prefix);
    if (prefix.endsWith("/")) {
      // A whole directory: remove it in one go, temp files and empty dirs included.
      await rm(this.pathFor(prefix.slice(0, -1)), { recursive: true, force: true });
      return keys.length;
    }
    for (const key of keys) await this.delete(key);
    return keys.length;
  }
}
