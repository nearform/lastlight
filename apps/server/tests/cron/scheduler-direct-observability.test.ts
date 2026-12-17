import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { CronScheduler } from "#src/cron/scheduler.js";
import { logger } from "#src/logging/logger.js";
import type { StateDb } from "#src/state/db.js";
import { makeTestDb } from "../helpers/state-db.js";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

function cronLog() {
  return logger("cron") as unknown as { info: Mock; error: Mock };
}

/** Fire a tick deterministically instead of waiting on the schedule. croner
 *  exposes `trigger()`; `jobs` is TS-private, which is compile-time only. */
function fire(scheduler: CronScheduler, name: string): Promise<void> {
  const jobs = (scheduler as unknown as { jobs: Map<string, { trigger: () => Promise<void> }> })
    .jobs;
  const job = jobs.get(name);
  expect(job, `no cron registered as "${name}"`).toBeDefined();
  return job!.trigger();
}

/** A scheduler over a real in-memory db, so the `cron_runs` rows are real. */
async function makeScheduler(db?: StateDb): Promise<CronScheduler> {
  return new CronScheduler(db ?? (await makeTestDb()), async () => {});
}

// Far-future pattern: nothing fires on its own, so every tick in these tests is
// one we triggered.
const NEVER = "0 0 1 1 *";

describe("registerDirect observability", () => {
  beforeEach(() => {
    const log = cronLog();
    log.info.mockClear();
    log.error.mockClear();
  });

  it("logs that the job ran, matching register()'s tick logging", async () => {
    // Without this, a direct job is silent between "Registered" and a throw, so
    // a working job and a dead one look identical.
    const scheduler = await makeScheduler();
    const handler = vi.fn().mockResolvedValue(undefined);
    scheduler.registerDirect({ name: "sweep", schedule: NEVER, handler });

    await fire(scheduler, "sweep");

    expect(handler).toHaveBeenCalledOnce();
    expect(cronLog().info).toHaveBeenCalledWith("Running", { job: "sweep" });
    scheduler.stopAll();
  });

  it("logs the overlap skip instead of returning silently", async () => {
    // A direct job wedged in `running` would otherwise be skipped on every
    // subsequent tick forever with no signal at all.
    const scheduler = await makeScheduler();
    let release!: () => void;
    const handler = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    scheduler.registerDirect({ name: "sweep", schedule: NEVER, handler });

    const first = fire(scheduler, "sweep"); // still in flight
    // The tick awaits its ledger row before calling the handler; wait for the
    // handler itself (an event, not a sleep) so the overlap is real.
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    await fire(scheduler, "sweep"); // overlaps

    expect(handler).toHaveBeenCalledOnce(); // the second tick did not run it
    expect(cronLog().info).toHaveBeenCalledWith("Skipping — still running from previous tick", {
      job: "sweep",
    });

    release();
    await first;
    scheduler.stopAll();
  });

  it("logs a throwing handler and releases the overlap latch", async () => {
    // The latch must clear on the failure path too, or one throw wedges the job
    // permanently — the silent-stall this logging exists to surface.
    const scheduler = await makeScheduler();
    const handler = vi.fn().mockRejectedValue(new Error("boom"));
    scheduler.registerDirect({ name: "sweep", schedule: NEVER, handler });

    await fire(scheduler, "sweep");
    expect(cronLog().error).toHaveBeenCalledWith(
      "Job failed",
      expect.objectContaining({ job: "sweep" }),
    );

    await fire(scheduler, "sweep");
    expect(handler).toHaveBeenCalledTimes(2); // not wedged
    scheduler.stopAll();
  });

  it("writes a cron_runs row per fire and logs completion (#346)", async () => {
    const db = await makeTestDb();
    const scheduler = await makeScheduler(db);
    scheduler.registerDirect({ name: "sandbox-sweep", schedule: NEVER, handler: async () => {} });

    await fire(scheduler, "sandbox-sweep");

    const row = (await db.cronRuns.latestByCron()).get("sandbox-sweep");
    expect(row).toMatchObject({ cronName: "sandbox-sweep", handler: "sandbox-sweep", source: "schedule", status: "ok" });
    expect(cronLog().info).toHaveBeenCalledWith("Completed", expect.objectContaining({ job: "sandbox-sweep" }));
    scheduler.stopAll();
  });

  it("records a failed fire, so the consecutive-failure alert can count it", async () => {
    const db = await makeTestDb();
    const scheduler = await makeScheduler(db);
    scheduler.registerDirect({
      name: "feedback-poll",
      schedule: NEVER,
      handler: async () => {
        throw new Error("graphql down");
      },
    });

    for (let i = 0; i < 3; i++) await fire(scheduler, "feedback-poll");

    const row = (await db.cronRuns.latestByCron()).get("feedback-poll");
    expect(row).toMatchObject({ status: "failed", error: "graphql down" });
    expect(await db.cronRuns.recentFailures("feedback-poll")).toBe(3);
    expect(cronLog().error).toHaveBeenCalledWith(
      "ALERT: job has failed consecutively",
      expect.objectContaining({ job: "feedback-poll", failures: 3 }),
    );
    scheduler.stopAll();
  });

  it("still runs the job when the ledger cannot be written", async () => {
    const db = await makeTestDb();
    vi.spyOn(db.cronRuns, "start").mockRejectedValue(new Error("SQLITE_BUSY"));
    const scheduler = await makeScheduler(db);
    const handler = vi.fn().mockResolvedValue(undefined);
    scheduler.registerDirect({ name: "sandbox-sweep", schedule: NEVER, handler });

    await fire(scheduler, "sandbox-sweep");

    expect(handler).toHaveBeenCalledOnce();
    scheduler.stopAll();
  });
});
