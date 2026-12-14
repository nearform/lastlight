/**
 * Load (#435 Phase 1 exit gate; ported from Spike A's "hammer").
 *
 * Eight runs on one engine worker (concurrency 4, a short lease, so heartbeats
 * contend for the database) while Last Light floods the same database with its
 * own writes: inserts, read-modify-write updates and the transactional
 * `finishRun`. On every leg: none of those writes fails (no `SQLITE_BUSY`), the
 * engine logs no error, nothing hangs, and every step body runs exactly once.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { Json } from "lastlight-workflow-engine/durable";
import { OpenWorkflowEngine } from "#src/workflows/durable/engine/index.js";
import { LEGS } from "./support/legs.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RUNS = 8;
const STEPS = ["one", "two", "three", "four"];

for (const leg of LEGS) {
  describe(`load on ${leg.name}`, () => {
    it(
      "concurrent runs beside a flood of store writes: no write fails, no engine error, every step once",
      async () => {
        const db = await leg.open();
        const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const engine = new OpenWorkflowEngine(db, { concurrency: 4, leaseDurationMs: 800, cancelPollMs: 100, log: log as unknown as LoggerPort });
        const executed = new Map<string, number>();
        engine.register("loaded", "1", async (step, { input }) => {
          const out: Json[] = [];
          for (const name of STEPS) {
            out.push(
              await step.run(
                name,
                async () => {
                  const key = `${String(input)}:${name}`;
                  executed.set(key, (executed.get(key) ?? 0) + 1);
                  await sleep(50);
                  return key;
                },
                { kind: "step" },
              ),
            );
          }
          return out;
        });

        let writes = 0;
        const errors: string[] = [];
        let done = false;
        const flood = (async () => {
          let i = 0;
          while (!done) {
            const batch = Array.from({ length: 10 }, async () => {
              const id = `ll-${i++}`;
              await db.runs.createRun({ id, workflowName: "other", triggerId: `o/r#${i}`, owner: "o", repo: "r", currentPhase: "start", status: "running", startedAt: new Date().toISOString() });
              await db.runs.mergeScratch(id, { n: i });
              const ex = randomUUID();
              await db.executions.recordStart({ id: ex, triggerType: "api", triggerId: id, skill: "flood", startedAt: new Date().toISOString(), workflowRunId: id });
              await db.executions.recordFinish(ex, { success: true });
              await db.runs.finishRun(id, "succeeded");
              writes += 5;
            });
            for (const r of await Promise.allSettled(batch)) if (r.status === "rejected") errors.push(String((r.reason as Error)?.message ?? r.reason));
            // libsql's local client can settle synchronously: yield a macrotask so
            // the loop never starves the engine's timers (heartbeats, polls).
            await new Promise((r) => setImmediate(r));
          }
        })();

        try {
          const runIds = await Promise.all(Array.from({ length: RUNS }, (_, i) => engine.start("loaded", `task-${i}`)));
          await engine.startWorker();
          for (const deadline = Date.now() + 60_000; ; ) {
            const snaps = await Promise.all(runIds.map((id) => engine.snapshot(id)));
            if (snaps.every((s) => s && s.status !== "running" && s.status !== "pending")) {
              expect(snaps.map((s) => s?.status)).toEqual(runIds.map(() => "completed"));
              break;
            }
            if (Date.now() > deadline) throw new Error(`runs did not finish: ${snaps.map((s) => s?.status).join(",")}`);
            await sleep(50);
          }
        } finally {
          done = true;
          await flood;
          await engine.stop();
          if (leg.name === "sqlite") await db.close();
        }

        expect(errors).toEqual([]);
        expect(writes).toBeGreaterThan(100);
        expect(log.error).not.toHaveBeenCalled();
        expect(executed.size).toBe(RUNS * STEPS.length);
        expect([...executed.values()].every((n) => n === 1)).toBe(true);
      },
      90_000,
    );
  });
}
