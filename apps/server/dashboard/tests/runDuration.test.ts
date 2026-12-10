/**
 * The displayed run duration (`lib/run-duration.ts`), shared by the runs list
 * and the home-page panel. The regression guard for #519: the duration a human
 * sees is anchored on the run's real start and must not move when a run is
 * requeued (retry / backpressure / approval-at-cap), which only re-stamps the
 * admission enqueue clock.
 */
import { describe, expect, it } from "vitest";
import { elapsedMs, liveElapsedMs, finishedDurationMs } from "../src/lib/run-duration";

describe("run-duration", () => {
  it("measures a finished run from start to finish", () => {
    expect(
      finishedDurationMs({ startedAt: "2024-01-01T00:00:00.000Z", finishedAt: "2024-01-01T00:05:00.000Z" }),
    ).toBe(5 * 60_000);
  });

  it("shows no settled duration while a run is still running", () => {
    expect(finishedDurationMs({ startedAt: "2024-01-01T00:00:00.000Z", updatedAt: "2024-01-01T00:05:00.000Z" })).toBeNull();
  });

  it("measures a live run from its start to its last update", () => {
    expect(
      liveElapsedMs({ startedAt: "2024-01-01T00:00:00.000Z", updatedAt: "2024-01-01T01:00:00.000Z" }),
    ).toBe(3_600_000);
  });

  it("anchors on started_at, so a requeue does not move the DISPLAYED duration (#519)", () => {
    const startedAt = "2024-01-01T00:00:00.000Z";
    // BEFORE: a run that has been running for an hour.
    const before = liveElapsedMs({ startedAt, updatedAt: "2024-01-01T01:00:00.000Z" });
    // AFTER approve→admit / backpressure: the backend preserved started_at and
    // only moved the enqueue clock; updatedAt ticks forward a little. The shown
    // duration grows with real time but never RESETS toward zero.
    const after = liveElapsedMs({
      startedAt,
      updatedAt: "2024-01-01T01:01:00.000Z",
      // A fresh enqueue clock the helper must ignore entirely.
      enqueuedAt: "2024-01-01T01:00:30.000Z",
    } as never);
    expect(before).toBe(3_600_000);
    expect(after).toBeGreaterThanOrEqual(before);
    // If the duration had been anchored on the ~now enqueue clock (or started_at
    // had been re-stamped), `after` would collapse to ~0 — this is the guard.
    expect(after).toBeGreaterThanOrEqual(3_600_000);
  });

  it("never renders a negative duration from clock skew", () => {
    expect(elapsedMs("2024-01-01T00:00:05.000Z", "2024-01-01T00:00:00.000Z")).toBe(0);
  });
});
