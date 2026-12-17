import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { clearWorkflowCache, getCrons, getCronOrigin, configureWorkflowAssets, loadPromptTemplate, resolveSkillPaths } from "#src/workflows/loader.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "loader-test-"));
}

describe("loader — crons (crons/<name>.yaml, #435 decision 13)", () => {
  let root: string;
  let overlay: string;

  const cron = (name: string, extra = "workflow: repo-health") => `name: ${name}\nschedule: "0 9 * * 1"\n${extra}\n`;
  function write(base: string, dir: string, file: string, body: string): void {
    mkdirSync(join(base, dir), { recursive: true });
    writeFileSync(join(base, dir, file), body);
  }

  beforeEach(() => {
    root = makeTempDir();
    overlay = makeTempDir();
    configureWorkflowAssets({ builtInRoot: root, overlayRoot: overlay });
  });

  afterEach(() => {
    configureWorkflowAssets();
  });

  it("loads every cron under crons/", () => {
    write(root, "crons", "weekly-health-report.yaml", cron("weekly-health-report", "workflow: repo-health\ncontext:\n  mode: report"));
    write(root, "crons", "repo-digest.yaml", cron("repo-digest", "handler: repo-digest"));

    const byName = Object.fromEntries(getCrons().map((c) => [c.name, c]));
    expect(Object.keys(byName).sort()).toEqual(["repo-digest", "weekly-health-report"]);
    expect(byName["weekly-health-report"]).toMatchObject({ schedule: "0 9 * * 1", workflow: "repo-health", context: { mode: "report" } });
    expect(byName["repo-digest"]!.handler).toBe("repo-digest");
  });

  it("accepts a file moved unchanged, `kind: cron` and all", () => {
    write(root, "crons", "a.yaml", `kind: cron\n${cron("a")}`);
    expect(getCrons().map((c) => c.name)).toEqual(["a"]);
  });

  it("lets an overlay shadow a built-in cron by name, and add its own", () => {
    write(root, "crons", "a.yaml", cron("a"));
    write(overlay, "crons", "renamed-file.yaml", `name: a\nschedule: "*/5 * * * *"\nworkflow: repo-health\n`);
    write(overlay, "crons", "b.yaml", cron("b"));

    const byName = Object.fromEntries(getCrons().map((c) => [c.name, c]));
    expect(Object.keys(byName).sort()).toEqual(["a", "b"]);
    expect(byName.a!.schedule).toBe("*/5 * * * *");
    expect(getCronOrigin("a")?.layer).toBe("overlay");
  });

  it("drops a cron in disabled.crons, and one whose workflow is disabled", () => {
    write(root, "crons", "a.yaml", cron("a"));
    write(root, "crons", "b.yaml", cron("b", "workflow: build"));
    write(root, "crons", "c.yaml", cron("c", "workflow: issue-triage"));
    configureWorkflowAssets({ builtInRoot: root, disabled: { crons: ["a"], workflows: ["build"] } });

    expect(getCrons().map((c) => c.name)).toEqual(["c"]);
  });

  it("refuses a cron left in workflows/, naming where it goes", () => {
    write(overlay, "workflows", "cron-nightly.yaml", `kind: cron\n${cron("nightly")}`);
    expect(() => getCrons()).toThrow(/crons no longer live in workflows\/ — move it to .*crons\/nightly\.yaml/);
  });

  it("rejects a cron missing its schedule", () => {
    write(root, "crons", "bad.yaml", "name: bad\nworkflow: build\n");
    expect(() => getCrons()).toThrow(/Invalid cron/);
  });

  it("rejects a cron with an unknown key, rather than ignoring a typo", () => {
    write(root, "crons", "typo.yaml", `${cron("typo")}conditon:\n  unless: webhooksEnabled\n`);
    expect(() => getCrons()).toThrow(/Invalid cron/);
  });

  it("rejects a cron declaring both workflow and handler", () => {
    write(root, "crons", "both.yaml", cron("both", "workflow: build\nhandler: repo-digest"));
    expect(() => getCrons()).toThrow(/exactly one of/);
  });

  it("returns no crons when the directory is missing", () => {
    expect(getCrons()).toEqual([]);
  });
});

describe("loader — prompt templates", () => {
  let dir: string;

  beforeEach(() => {
    dir = makeTempDir();
    configureWorkflowAssets({ builtInRoot: dir });
    clearWorkflowCache();
  });

  afterEach(() => {
    configureWorkflowAssets();
  });

  it("loads a prompt template file", () => {
    mkdirSync(join(dir, "workflows", "prompts"), { recursive: true });
    writeFileSync(join(dir, "workflows", "prompts", "architect.md"), "You are the ARCHITECT.");

    const content = loadPromptTemplate("prompts/architect.md");
    expect(content).toBe("You are the ARCHITECT.");
  });

  it("throws when prompt template file is missing", () => {
    expect(() => loadPromptTemplate("prompts/nonexistent.md")).toThrow(/not found/i);
  });
});

describe("loader — resolveSkillPaths", () => {
  it("resolves known skill names to absolute directory paths", () => {
    const paths = resolveSkillPaths(["issue-triage", "pr-review"]);
    expect(paths).toHaveLength(2);
    expect(paths[0]).toMatch(/skills\/issue-triage$/);
    expect(paths[1]).toMatch(/skills\/pr-review$/);
  });

  it("throws on unknown skill name", () => {
    expect(() => resolveSkillPaths(["this-skill-does-not-exist"])).toThrow(/Skill not found/);
  });

  it("throws on path-traversal in skill name", () => {
    expect(() => resolveSkillPaths(["#src/etc/passwd"])).toThrow(/Invalid skill name/);
  });
});
