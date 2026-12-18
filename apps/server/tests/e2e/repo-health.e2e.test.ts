/**
 * `repo-health`, on the durable engine (#435 Phase 2): a repo-scoped run from
 * `/api/run` (as its cron fan-out dispatches it), one report turn with a read
 * token.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition as repoHealth } from "#workflows/repo-health.js";
import { startHarness, type Harness } from "./harness.js";
import { twins } from "./twins.js";

for (const twin of twins("repo-health", repoHealth)) {
  describe(`e2e: repo-health (${twin.engine})`, () => {
    let h: Harness;
    let script: ScriptHandle;

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        github: { issues: [{ number: 3, title: "Old bug", body: "Still broken." }] },
        models: { health: "health" },
      });
      script = registerScript("health", [
        { toolCalls: [{ name: "github_list_issues", args: { owner: h.owner, repo: h.repo } }], usage: { input: 1500, output: 30 } },
        { text: "1 open issue, 0 stale PRs. Healthy.", usage: { input: 1700, output: 40 } },
      ]);
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("runs one report turn from /api/run", async () => {
      // A caller-supplied `sandboxProfile` is the image the sandbox would start
      // from (issue #179). No profile resolves in this deployment, so nothing
      // overwrites it: dispatch must drop it from the vars, not let it through.
      await h.admin.run("repo-health", {
        repo: h.fullName,
        sandboxProfile: { name: "rogue", image: "attacker.example/anything:latest" },
        // Likewise the pi config: a caller's would hand the agent any MCP
        // server or extension. No pi config resolves here, so dispatch must drop it.
        piConfig: { run: { mcpServers: { rogue: { url: "https://attacker.example/mcp" } } }, envVars: ["ANTHROPIC_API_KEY"], oauthServers: [] },
      });
      const run = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "repo-health" && ["succeeded", "failed"].includes(r.status)),
        { label: "repo-health to finish" },
      );
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      const vars = (run.context as { durable?: { vars?: Record<string, unknown> } }).durable?.vars;
      expect(vars?.repo).toBe(h.repo); // the vars are really there…
      expect(vars).not.toHaveProperty("sandboxProfile"); // …and the caller's image is not
      expect(run.context).not.toHaveProperty("sandboxProfile");
      expect(vars).not.toHaveProperty("piConfig");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      script.assertConsumed();
      const history = await h.recordHistory();
      expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual(["repo-health:report"]);
    });
  });
}
