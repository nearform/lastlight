/**
 * The `DurableStep` conformance suite (#435, decision 16).
 *
 * Every engine behind the port — the in-memory engine here, the OpenWorkflow
 * adapter in core — must pass it, so a workflow behaves the same on both and
 * swapping engines is one adapter, not a rewrite. Framework-agnostic: pass
 * your test runner's `describe` / `it`; assertions use `node:assert`.
 *
 * ```ts
 * durableStepConformance("memory", () => memoryDriver(), { describe, it });
 * ```
 */

import assert from "node:assert/strict";
import { StepCancelledError, isCancellation, type DurableStep, type Json } from "../step.js";
import { MemoryDurableEngine, type RunStatus } from "./memory-engine.js";

export interface ConformanceSnapshot {
  status: RunStatus;
  output?: unknown;
  error?: string;
}

/**
 * What the suite needs from an engine. Every method resolves once the
 * affected run has settled (parked, completed, failed or cancelled).
 */
export interface ConformanceDriver {
  /** Start a run of `fn` and wait for it to settle. `fn` must be registered under a stable name if the engine needs one. */
  start(runId: string, fn: (step: DurableStep) => Promise<Json>): Promise<ConformanceSnapshot>;
  /** Deliver a signal to whatever waits on it, then wait for the woken runs to settle. */
  signal(signal: string, data: Json): Promise<void>;
  /** Let `ms` pass (a fake clock, or real time), then wait for due runs to settle. */
  elapse(ms: number): Promise<void>;
  /** Request cancellation of a run (it may be mid-step). Does not wait. */
  cancel(runId: string): Promise<void>;
  /** Wait for the run to settle and return its state. */
  settled(runId: string): Promise<ConformanceSnapshot>;
  /** Re-execute a parked or crashed run from the top (a worker restart). */
  replay(runId: string): Promise<ConformanceSnapshot>;
  dispose?(): Promise<void>;
}

export interface TestApi {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => Promise<void>): void;
}

/** The in-memory engine as a {@link ConformanceDriver}. */
export function memoryDriver(engine = new MemoryDurableEngine()): ConformanceDriver {
  return {
    start: (runId, fn) => engine.start(runId, (step) => fn(step)),
    signal: async (signal, data) => {
      await engine.signal(signal, data);
    },
    elapse: (ms) => engine.elapse(ms),
    cancel: async (runId) => {
      await engine.cancel(runId);
    },
    settled: async (runId) => engine.snapshot(runId),
    replay: (runId) => engine.replay(runId),
  };
}

let seq = 0;
const id = (label: string) => `conf-${label}-${++seq}`;

export function durableStepConformance(label: string, makeDriver: () => ConformanceDriver, t: TestApi): void {
  const withDriver = (fn: (d: ConformanceDriver) => Promise<void>) => async () => {
    const d = makeDriver();
    try {
      await fn(d);
    } finally {
      await d.dispose?.();
    }
  };

  t.describe(`DurableStep conformance: ${label}`, () => {
    t.it(
      "a completed step's body runs once; replays return its recorded output",
      withDriver(async (d) => {
        let calls = 0;
        const runId = id("memo");
        const parked = await d.start(runId, async (step) => {
          const v = await step.run("compute", async () => {
            calls++;
            return { n: 42, list: ["a", null], nested: { ok: true } };
          }, { kind: "step" });
          const got = await step.waitForSignal<string>("wait", `sig:${runId}`);
          return { v, got: got?.data ?? null } as Json;
        });
        assert.equal(parked.status, "parked");
        await d.signal(`sig:${runId}`, "go");
        const done = await d.settled(runId);
        assert.equal(done.status, "completed");
        assert.deepEqual(done.output, { v: { n: 42, list: ["a", null], nested: { ok: true } }, got: "go" });
        assert.equal(calls, 1);
      }),
    );

    t.it(
      "a signal sent while nothing waits is lost",
      withDriver(async (d) => {
        const runId = id("lost");
        await d.signal(`early:${runId}`, "too soon");
        const parked = await d.start(runId, async (step) => {
          const got = await step.waitForSignal<string>("wait", `early:${runId}`);
          return got?.data ?? null;
        });
        assert.equal(parked.status, "parked");
        await d.signal(`other:${runId}`, "wrong signal");
        assert.equal((await d.settled(runId)).status, "parked");
      }),
    );

    t.it(
      "a signal wait that times out resolves null",
      withDriver(async (d) => {
        const runId = id("timeout");
        await d.start(runId, async (step) => {
          const got = await step.waitForSignal<string>("wait", `never:${runId}`, "1s");
          return got === null ? "timed out" : "signalled";
        });
        await d.elapse(1_500);
        const done = await d.settled(runId);
        assert.equal(done.status, "completed");
        assert.equal(done.output, "timed out");
      }),
    );

    t.it(
      "sleep parks the run, then resumes it",
      withDriver(async (d) => {
        const runId = id("sleep");
        let after = 0;
        const parked = await d.start(runId, async (step) => {
          await step.sleep("nap", "1s");
          after++;
          return "awake";
        });
        assert.equal(parked.status, "parked");
        assert.equal(after, 0);
        await d.elapse(1_500);
        const done = await d.settled(runId);
        assert.equal(done.status, "completed");
        assert.equal(after, 1);
      }),
    );

    t.it(
      "a throwing step is retried up to maximumAttempts; completed steps do not re-run",
      withDriver(async (d) => {
        const runId = id("retry");
        let before = 0;
        let flaky = 0;
        await d.start(runId, async (step) => {
          await step.run("before", async () => ++before, { kind: "step" });
          return step.run(
            "flaky",
            async () => {
              if (++flaky < 3) throw new Error(`transient ${flaky}`);
              return "ok";
            },
            { kind: "step", retry: { maximumAttempts: 3, initialInterval: "1ms", maximumInterval: "1ms" } },
          );
        });
        const done = await d.settled(runId);
        assert.equal(done.status, "completed");
        assert.equal(done.output, "ok");
        assert.equal(flaky, 3);
        assert.equal(before, 1);
      }),
    );

    t.it(
      "a step that keeps failing fails the run after maximumAttempts",
      withDriver(async (d) => {
        const runId = id("exhaust");
        let calls = 0;
        await d.start(runId, async (step) =>
          step.run(
            "broken",
            async () => {
              calls++;
              throw new Error("always broken");
            },
            { kind: "step", retry: { maximumAttempts: 2, initialInterval: "1ms", maximumInterval: "1ms" } },
          ),
        );
        const done = await d.settled(runId);
        assert.equal(done.status, "failed");
        assert.match(done.error ?? "", /always broken/);
        assert.equal(calls, 2);
      }),
    );

    t.it(
      "cancel aborts the running step's signal, and the run ends cancelled without a retry",
      withDriver(async (d) => {
        const runId = id("cancel");
        let attempts = 0;
        let sawReason: unknown;
        let entered!: () => void;
        const inStep = new Promise<void>((r) => (entered = r));
        const started = d.start(runId, async (step) =>
          step.run(
            "long",
            ({ signal }) =>
              new Promise<Json>((_, reject) => {
                attempts++;
                signal.addEventListener("abort", () => {
                  sawReason = signal.reason;
                  reject(signal.reason instanceof Error ? signal.reason : new StepCancelledError("long"));
                });
                entered();
              }),
            { kind: "step", retry: { maximumAttempts: 3 } },
          ),
        );
        await inStep;
        await d.cancel(runId);
        await started;
        const done = await d.settled(runId);
        assert.equal(done.status, "cancelled");
        assert.ok(isCancellation(sawReason), "the step's signal carries a StepCancelledError");
        assert.equal(attempts, 1);
      }),
    );

    t.it(
      "a step reached after the run was cancelled never starts its body",
      withDriver(async (d) => {
        const runId = id("cancel-between");
        let afterBody = 0;
        let reached!: () => void;
        const atGap = new Promise<void>((r) => (reached = r));
        let release!: () => void;
        const gap = new Promise<void>((r) => (release = r));
        const started = d.start(runId, async (step) => {
          await step.run("before", async () => 1, { kind: "step" });
          // Workflow code between two steps; the run is cancelled here.
          reached();
          await gap;
          return step.run("after", async () => ++afterBody, { kind: "step", retry: { maximumAttempts: 3 } });
        });
        await atGap;
        await d.cancel(runId);
        release();
        await started;
        assert.equal((await d.settled(runId)).status, "cancelled");
        assert.equal(afterBody, 0);
      }),
    );

    t.it(
      "a parked run that is replayed parks again without re-running completed steps",
      withDriver(async (d) => {
        const runId = id("replay");
        let calls = 0;
        await d.start(runId, async (step) => {
          await step.run("once", async () => ++calls, { kind: "step" });
          const got = await step.waitForSignal<string>("wait", `go:${runId}`);
          return got?.data ?? null;
        });
        const again = await d.replay(runId);
        assert.equal(again.status, "parked");
        assert.equal(calls, 1);
        await d.signal(`go:${runId}`, "now");
        assert.equal((await d.settled(runId)).output, "now");
      }),
    );

    t.it(
      "renamedFrom returns the result recorded under the old name instead of executing",
      withDriver(async (d) => {
        const runId = id("rename");
        let renamed = false;
        let newBody = 0;
        await d.start(runId, async (step) => {
          const v = renamed
            ? await step.run("new-name", async () => ++newBody, { kind: "step", renamedFrom: "old-name" })
            : await step.run("old-name", async () => 7, { kind: "step" });
          const got = await step.waitForSignal<string>("wait", `rename:${runId}`);
          return { v, got: got?.data ?? null } as Json;
        });
        renamed = true; // a deploy renamed the step while the run was parked
        await d.signal(`rename:${runId}`, "resumed");
        const done = await d.settled(runId);
        assert.equal(done.status, "completed");
        assert.deepEqual(done.output, { v: 7, got: "resumed" });
        assert.equal(newBody, 0);
      }),
    );

    t.it(
      "replay is by step name: steps reordered or inserted while a run was parked reuse their records and run only what is new",
      withDriver(async (d) => {
        const runId = id("reorder");
        let deployed = false;
        const ran: string[] = [];
        const body = (name: string, v: number) => async () => (ran.push(name), v);
        await d.start(runId, async (step) => {
          let a: Json, b: Json, c: Json = null;
          if (!deployed) {
            a = await step.run("a", body("a", 1), { kind: "step" });
            b = await step.run("b", body("b", 2), { kind: "step" });
          } else {
            // A deploy without a version bump swapped a and b and inserted c between them.
            b = await step.run("b", body("b", 20), { kind: "step" });
            c = await step.run("c", body("c", 3), { kind: "step" });
            a = await step.run("a", body("a", 10), { kind: "step" });
          }
          const got = await step.waitForSignal<string>("wait", `reorder:${runId}`);
          return { a, b, c, got: got?.data ?? null } as Json;
        });
        deployed = true;
        await d.signal(`reorder:${runId}`, "go");
        const done = await d.settled(runId);
        assert.equal(done.status, "completed");
        // a and b keep their recorded values; only c, which is new, executed.
        assert.deepEqual(done.output, { a: 1, b: 2, c: 3, got: "go" });
        assert.deepEqual(ran, ["a", "b", "c"]);
      }),
    );
  });
}
