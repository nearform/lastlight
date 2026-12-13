import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { LocalBlobStore } from "#src/storage/local-blob-store.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { readBlob } from "#src/storage/blob-store.js";
import { describeBlobStoreConformance } from "./blob-store-conformance.js";

const tmp = () => mkdtempSync(join(tmpdir(), "ll-blobs-"));

describeBlobStoreConformance("memory", () => new MemoryBlobStore());
describeBlobStoreConformance("local", () => new LocalBlobStore(tmp()));

describe("LocalBlobStore specifics", () => {
  it("maps keys straight onto the directory tree", async () => {
    const root = tmp();
    await new LocalBlobStore(root).put("runs/r1/steps/a.json", "{}");
    expect(readFileSync(join(root, "runs", "r1", "steps", "a.json"), "utf8")).toBe("{}");
  });

  it("a failed stream write leaves no blob and no temp file", async () => {
    const root = tmp();
    const s = new LocalBlobStore(root);
    await s.put("k/v", "old");
    const failing = new Readable({
      read() {
        this.push(Buffer.from("partial"));
        this.destroy(new Error("boom"));
      },
    });
    await expect(s.put("k/v", failing)).rejects.toThrow("boom");
    expect((await readBlob(s, "k/v")).toString()).toBe("old");
    expect(readdirSync(join(root, "k"))).toEqual(["v"]);
  });

  it("never lists a temp file left by a crash", async () => {
    const root = tmp();
    const s = new LocalBlobStore(root);
    await s.put("k/v", "x");
    writeFileSync(join(root, "k", ".0123456789abcdef0123456789abcdef.blobtmp"), "half");
    expect(await s.list("")).toEqual(["k/v"]);
  });

  it("resolves a function root on every call", async () => {
    let root = tmp();
    const s = new LocalBlobStore(() => root);
    await s.put("a", "1");
    root = tmp();
    expect(await s.list("")).toEqual([]);
  });
});
