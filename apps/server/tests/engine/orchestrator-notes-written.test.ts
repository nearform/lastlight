/**
 * Which of the run's handoff notes a turn wrote (`notesWritten`, #655): the
 * orchestrator snapshots the notes dir once the workspace is ready, before the
 * agent runs, and reports the files whose change time moved. The reviewer's
 * verdict-file fallback trusts only a file the turn wrote.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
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
  { type: "session", id: "sess-notes" },
  {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } },
  },
  { type: "agent_end", messages: [] },
];
const checkout: PrePopulateSpec = { owner: "acme", repo: "api", branch: "feature", token: "t" };
const NOTES = ".lastlight/issue-7";

describe("notesWritten on a turn's result (#655)", () => {
  let stateDir: string;
  let overlay: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ll-notes-"));
    overlay = mkdtempSync(join(tmpdir(), "ll-notes-overlay-"));
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS"]) vi.stubEnv(k, "");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlay);
    writeFileSync(join(overlay, "config.yaml"), "botName: test-bot\n");
    loadConfig();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(overlay, { recursive: true, force: true });
  });

  const turn = (duringRunAgent: (cwd: string) => void, notesDir: string | null = NOTES) =>
    runSandboxedAgent("review it", {
      config: { sandbox: "none", stateDir, sessionsDir: join(stateDir, "agent-sessions"), ...(notesDir ? { notesDir } : {}) },
      taskId: "t-notes",
      stateDir,
      backend: "none",
      env: {},
      prePopulate: checkout,
      sandboxFactory: new FakeSandbox({ events, duringRunAgent }).asFactory(),
    });

  it("names the notes the turn wrote", async () => {
    const result = await turn((cwd) => {
      mkdirSync(join(cwd, NOTES), { recursive: true });
      writeFileSync(join(cwd, NOTES, "reviewer-verdict.md"), "VERDICT: APPROVED\n");
    });
    expect(result.success).toBe(true);
    expect(result.notesWritten).toEqual(["reviewer-verdict.md"]);
  });

  it("is empty when the turn wrote none", async () => {
    const result = await turn(() => {});
    expect(result.notesWritten).toEqual([]);
  });

  it("is absent for a run with no notes location (unknown, not 'nothing')", async () => {
    const result = await turn(() => {}, null);
    expect(result.notesWritten).toBeUndefined();
  });
});
