/**
 * The run's retry budget (`maxRetries` / `retryBaseDelayMs`, or agentic-pi's
 * bumped defaults) reaches pi's retry loop.
 *
 * The budget is applied as a SettingsManager override, and the resource
 * loader's `reload()` re-reads settings from disk — dropping every override
 * made before it. Since the loader and the session share one SettingsManager
 * (so project trust holds for both), the overrides must be applied again after
 * the reload. Driven through a real session: a turn that fails with an error
 * pi retries, counted by the scripted provider.
 */
import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../src/index.js";
import { clearScripts, registerScript } from "../src/testing/index.js";

let agentDir: string;
let prevAgentDir: string | undefined;

before(() => {
  agentDir = mkdtempSync(join(tmpdir(), "agentic-pi-retry-agent-"));
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

afterEach(() => clearScripts());

/** Every turn fails with an error pi classifies as transient. */
async function attemptsWith(key: string, maxRetries: number): Promise<number> {
  const transient = { stopReason: "error" as const, errorMessage: "503 Service Unavailable: overloaded" };
  const handle = registerScript(key, [transient, transient, transient, transient, transient, transient, transient]);
  const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-retry-"));
  try {
    await run({
      model: `scripted/${key}`,
      prompt: "go",
      cwd,
      noSession: true,
      noSkills: true,
      webSearch: false,
      fileSearch: false,
      maxRetries,
      retryBaseDelayMs: 1,
      authFile: join(agentDir, "auth.json"),
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  return handle.calls.length;
}

describe("retry budget", () => {
  test("maxRetries: 0 means one attempt", async () => {
    assert.equal(await attemptsWith("retry-zero", 0), 1);
  });

  test("maxRetries: 2 means three attempts", async () => {
    assert.equal(await attemptsWith("retry-two", 2), 3);
  });
});
