/**
 * `kill -9` mid-step, then reclaim by another worker (#435 Phase 1 PR 3,
 * slice 5; ported from Spike C).
 *
 * A child process (fixtures/crash-child.ts, under tsx) runs `crashy` on the
 * database and hangs inside step `b`. The parent SIGKILLs it there, then starts
 * its own engine worker on the same database ("the next deploy"). Once the dead
 * worker's lease lapses the run is reclaimed and finishes.
 *
 * Asserts: `a` is not re-run, only the in-flight `b` is, then `c`; the dead
 * worker's open `executions` row for `b` is closed as stale and exactly one
 * successful row per step remains.
 *
 * Two OS processes on one database, so SQLite (a file) and real Postgres
 * (`PG_INTEGRATION=1`) — PGlite is a single in-process instance.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { resetRunEnginesForTest, StateDb } from "#src/state/db.js";
import { rows as sqlRows, run as runSql } from "#src/state/dialect.js";
import { makePgClient } from "#src/state/pg-client.js";
import {
  CRASH_RUN_ID,
  CRASH_TRIGGER,
  crashAgent,
  crashRuntime,
  crashSandboxes,
  sessionCrashRuntime,
} from "./fixtures/crash-workflow.js";

const LEASE_MS = 2_000;
const SERVER_DIR = fileURLToPath(new URL("../../../", import.meta.url));
const CHILD = fileURLToPath(new URL("./fixtures/crash-child.ts", import.meta.url));
const pgEnabled = process.env.PG_INTEGRATION === "1";
const PG_BASE = process.env.PG_TEST_URL?.trim() || "postgres://postgres:postgres@localhost:5432/postgres";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  resetRunEnginesForTest();
});

async function until<T>(what: string, fn: () => Promise<T | undefined>, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A fresh database: a temp SQLite file, or a new database on the Postgres server. */
async function freshDatabase(leg: "sqlite" | "postgres", dir: string): Promise<string> {
  if (leg === "sqlite") return join(dir, "state.db");
  const admin = await makePgClient(PG_BASE, "pg", { poolMax: 1 });
  const name = `ll_crash_${process.pid}_${Date.now()}`;
  await runSql(admin.client, sql.raw(`CREATE DATABASE "${name}"`));
  cleanup.push(async () => {
    await runSql(admin.client, sql.raw(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)).catch(() => {});
    await admin.close();
  });
  return PG_BASE.replace(/\/[^/?]*(\?|$)/, `/${name}$1`);
}

/** Run a crash child on `url` until `ready` holds, then SIGKILL it. */
async function runChildUntil(url: string, dir: string, mode: "steps" | "session", ready: () => Promise<boolean>): Promise<void> {
  let stderr = "";
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, url, dir, String(LEASE_MS), mode], {
    cwd: SERVER_DIR,
    env: { ...process.env, LOG_LEVEL: "warn" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.on("data", (b) => (stderr += String(b)));
  cleanup.push(() => child.kill("SIGKILL"));
  const exited = new Promise((r) => child.on("exit", r));
  await until(`the child to reach the kill point (${mode})`, async () => {
    if (child.exitCode !== null) throw new Error(`child exited early (${child.exitCode}):\n${stderr}`);
    return (await ready()) ? true : undefined;
  });
  child.kill("SIGKILL");
  await exited;
}

const LEGS: Array<"sqlite" | "postgres"> = ["sqlite", ...(pgEnabled ? (["postgres"] as const) : [])];

for (const leg of LEGS) {
  describe(`kill -9 reclaim on ${leg}`, () => {
    it(
      "a run killed mid-step is reclaimed after the lease, re-runs only that step, and leaves one live row per step",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "ll-durable-crash-"));
        cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
        const url = await freshDatabase(leg, dir);
        const db = await StateDb.open(url);
        cleanup.push(() => db.close());
        await db.runs.createRun({
          id: CRASH_RUN_ID,
          workflowName: "crashy",
          triggerId: CRASH_TRIGGER,
          owner: "o",
          repo: "r",
          issueNumber: 9,
          currentPhase: "running",
          status: "running",
          startedAt: new Date().toISOString(),
          engine: "durable",
        });
        const rows = () => db.executions.getExecutionsForWorkflowRun(CRASH_RUN_ID, CRASH_TRIGGER, "crashy");
        const calls = () => {
          try {
            return readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n");
          } catch {
            return [];
          }
        };

        // ── The worker process: runs until it hangs inside `b` ─────────────
        await runChildUntil(url, dir, "steps", async () => !!(await rows()).find((x) => x.skill === "crashy:b")?.sessionId);
        const inflight = (await rows()).find((x) => x.skill === "crashy:b")!;
        expect(inflight.finishedAt).toBeUndefined();
        expect(calls()).toEqual(["child a", "child b"]);

        // ── A fresh worker over the same database ("the next deploy") ──────
        const { engine, runtime } = crashRuntime(db, crashAgent(dir, "parent"), LEASE_MS);
        cleanup.push(() => engine.stop());
        // Idempotent on the row id: returns the run the child started.
        const { engineRunId } = await runtime.start("crashy", { runId: CRASH_RUN_ID, vars: { owner: "o", repo: "r" } });
        await engine.startWorker();
        const snap = await until("the reclaimed run to finish", async () => {
          const s = await engine.snapshot(engineRunId);
          return s && s.status !== "running" && s.status !== "pending" ? s : undefined;
        });

        expect(snap.status, snap.error).toBe("completed");
        expect(calls()).toEqual(["child a", "child b", "parent b", "parent c"]);
        const bySkill = (skill: string) => rows().then((rs) => rs.filter((r) => r.skill === skill));
        expect((await bySkill("crashy:a")).map((r) => r.success)).toEqual([true]);
        const b = await bySkill("crashy:b");
        expect(b).toHaveLength(2);
        // The dead worker's row is closed, not left "running" forever.
        expect(b.find((r) => r.sessionId === "child-b")).toMatchObject({ success: false });
        expect(b.find((r) => r.sessionId === "parent-b")).toMatchObject({ success: true });
        expect((await bySkill("crashy:c")).map((r) => r.success)).toEqual([true]);
        expect((await rows()).filter((r) => r.finishedAt === undefined)).toEqual([]);
      },
      90_000,
    );

    it(
      "a run killed inside a parallel sandbox session reopens ONE session and re-runs only the unfinished turn",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "ll-durable-crash-session-"));
        cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
        const url = await freshDatabase(leg, dir);
        const db = await StateDb.open(url);
        cleanup.push(() => db.close());
        await db.runs.createRun({
          id: CRASH_RUN_ID,
          workflowName: "session-crashy",
          triggerId: CRASH_TRIGGER,
          owner: "o",
          repo: "r",
          issueNumber: 9,
          currentPhase: "running",
          status: "running",
          startedAt: new Date().toISOString(),
          engine: "durable",
        });
        const calls = () => {
          try {
            return readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n");
          } catch {
            return [];
          }
        };

        // Kill once turn a's result is recorded by the engine and turn b is running.
        await runChildUntil(url, dir, "session", async () => {
          const steps = await sqlRows<{ step_name: string; status: string }>(db.client, sql.raw("SELECT step_name, status FROM ow_step_attempts"));
          const a = steps.some((r) => r.step_name === "site-a" && r.status === "completed");
          return a && calls().includes("child agent b");
        });
        expect(calls().filter((c) => c.startsWith("child")).sort()).toEqual(["child agent a", "child agent b", "child open"]);

        const { engine, runtime } = sessionCrashRuntime(db, crashSandboxes(dir, "parent"), dir, LEASE_MS);
        cleanup.push(() => engine.stop());
        const { engineRunId } = await runtime.start("session-crashy", { runId: CRASH_RUN_ID, vars: { owner: "o", repo: "r" } });
        await engine.startWorker();
        const snap = await until("the reclaimed run to finish", async () => {
          const s = await engine.snapshot(engineRunId);
          return s && s.status !== "running" && s.status !== "pending" ? s : undefined;
        });
        expect(snap.status, snap.error).toBe("completed");
        // One fresh provision, and only the turn that never finished.
        expect(calls().filter((c) => c.startsWith("parent"))).toEqual(["parent open", "parent agent b"]);
      },
      90_000,
    );
  });
}
