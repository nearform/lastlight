import { describe, expect, it } from "vitest";
import { runHostCommand } from "#src/sandbox/sandbox.js";

/**
 * The in-process backends' (`none`, `gondolin`) bash-phase runner. It was a
 * `spawnSync`, which froze the whole harness process for the command's
 * duration; the load-bearing property is that the event loop stays free.
 */
describe("runHostCommand", () => {
  it("does not block the event loop while the command runs", async () => {
    // A blocked loop (the old spawnSync) gives exactly 0 ticks: the interval
    // cannot fire until the command returns, and the await resumes on a
    // microtask. Any count above that proves the loop ran; asking for more
    // only measured how starved the machine was.
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const r = await runHostCommand("sleep 1; echo done", { env: process.env, timeoutMs: 30_000 });
    clearInterval(timer);
    expect(r).toEqual({ exitCode: 0, stdout: "done\n", stderr: "", timedOut: false });
    expect(ticks).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it("reports the exit status and stderr", async () => {
    const r = await runHostCommand("echo oops >&2; exit 3", { env: process.env, timeoutMs: 10_000 });
    expect(r).toEqual({ exitCode: 3, stdout: "", stderr: "oops\n", timedOut: false });
  });

  it("kills on timeout and says so", async () => {
    const r = await runHostCommand("sleep 60", { env: process.env, timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBe(124);
  }, 60_000);

  it("kills the command's children on timeout, not just the shell", async () => {
    // A compound command makes every shell FORK `sleep` rather than exec it (a
    // lone `sleep 5` is exec'd by bash but forked by dash, which is why the test
    // above passed on macOS and hung on Linux CI). Killing only `sh` orphans the
    // child, which holds stdout/stderr open, so the call would not return until
    // the child exited on its own. The child sleeps 60 s and the bound is
    // 30 s, so a pass is decided by the kill, never by how fast the machine
    // spawned the shell.
    const started = Date.now();
    const r = await runHostCommand("sleep 60; echo done", { env: process.env, timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(r.stdout).not.toContain("done");
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 90_000);

  it("runs in the given cwd", async () => {
    const r = await runHostCommand("pwd", { cwd: "/", env: process.env, timeoutMs: 10_000 });
    expect(r.stdout.trim()).toBe("/");
  });
});

describe("runHostCommand — abort signal (#435)", () => {
  it("kills the command's process group when the signal aborts, reporting exit 130", async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 100);
    // 60 s child, 30 s bound: decided by the kill, not by spawn latency.
    const r = await runHostCommand("sleep 60; echo done", { env: process.env, timeoutMs: 120_000, signal: controller.signal });
    expect(r.exitCode).toBe(130);
    expect(r.timedOut).toBe(false);
    expect(r.stdout).not.toContain("done");
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 90_000);

  it("an already-aborted signal kills the command at once", async () => {
    const controller = new AbortController();
    controller.abort();
    const r = await runHostCommand("sleep 60", { env: process.env, timeoutMs: 120_000, signal: controller.signal });
    expect(r.exitCode).toBe(130);
  }, 90_000);
});
