/**
 * The OpenWorkflow adapter as a conformance driver: real engine, real backend,
 * real database (one of the {@link Leg}s), driven by `tick()` rather than a
 * background loop so every test settles deterministically.
 *
 * Time is real. `elapse(ms)` waits `ms`, so the suite's sleep and timeout cases
 * cost about 1.5 s each on every leg.
 */
import type { Json, DurableStep } from "lastlight-workflow-engine/durable";
import type { ConformanceDriver, ConformanceSnapshot } from "lastlight-workflow-engine/durable/testing";
import { OpenWorkflowEngine, type OpenWorkflowEngineOptions } from "#src/workflows/durable/engine/index.js";
import type { StateDb } from "#src/state/db.js";
import type { Leg } from "./legs.js";

const SETTLE_TIMEOUT_MS = 20_000;
const POLL_MS = 10;
const WORKFLOW = "conformance";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function owDriver(leg: Leg, opts: OpenWorkflowEngineOptions = {}): ConformanceDriver {
  const fns = new Map<string, (step: DurableStep) => Promise<Json>>();
  const ids = new Map<string, string>();
  const engineOpts: OpenWorkflowEngineOptions = { leaseDurationMs: 2_000, cancelPollMs: 50, ...opts };

  const build = (db: StateDb) => {
    const engine = new OpenWorkflowEngine(db, engineOpts);
    engine.register(WORKFLOW, "1", (step, run) => {
      const label = (run.input as { label: string }).label;
      const fn = fns.get(label);
      if (!fn) throw new Error(`no conformance fn for "${label}"`);
      return fn(step);
    });
    return engine;
  };

  let state: Promise<{ db: StateDb; engine: OpenWorkflowEngine }> | undefined;
  const ready = () =>
    (state ??= leg.open().then((db) => ({ db, engine: build(db) })));

  /** Tick until the run is parked or finished. */
  const settleId = async (owId: string): Promise<ConformanceSnapshot> => {
    const { engine } = await ready();
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    for (;;) {
      const snap = await engine.snapshot(owId);
      if (!snap) throw new Error(`no run ${owId}`);
      if (snap.status !== "running" && snap.status !== "pending") {
        return { status: snap.status, output: snap.output, error: snap.error };
      }
      if (Date.now() > deadline) throw new Error(`run ${owId} did not settle (status ${snap.status})`);
      await engine.tick();
      await sleep(POLL_MS);
    }
  };
  const settle = (label: string) => {
    const owId = ids.get(label);
    if (!owId) throw new Error(`no run "${label}"`);
    return settleId(owId);
  };

  return {
    async start(label, fn) {
      fns.set(label, fn);
      const { engine } = await ready();
      ids.set(label, await engine.start(WORKFLOW, { label }));
      return settle(label);
    },
    async signal(signal, data) {
      const { engine } = await ready();
      for (const owId of await engine.signal(signal, data)) await settleId(owId);
    },
    async elapse(ms) {
      await sleep(ms);
      for (const owId of ids.values()) await settleId(owId);
    },
    async cancel(label) {
      const { engine } = await ready();
      await engine.cancel(ids.get(label)!);
    },
    settled: (label) => settle(label),
    async replay(label) {
      // A worker restart: a fresh engine (and worker) on the same database.
      const { db, engine } = await ready();
      await engine.stop();
      state = Promise.resolve({ db, engine: build(db) });
      return settle(label);
    },
    async dispose() {
      if (state) await (await state).engine.stop();
    },
  };
}
