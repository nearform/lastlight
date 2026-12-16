/**
 * `lastlight-workflow-engine` — the port-driven workflow engine extracted from
 * Last Light. Domain-agnostic (zod + node built-ins only); the embedding app
 * supplies the agent/asset/telemetry seams through the ports below.
 *
 * Workflows are durable TypeScript (the `./durable` export, #435); this root
 * export is the shared vocabulary they and the app use: executor config and
 * results, templates, verdicts, outcome classifiers, intents, the fan-out
 * branch manifest, templated budgets, command policy, and the port types.
 *
 * The `test-support` subpath (`lastlight-workflow-engine/test-support`) ships
 * in-memory fakes; it stays a separate entry so the fakes never enter a
 * consumer's production import graph.
 */

export * from "./core/types.js";
export * from "./core/intents.js";
export * from "./core/outcome.js";
export { branchNameError } from "./core/fanout-branch.js";
export type { BranchesFrom, FanoutBranch, FanoutBranchTemplate } from "./core/fanout-branch.js";
export * from "./core/templates.js";
export * from "./core/dynamic-branches.js";
export * from "./core/templated-number.js";
export * from "./core/command-policy.js";
export * from "./core/verdict.js";

// Ports (interfaces + engine result vocabulary).
export * from "./ports/ports.js";
