import { describe, it, expect, vi } from "vitest";
import { requeueOnBackpressure } from "#src/workflows/backpressure-requeue.js";
import { MAX_USAGE_LIMIT_REQUEUES } from "#src/engine/claude-code/model-ref.js";
import type { StateDb } from "#src/state/db.js";

function fakeDb(limit: "requeued" | "capped" | "lost") {
  const runs = {
    requeueRunning: vi.fn(async () => 1),
    requeueForUsageLimit: vi.fn(async () => limit),
    finishRun: vi.fn(async () => undefined),
  };
  return { db: { runs } as unknown as Pick<StateDb, "runs">, runs };
}

describe("requeueOnBackpressure", () => {
  it("requeues a capacity wait without a cap", async () => {
    const { db, runs } = fakeDb("capped");
    expect(await requeueOnBackpressure(db, "r1", undefined)).toBe("requeued");
    expect(runs.requeueRunning).toHaveBeenCalledWith("r1");
    expect(runs.requeueForUsageLimit).not.toHaveBeenCalled();
  });

  it("requeues a usage-limit wait under the cap", async () => {
    const { db, runs } = fakeDb("requeued");
    expect(await requeueOnBackpressure(db, "r1", "2026-11-04T15:00:00.000Z")).toBe("requeued");
    expect(runs.requeueForUsageLimit).toHaveBeenCalledWith("r1", "2026-11-04T15:00:00.000Z", MAX_USAGE_LIMIT_REQUEUES);
    expect(runs.finishRun).not.toHaveBeenCalled();
  });

  it("fails the run, saying why, once the cap is reached", async () => {
    const { db, runs } = fakeDb("capped");
    expect(await requeueOnBackpressure(db, "r1", "2026-11-04T15:00:00.000Z")).toBe("capped");
    expect(runs.finishRun).toHaveBeenCalledWith("r1", "failed", {
      error: expect.stringContaining("usage limit") as unknown as string,
    });
  });
});
