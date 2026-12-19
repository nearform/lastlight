/**
 * `on:` trigger guards and event facts (#435 Phase 6, slice 2). Workflows reach
 * the guards through `lastlight-core/workflows`; the router uses this barrel.
 */
export { defineGuard } from "./guard.js";
export type { Guard, GuardCatalog, GuardDeps, GuardInput, GuardVerdict } from "./guard.js";
export { createEventFacts } from "./facts.js";
export type { EventFacts, FactClassifiers } from "./facts.js";
export * from "./guards.js";
export { RunRateLimiter, runRateLimiter, resetRunRateLimiterForTests } from "./run-limits.js";
export type { RunLimits } from "./run-limits.js";
