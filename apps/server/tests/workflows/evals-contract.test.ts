import { describe, it, expect, expectTypeOf } from "vitest";
import type { ExecutorConfig } from "#src/engine/github/profiles.js";
import * as barrel from "#src/evals-api.js";
import type { DurableEvalRequest, DurableEvalResult } from "#src/workflows/durable/evals.js";

/**
 * Fence for the `lastlight/evals` surface (extraction design §7). The eval
 * harness drives real workflows through `runDurableWorkflow` + these types;
 * refactors must not perturb them.
 */
describe("lastlight/evals barrel contract", () => {
  it("pins the github-mock seam: ExecutorConfig.githubApiBaseUrl", () => {
    expectTypeOf<ExecutorConfig["githubApiBaseUrl"]>().toEqualTypeOf<string | undefined>();
  });

  it("exposes the durable entry: runDurableWorkflow over a request, a per-step result", () => {
    expect(typeof barrel.runDurableWorkflow).toBe("function");
    expect(typeof barrel.getDurableWorkflow).toBe("function");
    expect(typeof barrel.resolveEvalWorkflow).toBe("function");
    expect(typeof barrel.configureWorkflowAssets).toBe("function");
    expectTypeOf<DurableEvalRequest>().toHaveProperty("workflow").toEqualTypeOf<string>();
    expectTypeOf<DurableEvalRequest>().toHaveProperty("vars");
    expectTypeOf<DurableEvalRequest>().toHaveProperty("config");
    expectTypeOf<DurableEvalRequest>().toHaveProperty("executorConfig").toEqualTypeOf<ExecutorConfig>();
    expectTypeOf<DurableEvalResult>().toHaveProperty("success").toEqualTypeOf<boolean>();
    expectTypeOf<DurableEvalResult>().toHaveProperty("phases");
    expectTypeOf<DurableEvalResult>().toHaveProperty("scratch");
    expectTypeOf<DurableEvalRequest>().toHaveProperty("overlayDir").toEqualTypeOf<string | undefined>();
    expectTypeOf<DurableEvalResult>().toHaveProperty("workflow");
  });

  it("no longer exports the YAML engine", () => {
    const names = Object.keys(barrel);
    expect(names).not.toContain("runWorkflow");
    expect(names).not.toContain("getWorkflow");
  });
});
