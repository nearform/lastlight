/**
 * The in-process adapter (`none`) stops a real agentic-pi session when its
 * signal aborts (#435): the running tool call dies, no further model turn
 * starts, and the turn rejects with `SandboxAbortedError`.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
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

/** True while a process with this pid exists (signal 0 only probes). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Poll `check` until it holds or `ms` passes; returns whether it held. */
async function eventually(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

describe("InProcessSandbox — abort signal", () => {
  // Nothing here is timed from the start of the turn: a real agentic-pi
  // session's setup is unbounded when the full suite shares the machine (it
  // took 18 s once, failing a 15 s bound that measured setup, not the abort).
  // The abort fires once the tool's shell has written its pid; the proof is
  // that the shell is dead and no second model turn ran — neither depends on
  // how loaded the machine is.
  it("aborting mid tool call kills the tool and ends the session without another model turn", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ll-abort-state-"));
    const pidFile = join(stateDir, "tool.pid");
    try {
      const handle = registerScript("abort-me", [
        // `exec` keeps the pid: the shell that wrote it becomes the sleep.
        { toolCalls: [{ name: "bash", args: { command: `echo $$ > ${pidFile}; exec sleep 120` } }] },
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
      let abortedAt = 0;
      const abortOnceRunning = async () => {
        await eventually(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 60_000);
        abortedAt = Date.now();
        controller.abort(new Error("run cancelled"));
      };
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
            if (e.type === "tool_execution_start") void abortOnceRunning();
          },
        ),
      ).rejects.toThrow(/in-process agent aborted: run cancelled/);
      // Rejected because of the abort, not after the 120 s tool ran out.
      expect(abortedAt).toBeGreaterThan(0);
      expect(Date.now() - abortedAt).toBeLessThan(60_000);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(await eventually(() => !alive(pid), 10_000)).toBe(true);
      expect(handle.calls.length).toBe(1);
      await sandbox.dispose();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
    // Room for a slow session setup on a loaded machine; a passing run takes
    // a second or two.
  }, 180_000);
});
