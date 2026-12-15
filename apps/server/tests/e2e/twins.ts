/**
 * The engine a scenario runs on. In #435 Phase 2 every ported workflow ran its
 * scenario twice, once per engine, and the two recorded histories had to
 * match. The YAML twin went with the Phase 3 cut-over: the durable engine is
 * the only engine, so each scenario runs once and writes
 * `histories/<scenario>.json`, which is its behavioural baseline.
 *
 * Kept as a one-element list so the scenario files keep their shape; the
 * delete slice folds it away with the YAML dialect.
 */
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { HarnessOptions } from "./harness.js";

export type Engine = "durable";

export interface Twin {
  engine: Engine;
  scenario: string;
  /** Harness options for the scenario. */
  options: Pick<HarnessOptions, "scenario" | "config" | "durableWorkflows">;
}

/**
 * The scenario on the durable engine. The definition is a built-in port and
 * is registered by `startServer` already; the argument is unused.
 */
export function twins(scenario: string, _definition?: WorkflowDefinition): Twin[] {
  return [{ engine: "durable", scenario, options: { scenario } }];
}
