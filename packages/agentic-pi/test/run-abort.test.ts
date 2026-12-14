import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run, type RunOptions } from "../src/index.js";
import { clearScripts, registerScript } from "../src/testing/index.js";

// `RunOptions.signal` (lastlight#435): a durable run that is cancelled, or a
// step that times out, must stop the agent rather than let it bill on.

let agentDir: string;
let prevAgentDir: string | undefined;

before(() => {
  agentDir = mkdtempSync(join(tmpdir(), "agentic-pi-abort-agent-"));
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

afterEach(() => clearScripts());

function options(cwd: string, model: string, signal: AbortSignal): RunOptions {
  return {
    model,
    prompt: "go",
    cwd,
    noSession: true,
    noSkills: true,
    webSearch: false,
    fileSearch: false,
    maxRetries: 0,
    authFile: join(agentDir, "auth.json"),
    signal,
  };
}

describe("run() abort signal", () => {
  test("an abort during a tool call ends the run without another model turn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-abort-"));
    try {
      const handle = registerScript("slow", [
        { toolCalls: [{ name: "bash", args: { command: "sleep 30" } }] },
        { text: "must never be reached" },
      ]);
      const controller = new AbortController();
      // Abort once the model has been called and its `sleep 30` tool call is
      // under way, not on a fixed timer: a slow runner may not reach the first
      // model call within any fixed delay (CI did not within 300 ms).
      const abortInTool = (async () => {
        while (handle.calls.length === 0) await new Promise((r) => setTimeout(r, 10));
        await new Promise((r) => setTimeout(r, 200));
        controller.abort();
      })();
      const started = Date.now();
      const result = await run(options(cwd, "scripted/slow", controller.signal));
      await abortInTool;
      assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
      assert.equal(handle.calls.length, 1);
      assert.equal(result.agentEnded, true);
      assert.notEqual(result.finalText, "must never be reached");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("an already-aborted signal never sends the prompt", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-abort-"));
    try {
      const handle = registerScript("never", [{ text: "unreachable" }]);
      const controller = new AbortController();
      controller.abort();
      const result = await run(options(cwd, "scripted/never", controller.signal));
      assert.equal(handle.calls.length, 0);
      assert.equal(result.ok, false);
      assert.ok(result.records.some((r) => r.type === "fatal_error"));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
