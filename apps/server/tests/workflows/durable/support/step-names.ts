/**
 * The port unit tests' `workflowTest`, recording every step name each run asks
 * the engine for (#435 Phase 2, slice 12): `step.run` (with its kind),
 * `waitForSignal` (approval / reply / admit park points) and `sleep`, in
 * order, replays included. Each test's sequence is pinned in
 * `fixtures/step-names/<test file>.json`, so a refactor of a port or its
 * helpers that renames, drops, adds or reorders a recorded step (which would
 * strand a parked run) fails the test that drives it.
 *
 * A port change that MEANS to change its steps regenerates the fixture:
 * `UPDATE_STEP_NAMES=1 pnpm --filter lastlight-core exec vitest run tests/workflows/durable/workflows`
 * and the diff is reviewed with the port's version bump.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeEach, expect } from "vitest";
import type { DurableStep, OptionsSchema, WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { workflowTest as baseWorkflowTest, type WorkflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";

export * from "lastlight-workflow-engine/durable/testing";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "step-names");
const UPDATE = process.env.UPDATE_STEP_NAMES === "1";

/** Per test: one entry per `workflowTest` instance, each its step-name sequence. */
type FileFixture = Record<string, string[][]>;

let current: string[][] | undefined;
let currentKey: string | undefined;
const recorded: FileFixture = {};
let fixtureFile: string | undefined;
let fixture: FileFixture | undefined;

function record(step: DurableStep, log: string[]): DurableStep {
  return {
    run: (name, fn, opts) => {
      log.push(`${opts.kind}:${name}`);
      return step.run(name, fn, opts);
    },
    waitForSignal: (name, signal, timeout) => {
      log.push(`wait:${name}`);
      return step.waitForSignal(name, signal, timeout);
    },
    sleep: (name, duration) => {
      log.push(`sleep:${name}`);
      return step.sleep(name, duration);
    },
  };
}

export function workflowTest<S extends OptionsSchema>(def: WorkflowDefinition<S>, opts: WorkflowTestOptions = {}): WorkflowTest {
  const t = baseWorkflowTest(def, opts);
  const log: string[] = [];
  current?.push(log);
  const start = t.engine.start.bind(t.engine);
  t.engine.start = (runId, fn, o) => start(runId, (step, run) => fn(record(step, log), run), o);
  return t;
}

beforeEach((ctx) => {
  const file = ctx.task.file.filepath;
  if (!fixtureFile) {
    fixtureFile = join(FIXTURES, `${basename(file, ".test.ts")}.json`);
    fixture = existsSync(fixtureFile) ? (JSON.parse(readFileSync(fixtureFile, "utf8")) as FileFixture) : {};
  }
  const names: string[] = [];
  for (let s: { name: string; suite?: unknown } | undefined = ctx.task; s; s = s.suite as typeof s) if (s.name) names.unshift(s.name);
  currentKey = names.join(" > ");
  current = [];
});

afterEach(() => {
  const key = currentKey!;
  const runs = current!;
  current = undefined;
  // Tests that build no run (config, parity) record nothing.
  if (runs.length === 0) return;
  recorded[key] = runs;
  if (UPDATE) return;
  expect(fixture![key], `no recorded step names for "${key}": run with UPDATE_STEP_NAMES=1 (see support/step-names.ts)`).toBeDefined();
  expect(runs, `step names changed for "${key}" (support/step-names.ts)`).toEqual(fixture![key]);
});

afterAll(() => {
  if (!UPDATE || !fixtureFile) return;
  mkdirSync(FIXTURES, { recursive: true });
  const sorted = Object.fromEntries(Object.keys(recorded).sort().map((k) => [k, recorded[k]!]));
  writeFileSync(fixtureFile, JSON.stringify(sorted, null, 2) + "\n");
});
