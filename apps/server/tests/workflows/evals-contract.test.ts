import { describe, it, expect, expectTypeOf } from "vitest";
import { runWorkflow } from "#src/workflows/runner.js";
import type { RunnerCallbacks, WorkflowResult } from "#src/workflows/runner.js";
import type { ExecutorConfig } from "#src/engine/github/profiles.js";
import type { StoredNotice } from "#src/notify/stored-notice.js";
import * as barrel from "#src/evals-api.js";
import type { DurableEvalRequest, DurableEvalResult } from "#src/workflows/durable/evals.js";

/**
 * Fence for the frozen `lastlight/evals` surface (extraction design §7). The
 * eval harness drives real workflows through `runWorkflow` + these types; the
 * extraction must not perturb them.
 */
describe("lastlight/evals barrel contract", () => {
  it("runWorkflow keeps its frozen 9-arg signature", () => {
    expect(runWorkflow.length).toBe(9);
  });

  it("pins RunnerCallbacks / WorkflowResult / ExecutorConfig.githubApiBaseUrl", () => {
    // The github-mock seam the eval harness points at a fake GitHub.
    expectTypeOf<ExecutorConfig["githubApiBaseUrl"]>().toEqualTypeOf<string | undefined>();

    expectTypeOf<WorkflowResult>().toHaveProperty("success").toEqualTypeOf<boolean>();
    expectTypeOf<WorkflowResult>().toHaveProperty("phases");
    expectTypeOf<WorkflowResult>().toHaveProperty("prNumber").toEqualTypeOf<number | undefined>();
    expectTypeOf<WorkflowResult>().toHaveProperty("paused").toEqualTypeOf<boolean | undefined>();

    expectTypeOf<RunnerCallbacks>().toHaveProperty("postComment");
    expectTypeOf<RunnerCallbacks>().toHaveProperty("reporter");
    expectTypeOf<RunnerCallbacks["postComment"]>().toEqualTypeOf<((body: string) => Promise<StoredNotice | void>) | undefined>();
  });

  it("exposes the durable entry: runDurableWorkflow over a request, a YAML-shaped result", () => {
    expect(typeof barrel.runDurableWorkflow).toBe("function");
    expect(typeof barrel.getDurableWorkflow).toBe("function");
    expectTypeOf<DurableEvalRequest>().toHaveProperty("workflow").toEqualTypeOf<string>();
    expectTypeOf<DurableEvalRequest>().toHaveProperty("vars");
    expectTypeOf<DurableEvalRequest>().toHaveProperty("config");
    expectTypeOf<DurableEvalRequest>().toHaveProperty("executorConfig").toEqualTypeOf<ExecutorConfig>();
    expectTypeOf<DurableEvalResult>().toHaveProperty("success").toEqualTypeOf<boolean>();
    expectTypeOf<DurableEvalResult>().toHaveProperty("phases");
    expectTypeOf<DurableEvalResult>().toHaveProperty("scratch");
  });
});
