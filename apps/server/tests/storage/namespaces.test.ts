import { describe, expect, it, vi } from "vitest";
import type { LoggerPort } from "lastlight-workflow-engine";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { CacheBlobs, RunBlobMissingError, RunBlobs } from "#src/storage/namespaces.js";
import type { BlobStore } from "#src/storage/blob-store.js";

const quietLog = (): LoggerPort & { warn: ReturnType<typeof vi.fn> } =>
  ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) as never;

/** A store whose every call fails — the outage a cache must survive and run state must not hide. */
function brokenStore(): BlobStore {
  const fail = async () => {
    throw new Error("store unreachable");
  };
  return { kind: "memory", put: fail, get: fail, stat: fail, list: fail, delete: fail, deletePrefix: fail };
}

describe("RunBlobs — runs/<runId>/, a miss is loud", () => {
  it("writes under runs/<runId>/ and reads back", async () => {
    const store = new MemoryBlobStore();
    const run = new RunBlobs(store, "run-1");
    await run.put("steps/a.json", "{}");
    expect(await store.list("")).toEqual(["runs/run-1/steps/a.json"]);
    expect((await run.read("steps/a.json")).toString()).toBe("{}");
    expect(await run.exists("steps/a.json")).toBe(true);
    expect(await run.list("steps/")).toEqual(["steps/a.json"]);
  });

  it("a missing blob is a RunBlobMissingError naming the run and the key", async () => {
    const run = new RunBlobs(new MemoryBlobStore(), "run-2");
    const err = await run.read("checkpoint.json").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunBlobMissingError);
    expect(err).toMatchObject({ runId: "run-2", key: "checkpoint.json" });
  });

  it("a failing store propagates — run state never degrades to a miss", async () => {
    await expect(new RunBlobs(brokenStore(), "r").read("x")).rejects.toThrow("store unreachable");
  });

  it("runs never see each other's blobs, even with prefix-sharing ids", async () => {
    const store = new MemoryBlobStore();
    await new RunBlobs(store, "r1").put("x", "1");
    await new RunBlobs(store, "r10").put("x", "10");
    expect(await new RunBlobs(store, "r1").list()).toEqual(["x"]);
    expect(await new RunBlobs(store, "r1").deleteAll()).toBe(1);
    expect(await store.list("")).toEqual(["runs/r10/x"]);
  });

  it("refuses a run id that is not one key segment", () => {
    for (const bad of ["", "a/b", "..", "."]) expect(() => new RunBlobs(new MemoryBlobStore(), bad), bad).toThrow();
  });
});

describe("CacheBlobs — cache/<kind>/, a miss is normal", () => {
  it("reads null on a miss without logging", async () => {
    const log = quietLog();
    const cache = new CacheBlobs(new MemoryBlobStore(), "unit-survey", log);
    expect(await cache.read("a/b.json")).toBeNull();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("writes under cache/<kind>/, reads back, evicts", async () => {
    const store = new MemoryBlobStore();
    const cache = new CacheBlobs(store, "unit-survey", quietLog());
    expect(await cache.write("o/r/k.json", "v")).toBe(true);
    expect(await store.list("")).toEqual(["cache/unit-survey/o/r/k.json"]);
    expect((await cache.read("o/r/k.json"))!.toString()).toBe("v");
    expect(await cache.evict("o/r/k.json")).toBe(true);
    expect(await cache.evict("o/r/k.json")).toBe(false);
  });

  it("a failing store is a logged miss on every call, never a throw", async () => {
    const log = quietLog();
    const cache = new CacheBlobs(brokenStore(), "unit-survey", log);
    expect(await cache.read("k")).toBeNull();
    expect(await cache.write("k", "v")).toBe(false);
    expect(await cache.evict("k")).toBe(false);
    expect(log.warn).toHaveBeenCalledTimes(3);
  });

  it("a bad key is a logged miss too — a cache never fails its caller", async () => {
    const log = quietLog();
    const cache = new CacheBlobs(new MemoryBlobStore(), "k", log);
    expect(await cache.write("../escape", "v")).toBe(false);
    expect(await cache.read("../escape")).toBeNull();
  });
});
