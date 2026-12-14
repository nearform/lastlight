/**
 * An in-memory `BlobStore`: for tests (and the durable engine's in-memory test
 * runtime). Held to the same conformance suite as the real adapters, so a test
 * that passes against it says something about them.
 */
import { Readable } from "node:stream";
import {
  assertBlobKey,
  assertBlobPrefix,
  BlobNotFoundError,
  toReadable,
  type BlobBody,
  type BlobStat,
  type BlobStore,
} from "./blob-store.js";

export class MemoryBlobStore implements BlobStore {
  readonly kind = "memory" as const;
  private readonly blobs = new Map<string, Buffer>();

  async put(key: string, body: BlobBody): Promise<BlobStat> {
    assertBlobKey(key);
    const chunks: Buffer[] = [];
    for await (const chunk of toReadable(body)) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
    const buf = Buffer.concat(chunks);
    this.blobs.set(key, buf);
    return { bytes: buf.length };
  }

  async get(key: string): Promise<Readable> {
    assertBlobKey(key);
    const buf = this.blobs.get(key);
    if (!buf) throw new BlobNotFoundError(key);
    return Readable.from([buf]);
  }

  async stat(key: string): Promise<BlobStat | null> {
    assertBlobKey(key);
    const buf = this.blobs.get(key);
    return buf ? { bytes: buf.length } : null;
  }

  async list(prefix: string): Promise<string[]> {
    assertBlobPrefix(prefix);
    return [...this.blobs.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  async delete(key: string): Promise<void> {
    assertBlobKey(key);
    this.blobs.delete(key);
  }

  async deletePrefix(prefix: string): Promise<number> {
    const keys = await this.list(prefix);
    for (const k of keys) this.blobs.delete(k);
    return keys.length;
  }
}
