import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { configureWorkflowAssets, getCrons } from "#src/workflows/loader.js";
import { catalogVersion, findWorkflow, listWorkflows, workflowByIntent } from "#src/workflows/catalog.js";
import { validateWorkflowCatalog } from "#src/workflows/catalog-validate.js";
import { builtInDurableWorkflows } from "#src/workflows/durable/workflows/index.js";
import { fixtureWorkflow, installCatalog, resetWorkflowCatalogForTest } from "./support/catalog.js";

/**
 * The workflow catalog: what routing, classification, chat, triggers, the PR
 * run lock and the target policy know about the workflows — read off the
 * registered durable definitions, never the workflow YAML (#435 Phase 3).
 */

afterEach(() => {
  configureWorkflowAssets();
  resetWorkflowCatalogForTest();
});

const classified = (name: string, intent: string) =>
  fixtureWorkflow({ name, classification: { intent, description: `${intent.toUpperCase()} — do a ${intent}` } });

describe("the catalog", () => {
  it("defaults to the built-in ports", () => {
    expect(listWorkflows().map((d) => d.name)).toEqual(builtInDurableWorkflows.map((d) => d.name).sort());
  });

  it("hides a workflow in disabled.workflows from every lookup", () => {
    configureWorkflowAssets({ disabled: { workflows: ["build"] } });
    expect(listWorkflows().some((d) => d.name === "build")).toBe(false);
    expect(findWorkflow("build")).toBeUndefined();
    expect(workflowByIntent("build")).toBeUndefined();
  });

  it("workflowByIntent returns the owning workflow", () => {
    installCatalog([classified("incident-flow", "incident")], { builtIns: true });
    expect(workflowByIntent("incident")?.name).toBe("incident-flow");
    expect(workflowByIntent("nope")).toBeUndefined();
  });

  it("moves its version on every install, so memoised readers re-derive", () => {
    const before = catalogVersion();
    installCatalog([classified("incident-flow", "incident")]);
    expect(catalogVersion()).not.toBe(before);
  });
});

describe("validateWorkflowCatalog — classification (issue #164)", () => {
  it("passes for the built-ins", () => {
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });

  it("passes for a single classification owner", () => {
    installCatalog([classified("incident-flow", "incident")], { builtIns: true });
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });

  it("rejects two workflows claiming the same intent", () => {
    installCatalog([classified("incident-a", "incident"), classified("incident-b", "incident")]);
    expect(() => validateWorkflowCatalog()).toThrow(/both claim classifier intent "incident"/);
  });

  it("rejects two intents that derive the same prompt token", () => {
    installCatalog([classified("one", "qa-check"), classified("two", "qacheck")]);
    expect(() => validateWorkflowCatalog()).toThrow(/same classifier token/);
  });

  it("rejects a workflow claiming a reserved control intent", () => {
    installCatalog([classified("chatty", "chat")]);
    expect(() => validateWorkflowCatalog()).toThrow(/reserved control intent/);
  });

  it("rejects a missing base classifier template", () => {
    const empty = mkdtempSync(join(tmpdir(), "catalog-no-classifier-"));
    mkdirSync(join(empty, "workflows"), { recursive: true });
    configureWorkflowAssets({ builtInRoot: empty });
    installCatalog([classified("incident-flow", "incident")]);
    expect(() => validateWorkflowCatalog()).toThrow(/classifier\.md/);
  });
});

describe("validateWorkflowCatalog — route targets", () => {
  it("fails fast when a route targets a missing workflow", () => {
    expect(() => validateWorkflowCatalog({ github: { issue_opened: "missing-workflow" }, slack: {}, jira: {} } as never)).toThrow(
      /missing workflow/i,
    );
  });

  it("fails fast when a route targets a disabled workflow", () => {
    configureWorkflowAssets({ disabled: { workflows: ["issue-triage"] } });
    expect(() => validateWorkflowCatalog({ github: { issue_opened: "issue-triage" }, slack: {}, jira: {} } as never)).toThrow(
      /disabled workflow/i,
    );
  });

  it("rejects an unsafe target", () => {
    expect(() => validateWorkflowCatalog({ github: { issue_opened: "../x" }, slack: {}, jira: {} } as never)).toThrow(
      /Unsafe route target/,
    );
  });

  it("allows configured internal route handlers", () => {
    expect(() =>
      validateWorkflowCatalog({ github: { approval_response: "approval-response" }, slack: { chat: "chat" }, jira: {} } as never),
    ).not.toThrow();
  });

  it("accepts a route to a workflow registered beside the built-ins", () => {
    installCatalog([fixtureWorkflow({ name: "extra" })], { builtIns: true });
    expect(() => validateWorkflowCatalog({ github: { issue_opened: "extra" }, slack: {}, jira: {} } as never)).not.toThrow();
  });
});

describe("validateWorkflowCatalog — cron targets", () => {
  function overlayWithCron(body: string): void {
    const overlay = mkdtempSync(join(tmpdir(), "catalog-cron-"));
    mkdirSync(join(overlay, "crons"), { recursive: true });
    writeFileSync(join(overlay, "crons", "nightly.yaml"), body);
    configureWorkflowAssets({ builtInRoot: process.cwd(), overlayRoot: overlay });
  }

  it("passes for the built-in crons, all eight of them", () => {
    configureWorkflowAssets({ builtInRoot: process.cwd() });
    expect(getCrons().map((c) => c.name).sort()).toEqual([
      "check-prs-awaiting-review",
      "fix-red-dependency-prs",
      "merge-green-dependency-prs",
      "pick-up-ready-issues",
      "repo-digest",
      "triage-new-issues",
      "weekly-health-report",
      "weekly-security-scan",
    ]);
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });

  it("fails fast when a cron targets a missing workflow", () => {
    overlayWithCron(`name: nightly\nschedule: "0 0 * * *"\nworkflow: does-not-exist\n`);
    expect(() => validateWorkflowCatalog()).toThrow(/Cron "nightly" targets missing or disabled workflow/i);
  });

  it("accepts a cron targeting a workflow registered beside the built-ins", () => {
    installCatalog([fixtureWorkflow({ name: "nightly-thing" })], { builtIns: true });
    overlayWithCron(`name: nightly\nschedule: "0 0 * * *"\nworkflow: nightly-thing\n`);
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });

  it("does not check a handler cron (the registry is built later, and may lack it)", () => {
    overlayWithCron(`name: nightly\nschedule: "0 0 * * *"\nhandler: not-registered\n`);
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });
});

describe("validateWorkflowCatalog — each workflow's prompts and skills", () => {
  it("passes for the built-ins on the packaged assets", () => {
    configureWorkflowAssets({ builtInRoot: process.cwd() });
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });

  it("fails boot when disabled.prompts names a prompt a registered workflow uses", () => {
    configureWorkflowAssets({ builtInRoot: process.cwd(), disabled: { prompts: ["prompts/architect.md"] } });
    expect(() => validateWorkflowCatalog()).toThrow(/Workflow "build" prompt "prompts\/architect\.md": .*disabled/);
  });

  it("fails boot when disabled.skills names a skill a registered workflow uses", () => {
    configureWorkflowAssets({ builtInRoot: process.cwd(), disabled: { skills: ["issue-triage"] } });
    expect(() => validateWorkflowCatalog()).toThrow(/Workflow "issue-triage" skill "issue-triage": .*disabled/);
  });

  it("fails boot when a prompt a registered workflow uses resolves on no layer", () => {
    const empty = mkdtempSync(join(tmpdir(), "catalog-no-prompts-"));
    mkdirSync(join(empty, "workflows", "prompts"), { recursive: true });
    writeFileSync(join(empty, "workflows", "prompts", "classifier.md"), "classify\n");
    configureWorkflowAssets({ builtInRoot: empty });
    installCatalog(builtInDurableWorkflows.filter((d) => d.name === "answer"));
    expect(() => validateWorkflowCatalog()).toThrow(/Workflow "answer" prompt "prompts\/answer\.md"/);
  });

  it("does not count the assets of a disabled workflow", () => {
    configureWorkflowAssets({
      builtInRoot: process.cwd(),
      disabled: { workflows: ["issue-triage"], skills: ["issue-triage"] },
    });
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });

  it("skips a registered workflow that declares no assets (a test fixture)", () => {
    configureWorkflowAssets({ builtInRoot: process.cwd() });
    installCatalog([fixtureWorkflow({ name: "fixture-only" })], { builtIns: true });
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });

  it("checks a workflow that is not a built-in when it declares assets", () => {
    configureWorkflowAssets({ builtInRoot: process.cwd() });
    installCatalog([fixtureWorkflow({ name: "added", assets: { prompts: ["prompts/review.md"], skills: ["code-review"] } })], { builtIns: true });
    expect(() => validateWorkflowCatalog()).not.toThrow();
    installCatalog([fixtureWorkflow({ name: "added", assets: { prompts: ["prompts/no-such.md"], skills: [] } })], { builtIns: true });
    expect(() => validateWorkflowCatalog()).toThrow(/Workflow "added" prompt "prompts\/no-such\.md"/);
    installCatalog([fixtureWorkflow({ name: "added", assets: { prompts: [], skills: ["no-such-skill"] } })], { builtIns: true });
    expect(() => validateWorkflowCatalog()).toThrow(/Workflow "added" skill "no-such-skill"/);
  });
});
