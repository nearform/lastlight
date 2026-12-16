import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { configureWorkflowAssets } from "#src/workflows/loader.js";
import { isPrScoped, prScopedWorkflows, __resetPrScopeCacheForTest } from "#src/workflows/pr-scope.js";
import { validateWorkflowCatalog } from "#src/workflows/catalog-validate.js";
import { fixtureWorkflow, installCatalog, resetWorkflowCatalogForTest } from "./support/catalog.js";

/**
 * Which workflows cross the PR-scoped dispatch gate.
 *
 * The set used to be four hardcoded names while the handlers are
 * operator-configurable through `routes.github.*`, so remapping a route to
 * another workflow silently dropped the run lock, the per-head-SHA dedup and
 * escalation for it (issue #256). Everything the gate does is a REFUSAL, so
 * nothing looked wrong until two agents pushed the same branch — which is why
 * these tests care as much about the WARNING as about the set.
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

describe("validateWorkflowCatalog warns when a PR route loses the gate", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A LoggerPort whose methods are spies, so a test can assert on the call. */
  function captureLogger() {
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      child: () => log,
    };
    return log;
  }
  const scopedWarnings = (log: ReturnType<typeof captureLogger>) =>
    log.warn.mock.calls.filter((c) => "routeKey" in (c[1] as object));

  it("names the route and the target", () => {
    const log = captureLogger();
    installCatalog([wf("my-review")], { builtIns: true });

    validateWorkflowCatalog({ github: { pr_review: "my-review" } } as never, log);

    const scoped = scopedWarnings(log);
    expect(scoped).toHaveLength(1);
    const [msg, fields] = scoped[0]!;
    expect(fields).toMatchObject({ routeKey: "github.pr_review", target: "my-review" });
    expect(msg).toContain("not PR-scoped");
  });

  it("covers jira.review too, in parity with slack.review (#517 review)", () => {
    const log = captureLogger();
    installCatalog([wf("my-jira-review")], { builtIns: true });

    validateWorkflowCatalog({ jira: { review: "my-jira-review" } } as never, log);

    const scoped = scopedWarnings(log);
    expect(scoped).toHaveLength(1);
    expect(scoped[0]![1]).toMatchObject({ routeKey: "jira.review", target: "my-jira-review" });
  });

  it("stays quiet when the remapped target is PR-scoped", () => {
    const log = captureLogger();
    installCatalog([wf("my-review", true)], { builtIns: true });

    validateWorkflowCatalog({ github: { pr_review: "my-review" } } as never, log);

    expect(scopedWarnings(log)).toHaveLength(0);
  });

  it("does not warn for routes that are not PR-scoped by design", () => {
    // `pr_comment` dispatches a conversational workflow; demanding the gate
    // there would train operators to ignore the warning.
    const log = captureLogger();

    validateWorkflowCatalog({ github: { pr_comment: "pr-comment" } } as never, log);

    expect(scopedWarnings(log)).toHaveLength(0);
  });

  it("warns rather than throwing, so a deliberate remap still boots", () => {
    installCatalog([wf("my-review")], { builtIns: true });

    expect(() => validateWorkflowCatalog({ github: { pr_review: "my-review" } } as never, captureLogger())).not.toThrow();
  });
});
