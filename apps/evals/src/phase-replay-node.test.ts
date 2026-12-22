/**
 * The persona a phase replay hands its agent. Core no longer writes a
 * workspace `AGENTS.md`; it passes the composed text as `run({ agentContext })`.
 * A replay must do the same, or a fixture kept after that change replays with
 * no persona at all, and one kept before it must keep loading its own file.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runSpy = vi.fn(async (_o: Record<string, unknown>) => ({ ok: true }));
vi.mock("agentic-pi", () => ({ run: runSpy }));

const { replayAgentContext, runPhaseAgent } = await import("./phase-replay-node.js");

describe("phase replay — the persona travels as text, as core passes it", () => {
  let ws: string;
  let checkout: string;
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "replay-ctx-"));
    checkout = join(ws, "repo");
    mkdirSync(checkout);
    runSpy.mockClear();
  });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  it("composes it from core's agent-context, at the workspace root, when the fixture has no AGENTS.md", () => {
    const ctx = replayAgentContext(checkout);
    expect(ctx?.path).toBe(join(ws, "AGENTS.md"));
    // Core's real composition (built-in agent-context), not a stand-in.
    expect(ctx?.content.length).toBeGreaterThan(0);
  });

  it("passes nothing for an older fixture that carries the written file (Pi's walk loads it)", () => {
    writeFileSync(join(ws, "AGENTS.md"), "# captured persona\n");
    expect(replayAgentContext(checkout, () => "composed")).toBeUndefined();
  });

  it("hands the composed persona to agentic-pi's run()", async () => {
    await runPhaseAgent({
      model: "scripted/x",
      thinking: null,
      prompt: "p",
      cwd: checkout,
      skillDirs: [],
      gateTimeoutSeconds: 5,
      sessionsDir: join(ws, "sessions"),
      phase: "falsify",
      agentContext: { path: join(ws, "AGENTS.md"), content: "PERSONA" },
    });
    expect(runSpy.mock.calls[0][0].agentContext).toEqual({ path: join(ws, "AGENTS.md"), content: "PERSONA" });

    writeFileSync(join(ws, "AGENTS.md"), "# captured persona\n");
    await runPhaseAgent({
      model: "scripted/x",
      thinking: null,
      prompt: "p",
      cwd: checkout,
      skillDirs: [],
      gateTimeoutSeconds: 5,
      sessionsDir: join(ws, "sessions"),
      phase: "falsify",
    });
    expect(runSpy.mock.calls[1][0]).not.toHaveProperty("agentContext");
  });
});
