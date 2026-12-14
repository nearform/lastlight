/**
 * The durable engine adapter (#435 decision 16). The only directory in core
 * that may import `openworkflow*`; see `openworkflow-engine.ts`.
 */
export {
  OpenWorkflowEngine,
  engineStatus,
  waitDeadlines,
  owLogger,
  owRetryPolicy,
  type EngineRunSnapshot,
  type EngineRunStatus,
  type EngineWorkflowFn,
  type OpenWorkflowEngineOptions,
} from "./openworkflow-engine.js";
export { engineVersion } from "./version.js";
