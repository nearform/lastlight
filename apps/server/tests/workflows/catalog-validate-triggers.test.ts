/**
 * `validateTriggers` (#435 Phase 6, slice 2d): the boot checks over the enabled
 * workflows' `on:` triggers, and its wiring into `validateWorkflowCatalog`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { TriggerMatcher } from "lastlight-workflow-engine/durable";
import { validateTriggers, validateWorkflowCatalog } from "#src/workflows/catalog-validate.js";
import { autonomyStage, defineGuard, slackRepoTarget } from "#src/workflows/triggers/index.js";
import { resetRuntimeConfigForTests, setRuntimeConfig, type LastLightConfig } from "#src/config/config.js";
import { fixtureWorkflow, installCatalog, resetWorkflowCatalogForTest } from "./support/catalog.js";

function capture(): { log: LoggerPort; warnings: Array<[string, Record<string, unknown> | undefined]> } {
  const warnings: Array<[string, Record<string, unknown> | undefined]> = [];
  const noop = () => {};
  const log: LoggerPort = {
    debug: noop,
    info: noop,
    error: noop,
    fatal: noop,
    warn: (msg, fields) => warnings.push([msg, fields]),
    child: () => log,
  };
  return { log, warnings };
}

const wf = (name: string, on: TriggerMatcher[], extra: Parameters<typeof fixtureWorkflow>[0] = { name }) =>
  fixtureWorkflow({ ...extra, name, on });

const guard = defineGuard("custom", () => ({ run: true }));

afterEach(() => {
  resetWorkflowCatalogForTest();
  resetRuntimeConfigForTests();
});

describe("validateTriggers", () => {
  // No autonomy stages unless a test sets them: the shipped `build` stage
  // would otherwise refuse every fixture catalog that lacks `build`.
  beforeEach(() => setRuntimeConfig({ autonomy: { repos: [], stages: {}, budget: {} } } as unknown as LastLightConfig));

  it("accepts a label on a labeled event", () => {
    expect(() => validateTriggers([wf("sec", [{ event: "issue.labeled", label: "needs-security" }])])).not.toThrow();
    expect(() =>
      validateTriggers([wf("sec", [{ event: ["pr.labeled", "pr.opened"], label: "x" }], { name: "sec", policy: { prScoped: true } })]),
    ).not.toThrow();
  });

  it("rejects a label on an event that carries none", () => {
    expect(() => validateTriggers([wf("sec", [{ event: "issue.opened", label: "x" }])])).toThrow(
      /Workflow "sec" on\[0\]: label "x" needs an issue.labeled or pr.labeled event/,
    );
  });

  it("warns when a pull-request event targets a workflow that is not PR-scoped", () => {
    const { log, warnings } = capture();
    validateTriggers([wf("lint", [{ event: ["pr.opened", "issue.opened"] }])], log);
    expect(warnings).toEqual([[expect.stringMatching(/not PR-scoped/), { workflow: "lint", events: ["pr.opened"] }]]);
  });

  it("is quiet for a PR-scoped workflow", () => {
    const { log, warnings } = capture();
    validateTriggers([wf("lint", [{ event: "pr.opened" }], { name: "lint", policy: { prScoped: true } })], log);
    expect(warnings).toEqual([]);
  });

  it("warns about an unguarded label matcher (it never sees the bot's own label writes)", () => {
    const { log, warnings } = capture();
    validateTriggers(
      [
        wf("sec", [{ event: "issue.labeled", label: "needs-security" }]),
        wf("guarded", [{ event: "issue.labeled", label: "x", guard }]),
      ],
      log,
    );
    expect(warnings).toEqual([
      [expect.stringMatching(/label trigger has no guard/), { workflow: "sec", events: ["issue.labeled"], label: "needs-security" }],
    ]);
  });

  it("warns about an intent nothing classifies", () => {
    const { log, warnings } = capture();
    validateTriggers(
      [
        wf("deploy", [{ intent: ["deploy", "ship"], in: ["slack"] }], {
          name: "deploy",
          classification: { intent: "deploy", description: "Deploy" },
        }),
        wf("other", [{ intent: "*", in: ["pr"], tier: "fallback" }, { intent: ["chat", "status"], in: ["jira"] }]),
      ],
      log,
    );
    expect(warnings).toEqual([[expect.stringMatching(/classifier never emits/), { workflow: "deploy", intent: "ship" }]]);
  });

  it("warns when one command on one surface is declared twice and not every one is guarded", () => {
    const { log, warnings } = capture();
    validateTriggers(
      [
        wf("a", [{ command: "ship", in: ["pr"] }]),
        wf("b", [{ command: "ship", guard }]),
        wf("c", [{ command: "lint", in: ["pr"], guard }]),
        wf("d", [{ command: "lint", in: ["pr"], guard }]),
      ],
      log,
    );
    expect(warnings).toEqual([[expect.stringMatching(/every match runs/), { command: "ship on pr", workflows: ["a", "b"] }]]);
  });

  it("does not count a parameterised guard as missing", () => {
    const { log, warnings } = capture();
    validateTriggers(
      [wf("x", [{ intent: "build", in: ["slack"], guard: slackRepoTarget({ noRepo: "skip" }) }], {
        name: "x",
        classification: { intent: "build", description: "Build" },
      })],
      log,
    );
    expect(warnings).toEqual([]);
  });

  describe("autonomy stages", () => {
    const stages = (stagesCfg: Record<string, { enter: string; workflow: string }>) =>
      setRuntimeConfig({ autonomy: { repos: [], stages: stagesCfg, budget: {} } } as unknown as LastLightConfig);

    it("requires an enabled stage workflow to react to its label", () => {
      stages({ design: { enter: "needs-design", workflow: "design" } });
      expect(() => validateTriggers([wf("design", [{ event: "issue.labeled" }])])).toThrow(
        /Autonomy stage "design" dispatches workflow "design", which does not react to its label — add \{ event: "issue.labeled", guard: autonomyStage \}/,
      );
    });

    it("accepts the stage workflow declaring the autonomyStage matcher", () => {
      stages({ design: { enter: "needs-design", workflow: "design" } });
      expect(() => validateTriggers([wf("design", [{ event: ["issue.labeled"], guard: autonomyStage }])])).not.toThrow();
    });

    it("refuses a stage whose workflow is missing or disabled, as a cron's target is refused", () => {
      stages({ design: { enter: "needs-design", workflow: "design" } });
      expect(() => validateTriggers([wf("other", [])])).toThrow(
        /Autonomy stage "design" targets missing or disabled workflow: design/,
      );
    });

    it("a stage naming no workflow means build", () => {
      stages({ build: { enter: "ready-for-agent", workflow: "" } });
      expect(() => validateTriggers([wf("build", [])])).toThrow(/Autonomy stage "build" dispatches workflow "build"/);
    });
  });
});

describe("validateWorkflowCatalog runs validateTriggers", () => {
  it("over the enabled catalog", () => {
    installCatalog([wf("bad", [{ event: "pr.opened", label: "x" }], { name: "bad", policy: { prScoped: true } })], { builtIns: true });
    expect(() => validateWorkflowCatalog()).toThrow(/label "x" needs/);
  });

  it("and the built-ins pass", () => {
    installCatalog([], { builtIns: true });
    const { log, warnings } = capture();
    expect(() => validateWorkflowCatalog(log)).not.toThrow();
    expect(warnings).toEqual([]);
  });
});
