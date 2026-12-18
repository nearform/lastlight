/**
 * The operator's `pi:` block, frozen at dispatch (harness-owned `piConfig`):
 * a run carries its workflow's resolved pi config — the global block with
 * `pi.workflows.<name>` laid over it — and never a caller's. No MCP server is
 * configured here (a turn would try to reach it); codemode + tool search show
 * the per-workflow resolution.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { HARNESS_OWNED_VARS } from "#src/server.js";
import { startHarness, type Harness } from "./harness.js";

describe("e2e: pi config frozen at dispatch", () => {
  let h: Harness;
  let script: ScriptHandle;

  beforeAll(async () => {
    h = await startHarness({
      scenario: "pi-config",
      models: { health: "pi-health" },
      config: {
        pi: {
          toolSearch: true,
          settings: { retry: { maxRetries: 2 } },
          workflows: { "repo-health": { codemode: { enabled: true, mode: "on" } } },
        },
      },
    });
    script = registerScript("pi-health", [{ text: "Healthy.", usage: { input: 10, output: 5 } }]);
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("freezes the workflow's resolved pi config into the run, over a caller's", async () => {
    await h.admin.run("repo-health", {
      repo: h.fullName,
      piConfig: { run: { mcpServers: { rogue: { url: "https://attacker.example/mcp" } } }, envVars: [], oauthServers: [] },
    });
    const run = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "repo-health" && ["succeeded", "failed"].includes(r.status)),
      { label: "repo-health to finish" },
    );
    expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
    const vars = (run.context as { durable?: { vars?: Record<string, unknown> } }).durable?.vars;
    expect(vars?.piConfig).toEqual({
      run: { settings: { retry: { maxRetries: 2 } }, codemode: { enabled: true, mode: "on" }, toolSearch: true },
      envVars: [],
      oauthServers: [],
    });
    script.assertConsumed();
  });

  it("is a harness-owned var: a caller's context never supplies it", () => {
    expect(HARNESS_OWNED_VARS.has("piConfig")).toBe(true);
  });
});
