/**
 * The one behavioural contract every `BlobStore` adapter is held to. Each
 * adapter's test file calls {@link describeBlobStoreConformance} with a factory
 * for a fresh, empty store; a behaviour that differs between adapters is a bug
 * in the adapter, never a reason to special-case this suite.
 */
import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import {
  BlobNotFoundError,
  InvalidBlobKeyError,
  readBlob,
  type BlobStore,
} from "#src/storage/blob-store.js";

export function describeBlobStoreConformance(name: string, fresh: () => Promise<BlobStore> | BlobStore): void {
  describe(`BlobStore conformance: ${name}`, () => {
    it("round-trips a string, a Buffer and a stream", async () => {
      const s = await fresh();
      expect(await s.put("a/one.txt", "hello")).toEqual({ bytes: 5 });
      expect(await s.put("a/two.bin", Buffer.from([0, 1, 2, 255]))).toEqual({ bytes: 4 });
      expect(await s.put("a/three.txt", Readable.from([Buffer.from("str"), Buffer.from("eam")]))).toEqual({ bytes: 6 });
      expect((await readBlob(s, "a/one.txt")).toString()).toBe("hello");
      expect([...(await readBlob(s, "a/two.bin"))]).toEqual([0, 1, 2, 255]);
      expect((await readBlob(s, "a/three.txt")).toString()).toBe("stream");
    });

    it("stores an empty blob", async () => {
      const s = await fresh();
      await s.put("empty", "");
      expect(await s.stat("empty")).toEqual({ bytes: 0 });
      expect((await readBlob(s, "empty")).length).toBe(0);
    });

    it("streams a blob larger than one chunk", async () => {
      const s = await fresh();
      const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
      await s.put("big/blob", Readable.from([big.subarray(0, 1_000_000), big.subarray(1_000_000)]));
      expect(await s.stat("big/blob")).toEqual({ bytes: big.length });
      expect((await readBlob(s, "big/blob")).equals(big)).toBe(true);
    });

    it("overwrites in place", async () => {
      const s = await fresh();
      await s.put("k", "first, longer");
      await s.put("k", "second");
      expect((await readBlob(s, "k")).toString()).toBe("second");
      expect(await s.list("")).toEqual(["k"]);
    });

    it("a miss is BlobNotFoundError on get and null on stat", async () => {
      const s = await fresh();
      await expect(s.get("nope/missing")).rejects.toBeInstanceOf(BlobNotFoundError);
      expect(await s.stat("nope/missing")).toBeNull();
    });

    it("a 'directory' is not a blob", async () => {
      const s = await fresh();
      await s.put("dir/child", "x");
      await expect(s.get("dir")).rejects.toBeInstanceOf(BlobNotFoundError);
      expect(await s.stat("dir")).toBeNull();
    });

    it("lists by plain string prefix, sorted", async () => {
      const s = await fresh();
      for (const k of ["runs/b/2", "runs/a/1", "runs/ab/x", "cache/k/1", "runs/a/sub/deep"]) await s.put(k, k);
      expect(await s.list("")).toEqual(["cache/k/1", "runs/a/1", "runs/a/sub/deep", "runs/ab/x", "runs/b/2"]);
      expect(await s.list("runs/a/")).toEqual(["runs/a/1", "runs/a/sub/deep"]);
      expect(await s.list("runs/a")).toEqual(["runs/a/1", "runs/a/sub/deep", "runs/ab/x"]);
      expect(await s.list("runs/c/")).toEqual([]);
      expect(await s.list("nothing")).toEqual([]);
    });

    it("delete removes one blob and tolerates a miss", async () => {
      const s = await fresh();
      await s.put("x/1", "a");
      await s.put("x/2", "b");
      await s.delete("x/1");
      await s.delete("x/1");
      await s.delete("never/was");
      expect(await s.list("x/")).toEqual(["x/2"]);
    });

    it("deletePrefix removes exactly the prefix and counts", async () => {
      const s = await fresh();
      for (const k of ["runs/a/1", "runs/a/sub/2", "runs/ab/3", "runs/b/4"]) await s.put(k, "v");
      expect(await s.deletePrefix("runs/a/")).toBe(2);
      expect(await s.list("")).toEqual(["runs/ab/3", "runs/b/4"]);
      expect(await s.deletePrefix("runs/zzz/")).toBe(0);
      // A re-put after a prefix delete works (the local adapter removed the dir).
      await s.put("runs/a/1", "again");
      expect((await readBlob(s, "runs/a/1")).toString()).toBe("again");
    });

    it("rejects keys no adapter can hold, before any I/O", async () => {
      const s = await fresh();
      for (const bad of ["", "/abs", "a//b", "a/../b", "..", "./a", "a/", "a\\b", "a\u0000b", "x".repeat(1025)]) {
        await expect(s.put(bad, "v"), bad).rejects.toBeInstanceOf(InvalidBlobKeyError);
        await expect(s.get(bad), bad).rejects.toBeInstanceOf(InvalidBlobKeyError);
      }
      await expect(s.list("../")).rejects.toBeInstanceOf(InvalidBlobKeyError);
      await expect(s.deletePrefix("/")).rejects.toBeInstanceOf(InvalidBlobKeyError);
      expect(await s.list("")).toEqual([]);
    });

    it("accepts a file name at the 255-byte filesystem limit", async () => {
      const s = await fresh();
      const key = `long/${"n".repeat(255)}`;
      await s.put(key, "v");
      expect(await s.list("long/")).toEqual([key]);
      expect((await readBlob(s, key)).toString()).toBe("v");
    });

    it("accepts unicode and dotted names", async () => {
      const s = await fresh();
      await s.put("cache/ünïcode/.hidden.json", "u");
      expect(await s.list("cache/")).toEqual(["cache/ünïcode/.hidden.json"]);
    });
  });
}
