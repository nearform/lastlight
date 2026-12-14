/**
 * A YAML scenario and its durable twin (#435 Phase 2): the same webhook, the
 * same scripts, once on each engine. The YAML run writes
 * `histories/<scenario>.json`, the durable one `histories/<scenario>-durable.json`,
 * and {@link expectTwinHistories} asserts the two record the same behaviour.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { HISTORIES_DIR, type History, type HarnessOptions } from "./harness.js";

export type Engine = "yaml" | "durable";

export interface Twin {
  engine: Engine;
  scenario: string;
  /** Harness options that put the workflow on this engine. */
  options: Pick<HarnessOptions, "scenario" | "config" | "durableWorkflows">;
}

/** Both engines for `scenario`, the durable one with `definition` registered. */
export function twins(scenario: string, definition: WorkflowDefinition): Twin[] {
  return [
    { engine: "yaml", scenario, options: { scenario } },
    {
      engine: "durable",
      scenario: `${scenario}-durable`,
      options: { scenario: `${scenario}-durable`, config: { durable: { enabled: true } }, durableWorkflows: [definition] },
    },
  ];
}

const read = (scenario: string): History => JSON.parse(readFileSync(join(HISTORIES_DIR, `${scenario}.json`), "utf8")) as History;

/**
 * The two recorded histories match, bar the scenario name. `yamlOnlyPhases`
 * names phase-ledger rows only the YAML engine writes (a `type: context`
 * marker has no durable step), dropped from the YAML side before comparing.
 */
export function expectTwinHistories(scenario: string, yamlOnlyPhases: readonly string[] = []): void {
  const yaml = read(scenario);
  const durable = read(`${scenario}-durable`);
  const strip = (h: History): History => ({
    ...h,
    scenario: "",
    runs: h.runs.map((r) => ({ ...r, phases: r.phases.filter((p) => !yamlOnlyPhases.includes(p.phase)) })),
  });
  expect(strip(durable)).toEqual(strip(yaml));
}
