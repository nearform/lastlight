/**
 * Which workflows are PR-SCOPED — the span of the run lock (09 → S4), the
 * per-head-SHA dedup, escalation, and the resolved `PrState` snapshot.
 *
 * ## Why this is a workflow's own metadata
 *
 * This used to be a literal `new Set(["pr-fix", "dependabot-ci-fix",
 * "dependabot-pr-merge", "pr-review"])` in `engine/pr-state.ts`, while the
 * handlers those names stand for are operator-configurable through
 * `routes.github.*`. So an operator remapping `routes.github.pr_review` to
 * another workflow lost the ENTIRE gate for it — no run lock, no dedup, no
 * escalation, no snapshot — silently (issue #256). The failure is invisible
 * precisely because everything the gate does is a *refusal*: nothing is missing
 * from a run's output when the lock stops applying, right up until two agents
 * push the same branch.
 *
 * Being PR-scoped is a fact about a workflow, so it is declared on the workflow
 * (`policy.prScoped` on its durable definition) and read back off the workflow
 * catalog. `validateWorkflowCatalog` (`validateTriggers`) warns when a workflow
 * reacting to a pull-request event does not declare it. (Handlers were remapped
 * through `routes.github.*` until #435 Phase 6 retired it for `on:`.)
 *
 * ## Why the lock's span is EVERY PR-scoped workflow, not per family
 *
 * `db.executions.isRunning(handler, triggerId)` was supposed to be this guard
 * and is not: it keys on the WORKFLOW name while phase ledger rows are keyed
 * `"<workflow>:<phase>"`, and on the bare issue number while the ledger uses
 * `owner/repo#N`. So nothing stopped an `@bot fix this` comment routed to
 * `pr-fix` running concurrently with a `fix-red-dependency-prs` dispatch of
 * `dependabot-ci-fix` — two agents, two clones of the same branch, both
 * pushing. It also closes the case where `dependabot-pr-merge` enables
 * auto-merge against a PR whose fix run is still in flight.
 *
 * ## Resolution
 *
 * Derived from the catalog and memoised on `catalogVersion()`.
 */

import { catalogVersion, listWorkflows } from "./catalog.js";

let cached: ReadonlySet<string> | null = null;
let cachedAtVersion = "";

/**
 * Every PR-scoped workflow, by name.
 *
 * Cheap to call — memoised per catalog version, and every caller is on a
 * dispatch path that already resolves config.
 */
export function prScopedWorkflows(): ReadonlySet<string> {
  const version = catalogVersion();
  if (cached && cachedAtVersion === version) return cached;
  cached = new Set(listWorkflows().filter((d) => d.policy.prScoped === true).map((d) => d.name));
  cachedAtVersion = version;
  return cached;
}

/** Does this workflow cross the PR-scoped dispatch gate? */
export function isPrScoped(workflowName: string): boolean {
  return prScopedWorkflows().has(workflowName);
}

/** Drop the memo. Tests only — production invalidates on `catalogVersion()`. */
export function __resetPrScopeCacheForTest(): void {
  cached = null;
  cachedAtVersion = "";
}
