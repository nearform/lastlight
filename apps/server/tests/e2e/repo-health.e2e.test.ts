/**
 * `repo-health`, on both engines (#435 Phase 2): a repo-scoped run from
 * `/api/run` (as its cron fan-out dispatches it), one report turn with a read
 * token. The durable run must record the same history as the YAML one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition as repoHealth } from "#src/workflows/durable/workflows/repo-health.js";
import { startHarness, type Harness } from "./harness.js";
import { expectTwinHistories, twins } from "./twins.js";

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
      await h.admin.run("repo-health", { repo: h.fullName });
      const run = await h.waitForRun(
        (runs) => runs.find((r) => r.workflowName === "repo-health" && ["succeeded", "failed"].includes(r.status)),
        { label: "repo-health to finish" },
      );
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      script.assertConsumed();
      const history = await h.recordHistory();
      expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual(["repo-health:report"]);
    });
  });
}

describe("e2e: repo-health twins", () => {
  it("record the same history on both engines", () => expectTwinHistories("repo-health"));
});
