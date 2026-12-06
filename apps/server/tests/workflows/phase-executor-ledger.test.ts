import { describe, it, expect, vi } from "vitest";
import { runPhase } from "lastlight-workflow-engine";
import type { ExecutorConfig } from "lastlight-workflow-engine";
import {
  FakeAgentPort,
  InMemoryStateStore,
  noopLiveness,
  noopObservability,
} from "lastlight-workflow-engine/test-support";

/**
 * Reproduces the `be203c6f` failure mode: provisioning (prePopulateWorkspace)
 * throws *before* the agent runs. The runPhaseLedger catch must finish the
 * `executions` row as failed — otherwise it stays `started` forever (renders
 * `…` in the CLI/dashboard instead of `✗`) and the phase is never retried.
 */
class ThrowingAgentPort extends FakeAgentPort {
  override async runAgent(): Promise<never> {
    throw new Error("prePopulate: refusing to embed a token (simulated provisioning failure)");
  }
}

describe("runPhase — provisioning throw finishes the ledger row failed", () => {
  it("records success:false / error_fatal and leaves the phase retryable (not done)", async () => {
    const store = new InMemoryStateStore("run-1");
    const recordFinish = vi.spyOn(store.executions, "recordFinish");
    const deps = {
      store,
      agent: new ThrowingAgentPort(),
      liveness: noopLiveness,
      observability: noopObservability,
    };
    const config = { sandbox: "none" } as unknown as ExecutorConfig;

    await expect(
      runPhase("build", "architect", "task-1", "trigger-1", "the prompt", config, deps, undefined, "run-1"),
    ).rejects.toThrow(/simulated provisioning failure/);

    // The row was finished *failed* — not left dangling at `started`.
    expect(recordFinish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ success: false, stopReason: "error_fatal" }),
    );
    // shouldRunPhase now says "run" (retryable), never "done".
    expect(await store.executions.shouldRunPhase("build:architect", "trigger-1", "run-1")).toBe("run");
  });
});

describe("runPhase — the ledger row learns where the transcript is and which model ran", () => {
  it("passes the agent port's transcript path to recordSessionId and the resolved model to recordStart", async () => {
    const store = new InMemoryStateStore("run-1");
    const recordStart = vi.spyOn(store.executions, "recordStart");
    const recordSessionId = vi.spyOn(store.executions, "recordSessionId");
    const agent = new FakeAgentPort({ success: true, output: "ok", turns: 1, durationMs: 1, sessionId: "ses-1" });
    agent.transcriptPathFor = (id) => `-home-agent-workspace/${id}.jsonl`;
    const deps = { store, agent, liveness: noopLiveness, observability: noopObservability };
    const config = { sandbox: "none", model: "anthropic/default" } as unknown as ExecutorConfig;

    await runPhase("build", "architect", "task-1", "trigger-1", "p", config, deps, "openai/override", "run-1");

    expect(recordStart).toHaveBeenCalledWith(expect.objectContaining({ model: "openai/override" }));
    expect(recordSessionId).toHaveBeenCalledWith(expect.any(String), "ses-1", "-home-agent-workspace/ses-1.jsonl");
  });
});
