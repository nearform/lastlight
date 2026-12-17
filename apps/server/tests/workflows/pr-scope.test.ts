import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { configureWorkflowAssets } from "#src/workflows/loader.js";
import { isPrScoped, prScopedWorkflows, __resetPrScopeCacheForTest } from "#src/workflows/pr-scope.js";
import { fixtureWorkflow, installCatalog, resetWorkflowCatalogForTest } from "./support/catalog.js";

/**
 * Which workflows cross the PR-scoped dispatch gate.
 *
 * The set used to be four hardcoded names while the handlers are
 * operator-configurable (then through `routes.github.*`, now each workflow's
 * `on:`), so pointing an event at another workflow silently dropped the run
 * lock, the per-head-SHA dedup and escalation for it (issue #256). Everything
 * the gate does is a REFUSAL, so nothing looked wrong until two agents pushed
 * the same branch. The warning lives in `validateTriggers` now
 * (`catalog-validate-triggers.test.ts`).
 */
const wf = (name: string, prScoped?: boolean) =>
  fixtureWorkflow({ name, ...(prScoped === undefined ? {} : { policy: { prScoped } }) });

beforeEach(() => {
  __resetPrScopeCacheForTest();
});

afterEach(() => {
  configureWorkflowAssets();
  resetWorkflowCatalogForTest();
  __resetPrScopeCacheForTest();
});

describe("prScopedWorkflows", () => {
  it("is derived from each workflow's own `policy.prScoped`", () => {
    installCatalog([wf("scoped-one", true), wf("scoped-two", true), wf("not-scoped", false), wf("silent")]);

    expect([...prScopedWorkflows()].sort()).toEqual(["scoped-one", "scoped-two"]);
    expect(isPrScoped("not-scoped")).toBe(false);
    expect(isPrScoped("silent")).toBe(false);
    expect(isPrScoped("chat")).toBe(false);
  });

  it("is exactly the four PR workflows among the built-ins", () => {
    expect([...prScopedWorkflows()].sort()).toEqual([
      "dependabot-ci-fix",
      "dependabot-pr-merge",
      "pr-fix",
      "pr-review",
    ]);
  });

  it("drops a workflow the operator disabled", () => {
    configureWorkflowAssets({ disabled: { workflows: ["pr-fix"] } });
    expect(isPrScoped("pr-fix")).toBe(false);
    expect(isPrScoped("pr-review")).toBe(true);
  });

  it("re-derives when the catalog changes", () => {
    installCatalog([wf("scoped-one", true)]);
    expect([...prScopedWorkflows()]).toEqual(["scoped-one"]);

    installCatalog([wf("scoped-one", true), wf("scoped-two", true)]);
    expect([...prScopedWorkflows()].sort()).toEqual(["scoped-one", "scoped-two"]);
  });
});
