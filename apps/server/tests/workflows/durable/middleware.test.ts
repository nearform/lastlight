/**
 * Core's step middlewares (#435 Phase 1 PR 3, slice 3a): redaction ahead of
 * the blob codec (decisions 18 and 22).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  StepCancelledError,
  composeMiddleware,
  type DurableStep,
  type StepRunOptions,
} from "lastlight-workflow-engine/durable";
import { registerSecret, resetSecretsForTest } from "#src/security/secret-redaction.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import {
  StepOutputIntegrityError,
  blobCodec,
  isBlobRef,
  redaction,
  stepOutputKey,
} from "#src/workflows/durable/middleware.js";

/** A memoizing step port: what the engine records, by step name. */
function memoStep(recorded = new Map<string, unknown>()): DurableStep & { recorded: Map<string, unknown> } {
  return {
    recorded,
    async run(name, fn) {
      if (recorded.has(name)) return recorded.get(name) as never;
      const v = await fn({ signal: new AbortController().signal, attempt: 1 } as never);
      recorded.set(name, v);
      return v;
    },
    waitForSignal: async () => null,
    sleep: async () => {},
  };
}

const OPTS: StepRunOptions = { kind: "step" };
const SECRET = "sk-test-durable-0123456789abcdef";

afterEach(() => resetSecretsForTest());

describe("blobCodec", () => {
  it("stores the output in the run's namespace, records only a ref, and replays the value", async () => {
    const store = new MemoryBlobStore();
    const base = memoStep();
    const first = composeMiddleware(base, [blobCodec(store, "wr-1")]);
    expect(await first.run("github:issue", async () => ({ title: "Bug", labels: ["a"] }), OPTS)).toEqual({
      title: "Bug",
      labels: ["a"],
    });
    const ref = base.recorded.get("github:issue");
    expect(isBlobRef(ref)).toBe(true);
    expect(JSON.stringify(ref)).not.toContain("Bug");

    // A later execution (a fresh codec, as after a restart) replays from the store.
    const replay = composeMiddleware(memoStep(base.recorded), [blobCodec(store, "wr-1")]);
    let ran = false;
    const again = await replay.run("github:issue", async () => ((ran = true), { title: "other" }), OPTS);
    expect(ran).toBe(false);
    expect(again).toEqual({ title: "Bug", labels: ["a"] });
  });

  it("round-trips a step that returns nothing", async () => {
    const store = new MemoryBlobStore();
    const base = memoStep();
    await composeMiddleware(base, [blobCodec(store, "wr-1")]).run("notify:x", async () => undefined, OPTS);
    const replay = composeMiddleware(memoStep(base.recorded), [blobCodec(store, "wr-1")]);
    expect(await replay.run("notify:x", async () => "fresh", OPTS)).toBeUndefined();
  });

  it("fails loudly when a recorded blob is missing or altered", async () => {
    const store = new MemoryBlobStore();
    const base = memoStep();
    await composeMiddleware(base, [blobCodec(store, "wr-1")]).run("s", async () => "v", OPTS);
    const { ref } = (base.recorded.get("s") as { $blob: { ref: string } }).$blob;

    await store.put(`runs/wr-1/${ref}`, Buffer.from(JSON.stringify({ value: "tampered" })));
    await expect(
      composeMiddleware(memoStep(base.recorded), [blobCodec(store, "wr-1")]).run("s", async () => "v", OPTS),
    ).rejects.toBeInstanceOf(StepOutputIntegrityError);

    await store.delete(`runs/wr-1/${ref}`);
    await expect(
      composeMiddleware(memoStep(base.recorded), [blobCodec(store, "wr-1")]).run("s", async () => "v", OPTS),
    ).rejects.toThrow(/missing from the blob store/);
  });

  it("passes a value recorded without the codec through unchanged", async () => {
    const step = composeMiddleware(memoStep(new Map([["old", { inline: true }]])), [blobCodec(new MemoryBlobStore(), "wr-1")]);
    expect(await step.run("old", async () => null, OPTS)).toEqual({ inline: true });
  });

  it("keeps any step name inside one key segment", () => {
    expect(stepOutputKey("survey:src/a.ts", "abc")).toBe("steps/survey%3Asrc%2Fa.ts/abc");
    expect(stepOutputKey("..", "abc")).not.toContain("/../");
  });
});

describe("redaction ahead of the codec", () => {
  it("never writes a known credential into a step output or the blob store", async () => {
    registerSecret(SECRET);
    const store = new MemoryBlobStore();
    const step = composeMiddleware(memoStep(), [redaction(), blobCodec(store, "wr-1")]);
    const out = await step.run("agent:x", async () => ({ output: `token is ${SECRET}` }), OPTS);
    expect(JSON.stringify(out)).not.toContain(SECRET);
    for (const key of await store.list("runs/wr-1/")) {
      expect((await store.get(key)).toString()).not.toContain(SECRET);
    }
  });

  it("redacts a thrown error's message, but lets a cancellation through as itself", async () => {
    registerSecret(SECRET);
    const step = composeMiddleware(memoStep(), [redaction()]);
    await expect(step.run("a", async () => Promise.reject(new Error(`failed with ${SECRET}`)), OPTS)).rejects.toThrow(
      /failed with \[REDACTED\]/,
    );
    const cancelled = new StepCancelledError();
    await expect(step.run("b", async () => Promise.reject(cancelled), OPTS)).rejects.toBe(cancelled);
  });
});
