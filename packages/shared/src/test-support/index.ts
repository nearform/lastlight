/**
 * Test support shared by core's e2e harness (`apps/server/tests/e2e/`) and the
 * evals harness (`apps/evals`). Node built-ins only — nothing here may pull a
 * runtime dependency into `lastlight-shared`, which the CLI also loads.
 */
export * from "./fake-github.js";
export * from "./fake-git-data.js";
