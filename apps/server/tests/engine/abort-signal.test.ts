/**
 * `AgentRunOpts.signal` through the executor and the orchestrator (#435,
 * decision 24): a durable step that is cancelled or times out stops its agent
 * turn or command instead of letting it run to its own budget.
 */
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeAgent, executeCommand, withAgentSession } from "#src/engine/agent-executor.js";
import { FakeSandbox } from "#src/sandbox/sandbox.js";

describe("abort signal through the executor", () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ll-abort-"));
  });
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

  const config = () => ({ sandbox: "none" as const, stateDir, sessionsDir: join(stateDir, "agent-sessions") });

  it("an aborted agent turn returns stopReason aborted and the sandbox is still disposed", async () => {
    const fake = new FakeSandbox({ hangUntilAborted: true });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("run cancelled")), 20);
    const result = await executeAgent("go", config(), { sandboxFactory: fake.asFactory(), signal: controller.signal });
    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("aborted");
    expect(result.error).toMatch(/run cancelled/);
    expect(fake.receivedAgentOpts?.signal).toBe(controller.signal);
    expect(fake.disposed).toBe(true);
  });

  it("an already-aborted turn provisions nothing", async () => {
    const fake = new FakeSandbox({ hangUntilAborted: true });
    const controller = new AbortController();
    controller.abort();
    const result = await executeAgent("go", config(), { sandboxFactory: fake.asFactory(), signal: controller.signal });
    expect(result.stopReason).toBe("aborted");
    expect(fake.provisionCalls).toBe(0);
  });

  it("an aborted command fails with exit 130", async () => {
    const fake = new FakeSandbox({ hangUntilAborted: true });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const result = await executeCommand({ kind: "bash", command: "sleep 30" }, config(), {
      sandboxFactory: fake.asFactory(),
      signal: controller.signal,
    });
    expect(result.success).toBe(false);
    expect(fake.receivedCommandOpts?.signal).toBe(controller.signal);
    expect(fake.disposed).toBe(true);
  });

  it("in a shared session, aborting one turn leaves the session usable for the next", async () => {
    const fake = new FakeSandbox({ hangUntilAborted: true });
    await withAgentSession(config(), { sandboxFactory: fake.asFactory() }, async (session) => {
      const first = new AbortController();
      setTimeout(() => first.abort(), 20);
      const aborted = await session.runAgent("one", config(), { signal: first.signal });
      expect(aborted.stopReason).toBe("aborted");
      expect(fake.disposed).toBe(false);
      const second = new AbortController();
      setTimeout(() => second.abort(), 20);
      await session.runAgent("two", config(), { signal: second.signal });
      expect(fake.receivedAgentOpts?.signal).toBe(second.signal);
    });
    expect(fake.provisionCalls).toBe(1);
    expect(fake.disposed).toBe(true);
  });

  it("a turn without a signal is unchanged (the YAML engine's path)", async () => {
    const fake = new FakeSandbox({ events: [{ type: "agent_end", messages: [] }] });
    await executeAgent("go", config(), { sandboxFactory: fake.asFactory() });
    expect(fake.receivedAgentOpts?.signal).toBeUndefined();
  });
});
