/**
 * The orchestrator hands each agent turn its `trustProject` decision — the
 * operator's `pi.trustProject` for the checked-out repo, never for a fork PR —
 * through `RunAgentOpts`, which every adapter forwards to agentic-pi as
 * `--trust-project` / `trustProject`. Driven through the real orchestrator
 * against a FakeSandbox that records what it was given.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import { loadConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import { runSandboxedAgent } from "#src/engine/executors/orchestrator.js";
import { FakeSandbox, type PrePopulateSpec, type SandboxEvent } from "#src/sandbox/sandbox.js";

const events: SandboxEvent[] = [
  { type: "session", id: "sess-trust" },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    },
  },
  { type: "agent_end", messages: [] },
];

describe("trustProject reaches the agent turn", () => {
  let stateDir: string;
  let overlay: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ll-trust-"));
    overlay = mkdtempSync(join(tmpdir(), "ll-trust-overlay-"));
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS"]) vi.stubEnv(k, "");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlay);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(overlay, { recursive: true, force: true });
  });

  async function trustFor(configYaml: string, prePopulate?: PrePopulateSpec): Promise<boolean | undefined> {
    writeFileSync(join(overlay, "config.yaml"), configYaml);
    loadConfig();
    const fake = new FakeSandbox({ events });
    const result = await runSandboxedAgent("do it", {
      config: { sandbox: "none", stateDir, sessionsDir: join(stateDir, "agent-sessions") },
      taskId: "t-trust",
      stateDir,
      backend: "none",
      env: {},
      prePopulate,
      sandboxFactory: fake.asFactory(),
    });
    expect(result.success).toBe(true);
    return fake.receivedAgentOpts?.trustProject;
  }

  const checkout: PrePopulateSpec = { owner: "acme", repo: "api", branch: "feature", token: "t" };

  it("is false by default", async () => {
    expect(await trustFor("botName: test-bot\n", checkout)).toBe(false);
  });

  it("is true for a repo the operator trusts", async () => {
    expect(await trustFor("pi:\n  trustProject: [acme/api]\n", checkout)).toBe(true);
  });

  it("is false for a fork PR's head, even when every repo is trusted", async () => {
    expect(await trustFor("pi:\n  trustProject: true\n", { ...checkout, headFetchRef: "refs/pull/7/head" })).toBe(false);
  });
});
