import { describe, it, expect, vi } from "vitest";

const logSpy = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), fatal: vi.fn() }));
vi.mock("#src/logging/logger.js", () => ({ logger: () => logSpy }));

import { makeTestDb } from "../helpers/state-db.js";
import { CronScheduler } from "#src/cron/scheduler.js";

const EVERY_SECOND = "* * * * * *";

describe("CronScheduler — state storage not writable", () => {
  it("skips a tick instead of running the job, and says why", async () => {
    const db = await makeTestDb();
    const runner = vi.fn(async () => undefined);
    const storage = { check: vi.fn(async () => ({ writable: false, reason: "EROFS" })) };
    const scheduler = new CronScheduler(db, runner, storage);
    try {
      scheduler.register({ name: "pick-up", schedule: EVERY_SECOND, workflow: "build", context: {} });
      const deadline = Date.now() + 2500;
      while (storage.check.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      scheduler.stopAll();
    }

    expect(storage.check).toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    expect(logSpy.warn).toHaveBeenCalledWith(
      expect.stringContaining("state storage"),
      expect.objectContaining({ job: "pick-up" }),
    );
  });
});
