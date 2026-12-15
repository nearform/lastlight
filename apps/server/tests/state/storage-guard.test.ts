/**
 * The state storage guard. 2026-12-05: the host disk filled, Last Light's state
 * image went read-only, and the harness kept firing crons and dispatching work
 * for 3.5 hours, every write failing (EROFS, SQLITE_IOERR) and a run stranded
 * as "running". The guard notices that the state directory cannot be written
 * so new work pauses and /health says so, and clears itself once writes work.
 */
import { describe, it, expect, vi } from "vitest";
import { mkdtempSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStorageGuard } from "#src/state/storage-guard.js";

const erofs = () => Object.assign(new Error("EROFS: read-only file system, open '/x'"), { code: "EROFS" });

function logSpy() {
  return { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
}

describe("createStorageGuard", () => {
  it("reports a writable state directory as writable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lastlight-guard-"));
    const guard = createStorageGuard({ dir, log: logSpy() });

    expect(await guard.check()).toMatchObject({ writable: true });
  });

  it("reports the write error when the probe fails, and logs it once", async () => {
    const log = logSpy();
    let clock = 0;
    const guard = createStorageGuard({
      dir: "/state",
      ttlMs: 10,
      now: () => clock,
      probe: async () => {
        throw erofs();
      },
      log,
    });

    const first = await guard.check();
    clock += 20;
    const second = await guard.check();

    expect(first.writable).toBe(false);
    expect(first.reason).toContain("EROFS");
    expect(second.writable).toBe(false);
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it("clears itself once a write succeeds again", async () => {
    const log = logSpy();
    let clock = 0;
    let broken = true;
    const guard = createStorageGuard({
      dir: "/state",
      ttlMs: 10,
      now: () => clock,
      probe: async () => {
        if (broken) throw erofs();
      },
      log,
    });

    expect((await guard.check()).writable).toBe(false);
    broken = false;
    clock += 20;
    expect((await guard.check()).writable).toBe(true);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it("probes at most once per ttl", async () => {
    let clock = 0;
    const probe = vi.fn(async () => undefined);
    const guard = createStorageGuard({ dir: "/state", ttlMs: 30_000, now: () => clock, probe, log: logSpy() });

    await guard.check();
    clock += 1_000;
    await guard.check();
    clock += 30_000;
    await guard.check();

    expect(probe).toHaveBeenCalledTimes(2);
  });
});
