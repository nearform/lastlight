/**
 * The in-process adapter (`none`) stops a real agentic-pi session when its
 * signal aborts (#435): the running tool call dies, no further model turn
 * starts, and the turn rejects with `SandboxAbortedError`.
 */
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript } from "agentic-pi/testing";
import { sandboxFor } from "#src/sandbox/sandbox.js";

let agentDir: string;
let prevAgentDir: string | undefined;

beforeAll(() => {
  // Isolate from the developer's ~/.pi/agent (extensions, settings, auth).
  agentDir = mkdtempSync(join(tmpdir(), "ll-abort-agent-"));
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});
afterAll(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});
afterEach(() => clearScripts());

describe("InProcessSandbox — abort signal", () => {
  it("aborting mid tool call ends the session without another model turn", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ll-abort-state-"));
    try {
      const handle = registerScript("abort-me", [
        { toolCalls: [{ name: "bash", args: { command: "sleep 30" } }] },
        { text: "must never be reached" },
      ]);
      const sandbox = sandboxFor("none", {
        taskId: "abort-task",
        egress: { unrestricted: false, hosts: [] },
        env: {},
        stateDir,
      });
      const prov = await sandbox.provision();
      const controller = new AbortController();
      const started = Date.now();
      await expect(
        sandbox.runAgent(
          "abort-task",
          "go",
          {
            model: "scripted/abort-me",
            sandboxEnv: {},
            agentCwd: prov.agentCwd,
            timeoutSeconds: 600,
            gateTimeoutSeconds: 600,
            signal: controller.signal,
          },
          (e) => {
            // Abort once the tool call is running, so it is the tool the abort kills.
            if (e.type === "tool_execution_start") setTimeout(() => controller.abort(new Error("run cancelled")), 100);
          },
        ),
      ).rejects.toThrow(/in-process agent aborted: run cancelled/);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(handle.calls.length).toBe(1);
      await sandbox.dispose();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
    // A real agentic-pi session: its setup alone runs past vitest's 5 s
    // default when the full suite shares the machine.
  }, 30_000);
});
