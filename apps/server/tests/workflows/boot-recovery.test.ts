/**
 * Boot recovery for queued runs (`refreshQueuedRuns`): a run left `queued` when
 * the harness died is re-stamped so the AdmissionController promotes it,
 * instead of being TTL-reaped to a non-retryable `cancelled`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { registerRunEngine, resetRunEnginesForTest, type StateDb } from "#src/state/db.js";
import { makeTestDb } from "../helpers/state-db.js";
import { refreshQueuedRuns } from "#src/workflows/boot-recovery.js";

const STALE = () => new Date(Date.now() - 3_600_000).toISOString(); // 60 min ago

async function seed(db: StateDb, id: string, status: "queued" | "running" | "paused", startedAt: string, engine?: string) {
  await db.runs.createRun({
    id,
    workflowName: "build",
    triggerId: `acme/widgets#${id}`,
    currentPhase: "architect",
    status,
    startedAt,
    ...(engine ? { engine } : {}),
  });
}

describe("refreshQueuedRuns — durable runs this build owns", () => {
  let db: StateDb;

  beforeEach(async () => {
    registerRunEngine("durable");
    db = await makeTestDb();
  });
  afterEach(() => resetRunEnginesForTest());

  it("re-stamps a stale queued run's clock so admission can promote it, keeping its real start", async () => {
    const stale = STALE();
    await seed(db, "q1", "queued", stale, "durable");

    expect(await refreshQueuedRuns(db)).toBe(1);

    const r = (await db.runs.getRun("q1"))!;
    // Still queued (not dropped to cancelled) with a fresh ENQUEUE clock, so the
    // next admission sweep won't instantly TTL-expire it...
    expect(r.status).toBe("queued");
    expect(Date.parse(r.enqueuedAt!)).toBeGreaterThan(Date.parse(stale));
    // ...while the run's real start is preserved (#519 — durations read it).
    expect(r.startedAt).toBe(stale);
  });

  it("leaves running and paused runs alone (the engine worker and the approval own them)", async () => {
    const stale = STALE();
    await seed(db, "r1", "running", stale, "durable");
    await seed(db, "p1", "paused", stale, "durable");

    expect(await refreshQueuedRuns(db)).toBe(0);

    const running = (await db.runs.getRun("r1"))!;
    expect(running.status).toBe("running");
    expect(running.restartCount).toBe(0);
    expect((await db.runs.getRun("p1"))!.status).toBe("paused");
  });
});

describe("refreshQueuedRuns — runs another engine owns (rollback guard, #435)", () => {
  let db: StateDb;

  beforeEach(async () => {
    db = await makeTestDb();
  });

  it("leaves a newer engine's queued run exactly as it was", async () => {
    const stale = STALE();
    await seed(db, "q-foreign", "queued", stale, "a-newer-engine");

    expect(await refreshQueuedRuns(db)).toBe(0);

    const queued = (await db.runs.getRun("q-foreign"))!;
    expect(queued.status).toBe("queued");
    expect(queued.enqueuedAt ?? queued.startedAt).toBe(stale);
  });
});
