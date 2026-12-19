/**
 * The OpenWorkflow adapter beyond the conformance suite (#435 Phase 1 PR 3):
 * how it reads a run's status, maps policies and logs, and how cancellation
 * reaches a step on another worker.
 */
import { describe, expect, it, vi } from "vitest";
import type { LoggerPort } from "lastlight-workflow-engine";
import { StepCancelledError, isCancellation } from "lastlight-workflow-engine/durable";
import {
  OpenWorkflowEngine,
  engineStatus,
  owLogger,
  owRetryPolicy,
} from "#src/workflows/durable/engine/index.js";
import { LEGS } from "./support/legs.js";
import { REDACTED, registerSecret } from "#src/security/secret-redaction.js";

const DB_CASE_TIMEOUT_MS = 30_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("engineStatus", () => {
  const now = Date.parse("2026-12-14T10:00:00.000Z");
  const idle = (availableAt: string) => ({ status: "running" as const, workerId: null, availableAt: new Date(availableAt) });

  it("calls a run parked while it is scheduled for its earliest wait deadline", () => {
    const deadline = Date.parse("2026-12-14T11:00:00.000Z");
    expect(engineStatus(idle("2026-12-14T11:00:00.000Z"), [deadline, deadline + 1_000], now)).toBe("parked");
  });

  it("calls a just-woken run running even when the database clock is ahead of ours", () => {
    // A signal moves availableAt to the database's now; here that is 80 ms
    // ahead of this process, and the wait's own deadline is a year out.
    const deadline = Date.parse("2027-12-14T10:00:00.000Z");
    expect(engineStatus(idle("2026-12-14T10:00:00.080Z"), [deadline], now)).toBe("running");
  });

  it("calls a run whose wait deadline has passed running, so a worker claims it", () => {
    const deadline = Date.parse("2026-12-14T09:59:59.000Z");
    expect(engineStatus(idle("2026-12-14T09:59:59.000Z"), [deadline], now)).toBe("running");
  });

  it("maps the terminal and queued statuses", () => {
    const row = (status: "completed" | "succeeded" | "failed" | "canceled" | "pending") => ({
      status,
      workerId: null,
      availableAt: null,
    });
    expect(engineStatus(row("completed"), [], now)).toBe("completed");
    expect(engineStatus(row("succeeded"), [], now)).toBe("completed");
    expect(engineStatus(row("failed"), [], now)).toBe("failed");
    expect(engineStatus(row("canceled"), [], now)).toBe("cancelled");
    expect(engineStatus(row("pending"), [], now)).toBe("pending");
  });
});

describe("owRetryPolicy", () => {
  it("is one attempt when unset, never OpenWorkflow's default of 10", () => {
    expect(owRetryPolicy(undefined)).toEqual({ maximumAttempts: 1 });
  });

  it("floors maximumAttempts at 1, because 0 means unlimited to OpenWorkflow", () => {
    expect(owRetryPolicy({ maximumAttempts: 0 }).maximumAttempts).toBe(1);
  });

  it("passes the backoff fields through", () => {
    expect(owRetryPolicy({ maximumAttempts: 3, initialInterval: "5s", backoffCoefficient: 2, maximumInterval: "1m" })).toEqual({
      maximumAttempts: 3,
      initialInterval: "5s",
      backoffCoefficient: 2,
      maximumInterval: "1m",
    });
  });
});

describe("owLogger", () => {
  it("routes OpenWorkflow's console-shaped calls to the structured logger, the Error as err", () => {
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as LoggerPort;
    const boom = new Error("heartbeat lost");
    owLogger(log).error("Heartbeat failed:", boom, { runId: "r1" });
    owLogger(log).info("worker started");
    expect(log.error).toHaveBeenCalledWith("Heartbeat failed:", { err: boom, args: [{ runId: "r1" }] });
    expect(log.info).toHaveBeenCalledWith("worker started", undefined);
  });
});

/** Tick `engine` until the run is no longer running or pending. */
async function settle(engine: OpenWorkflowEngine, runId: string) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const snap = await engine.snapshot(runId);
    if (snap && snap.status !== "running" && snap.status !== "pending") return snap;
    if (Date.now() > deadline) throw new Error(`run ${runId} did not settle (${snap?.status})`);
    await engine.tick();
    await sleep(10);
  }
}

for (const leg of LEGS) {
  describe(`cancellation on ${leg.name}`, () => {
    it(
      "reaches a step executing on another worker through its cancel watcher",
      async () => {
        const db = await leg.open();
        let reason: unknown;
        let entered!: () => void;
        const inStep = new Promise<void>((r) => (entered = r));
        let aborted!: () => void;
        const stepAborted = new Promise<void>((r) => (aborted = r));
        const register = (e: OpenWorkflowEngine) =>
          e.register("long", "1", async (step) =>
            step.run(
              "work",
              ({ signal }) =>
                new Promise((_, reject) => {
                  signal.addEventListener("abort", () => {
                    reason = signal.reason;
                    aborted();
                    reject(signal.reason as Error);
                  });
                  entered();
                }),
              { kind: "step", retry: { maximumAttempts: 3 } },
            ),
          );
        const worker = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
        const other = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
        register(worker);
        register(other);
        try {
          const runId = await worker.start("long", null);
          const settled = settle(worker, runId);
          await inStep;
          // Cancelled from a process that is not executing the run: only the
          // executing worker's watcher can abort the step.
          await other.cancel(runId);
          expect((await settled).status).toBe("cancelled");
          // The row says cancelled at once; the step hears it on the
          // executing worker's next watcher poll.
          await stepAborted;
          expect(isCancellation(reason)).toBe(true);
        } finally {
          await other.stop();
          await worker.stop();
        }
      },
      DB_CASE_TIMEOUT_MS,
    );

    it(
      "lets a shutdown finish when a run it is draining is cancelled elsewhere",
      async () => {
        const db = await leg.open();
        let entered!: () => void;
        const inStep = new Promise<void>((r) => (entered = r));
        const register = (e: OpenWorkflowEngine) =>
          e.register("long", "1", async (step) =>
            step.run(
              "work",
              ({ signal }) =>
                new Promise((_, reject) => {
                  signal.addEventListener("abort", () => reject(signal.reason as Error));
                  entered();
                }),
              { kind: "step" },
            ),
          );
        const worker = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
        const other = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
        register(worker);
        register(other);
        const runId = await worker.start("long", null);
        void settle(worker, runId).catch(() => {});
        await inStep;
        // The worker drains in-flight runs on stop; the cancel arrives while it waits.
        const stopped = worker.stop();
        await other.cancel(runId);
        await stopped;
        await other.stop();
        expect((await other.snapshot(runId))?.status).toBe("cancelled");
      },
      DB_CASE_TIMEOUT_MS,
    );

    it(
      "does not start a step body when the cancel lands during its renamed-step lookup",
      async () => {
        const db = await leg.open();
        let bodyCalls = 0;
        const engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
        engine.register("renamed", "1", async (step) =>
          step.run("new-name", async () => ++bodyCalls, { kind: "step", renamedFrom: "old-name" }),
        );
        let runId = "";
        // The lookup is the only await between the attempt starting and the
        // body: cancel the run inside it.
        const listSteps = engine.listSteps.bind(engine);
        vi.spyOn(engine, "listSteps").mockImplementation(async (id) => {
          await engine.cancel(runId);
          return listSteps(id);
        });
        try {
          runId = await engine.start("renamed", null);
          expect((await settle(engine, runId)).status).toBe("cancelled");
          expect(bodyCalls).toBe(0);
        } finally {
          await engine.stop();
        }
      },
      DB_CASE_TIMEOUT_MS,
    );

    it(
      "settles a cancelled step that ignores its signal, without waiting for the body",
      async () => {
        const db = await leg.open();
        let entered!: () => void;
        const inStep = new Promise<void>((r) => (entered = r));
        let calls = 0;
        const engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
        engine.register("deaf", "1", async (step) =>
          step.run(
            "work",
            () => {
              calls++;
              entered();
              return new Promise<null>(() => {});
            },
            { kind: "step", retry: { maximumAttempts: 3 } },
          ),
        );
        try {
          const runId = await engine.start("deaf", null);
          const settled = settle(engine, runId);
          await inStep;
          await engine.cancel(runId);
          expect((await settled).status).toBe("cancelled");
          expect(calls).toBe(1);
        } finally {
          await engine.stop();
        }
      },
      DB_CASE_TIMEOUT_MS,
    );
  });
}

for (const leg of LEGS) {
  describe(`purge on ${leg.name}`, () => {
    it(
      "deletes a terminal run's history and nothing else; refuses a live one",
      async () => {
        const db = await leg.open();
        const engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
        engine.register("two", "1", async (step) => {
          await step.run("a", async () => 1, { kind: "step" });
          await step.waitForSignal("w", "go", "1h");
          return null;
        });
        try {
          const done = await engine.start("two", null);
          const kept = await engine.start("two", null);
          for (const id of [done, kept]) {
            for (let i = 0; i < 200 && (await engine.snapshot(id))?.status !== "parked"; i++) {
              await engine.tick();
              await sleep(10);
            }
          }
          await expect(engine.purge(done)).rejects.toThrow(/not terminal/);
          await engine.signal("go", 1, "k1");
          // One signal wakes both waiters.
          await settle(engine, done);
          await settle(engine, kept);
          expect(await engine.purge(done)).toBe(true);
          expect(await engine.snapshot(done)).toBeUndefined();
          expect(await engine.listSteps(done)).toEqual([]);
          expect(await engine.purge(done)).toBe(false);
          // The other run is untouched.
          expect((await engine.snapshot(kept))?.status).toBe("completed");
          expect((await engine.listSteps(kept)).length).toBeGreaterThan(0);
        } finally {
          await engine.stop();
        }
      },
      DB_CASE_TIMEOUT_MS,
    );
  });
}

for (const leg of LEGS) {
  describe(`lease on ${leg.name}`, () => {
    it(
      "a live worker's step that outlasts the lease is not reclaimed by another worker",
      async () => {
        const db = await leg.open();
        const LEASE = 1_000;
        let runs = 0;
        const make = () => {
          const e = new OpenWorkflowEngine(db, { leaseDurationMs: LEASE, cancelPollMs: 50 });
          e.register("long", "1", async (step) =>
            step.run("slow", async () => (runs++, await sleep(LEASE * 2.5), "ok"), { kind: "step" }),
          );
          return e;
        };
        const a = make();
        const b = make();
        try {
          const runId = await a.start("long", null);
          const working = a.tick();
          while (runs === 0) await sleep(10);
          // B polls for claimable work for the whole step, well past the lease.
          for (let t = Date.now(); Date.now() - t < LEASE * 2.5; ) {
            await b.tick();
            await sleep(50);
          }
          await working;
          expect(await settle(a, runId)).toMatchObject({ status: "completed", output: "ok" });
          expect(runs).toBe(1);
        } finally {
          await a.stop();
          await b.stop();
        }
      },
      DB_CASE_TIMEOUT_MS,
    );
  });

  describe(`two workers on ${leg.name}`, () => {
    it(
      "a run parked by one worker is woken and finished by another",
      async () => {
        const db = await leg.open();
        const ran: string[] = [];
        const make = (label: string) => {
          const e = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
          e.register("handoff", "1", async (step) => {
            await step.run("before", async () => (ran.push(`${label} before`), null), { kind: "step" });
            const got = await step.waitForSignal<string>("wait", "go-handoff", "1h");
            await step.run("after", async () => (ran.push(`${label} after ${got?.data}`), null), { kind: "step" });
            return got?.data ?? null;
          });
          return e;
        };
        const a = make("A");
        const b = make("B");
        try {
          const runId = await a.start("handoff", null);
          // Only A works the run until it parks.
          for (let i = 0; i < 300 && (await a.snapshot(runId))?.status !== "parked"; i++) {
            await a.tick();
            await sleep(10);
          }
          expect((await a.snapshot(runId))?.status).toBe("parked");
          await a.stop();
          // B delivers the wake and runs the rest; A is gone.
          expect(await b.signal("go-handoff", "payload", "k-handoff")).toEqual([runId]);
          const done = await settle(b, runId);
          expect(done).toMatchObject({ status: "completed", output: "payload" });
          // `before` was replayed from its record on B, not re-run.
          expect(ran).toEqual(["A before", "B after payload"]);
        } finally {
          await a.stop();
          await b.stop();
        }
      },
      DB_CASE_TIMEOUT_MS,
    );
  });
}

for (const leg of LEGS) {
  describe(`persisted errors on ${leg.name}`, () => {
    it(
      "masks a registered secret in a failed step's error and the run's error",
      async () => {
        const secret = "ghs_persistedErrorSecretValue123";
        registerSecret(secret);
        const db = await leg.open();
        const engine = new OpenWorkflowEngine(db, { leaseDurationMs: 2_000, cancelPollMs: 50 });
        engine.register("leaky", "1", async (step) =>
          step.run(
            "bash-phase",
            async () => {
              // The shape of a command failure carrying its stderr tail.
              throw new Error(`command failed (exit 1): fatal: could not read from https://x-access-token:${secret}@github.com/o/r`);
            },
            { kind: "step" },
          ),
        );
        engine.register("leaky-string", "1", async () => {
          throw `stderr: ${secret}`;
        });
        try {
          const stepRun = await engine.start("leaky", null);
          const stepSnap = await settle(engine, stepRun);
          const thrownRun = await engine.start("leaky-string", null);
          const thrownSnap = await settle(engine, thrownRun);
          const persisted = JSON.stringify([
            stepSnap,
            thrownSnap,
            await engine.listSteps(stepRun),
          ]);
          expect(stepSnap.status).toBe("failed");
          expect(thrownSnap.status).toBe("failed");
          expect(persisted).not.toContain(secret);
          expect(stepSnap.error).toContain(REDACTED);
          expect(thrownSnap.error).toContain(REDACTED);
          const attempts = await engine.listSteps(stepRun);
          expect(JSON.stringify(attempts.map((a) => a.error))).toContain(REDACTED);
        } finally {
          await engine.stop();
        }
      },
      DB_CASE_TIMEOUT_MS,
    );
  });
}

it("StepCancelledError is what a cancel aborts with", () => {
  expect(isCancellation(new StepCancelledError())).toBe(true);
});
