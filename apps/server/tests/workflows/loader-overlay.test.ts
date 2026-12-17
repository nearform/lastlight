import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  OVERLAY_WORKFLOWS_DOCS,
  clearWorkflowCache,
  configureWorkflowAssets,
  createAssetResolver,
  getAssetLayers,
  getCrons,
  getDisabledAssets,
  loadAgentContext,
  loadPromptTemplate,
  loadSkillRaw,
  makeLayer,
  validateAssets,
} from "#src/workflows/loader.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "lastlight-loader-test-"));
}

const wf = (name: string) => `name: ${name}\nphases:\n  - name: p\n    type: context\n`;

function write(base: string, dir: string, file: string, body: string): void {
  mkdirSync(join(base, dir), { recursive: true });
  writeFileSync(join(base, dir, file), body);
}

describe("workflow asset overlay", () => {
  let builtIn: string;
  let overlay: string;

  beforeEach(() => {
    builtIn = tmp();
    overlay = tmp();
    configureWorkflowAssets({ builtInRoot: builtIn, overlayRoot: overlay });
    clearWorkflowCache();
  });

  afterEach(() => {
    configureWorkflowAssets();
    clearWorkflowCache();
  });

  it("resolves prompts and skills from overlay before built-in", () => {
    write(builtIn, "workflows/prompts", "x.md", "built-in prompt");
    write(overlay, "workflows/prompts", "x.md", "overlay prompt");
    write(builtIn, "skills/demo", "SKILL.md", "built-in skill");
    write(overlay, "skills/demo", "SKILL.md", "overlay skill");
    expect(loadPromptTemplate("prompts/x.md")).toBe("overlay prompt");
    expect(loadSkillRaw("demo")).toBe("overlay skill");
  });

  it("applies disables and merges agent context by filename", () => {
    write(builtIn, "agent-context", "rules.md", "built-in rules");
    write(overlay, "agent-context", "rules.md", "overlay rules");
    write(overlay, "agent-context", "extra.md", "extra");
    configureWorkflowAssets({ builtInRoot: builtIn, overlayRoot: overlay, disabled: { agentContext: ["extra.md"] } });
    expect(loadAgentContext()).toBe("overlay rules");
  });
});

/**
 * Workflow YAML is no longer read (#435 Phase 3): workflows are TypeScript
 * compiled into Last Light. An overlay file left in `workflows/` would
 * otherwise be ignored silently, so the boot (`validateAssets`) refuses it,
 * naming the file and where overlay workflows are headed.
 */
describe("workflow YAML in an overlay fails the boot", () => {
  let builtIn: string;
  let overlay: string;

  beforeEach(() => {
    builtIn = tmp();
    overlay = tmp();
    configureWorkflowAssets({ builtInRoot: builtIn, overlayRoot: overlay });
  });

  afterEach(() => {
    configureWorkflowAssets();
    clearWorkflowCache();
  });

  it("refuses an overlay workflows/foo.yaml, naming the file, the TypeScript replacement and its docs", () => {
    write(overlay, "workflows", "foo.yaml", wf("foo"));
    let message = "";
    try {
      validateAssets();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(join(overlay, "workflows", "foo.yaml"));
    expect(message).toContain("workflow YAML is no longer read");
    expect(message).toContain("workflows/<name>.ts");
    expect(message).toContain("lastlight fork <workflow>");
    expect(message).toContain(OVERLAY_WORKFLOWS_DOCS);
  });

  it("refuses an unparseable file the same way (it is still workflow YAML)", () => {
    write(overlay, "workflows", "broken.yml", "name: [unclosed\n");
    expect(() => getCrons()).toThrow(/broken\.yml: workflow YAML is no longer read/);
  });

  it("keeps the crons/ pointer for a `kind: cron` file left in workflows/", () => {
    write(overlay, "workflows", "nightly.yaml", `kind: cron\nname: nightly\nschedule: "0 1 * * *"\nworkflow: repo-health\n`);
    expect(() => validateAssets()).toThrow(/crons no longer live in workflows\/ — move it to .*crons\/nightly\.yaml/);
  });

  it("leaves the overlay's prompts and scripts under workflows/ alone", () => {
    write(overlay, "workflows/prompts", "x.md", "overlay prompt");
    write(overlay, "workflows/scripts", "gate.sh", "true\n");
    expect(() => validateAssets()).not.toThrow();
    expect(loadPromptTemplate("prompts/x.md")).toBe("overlay prompt");
  });

  it("skips a built-in layer's workflow YAML silently", () => {
    write(builtIn, "workflows", "old.yaml", wf("old"));
    expect(() => validateAssets()).not.toThrow();
  });

  it("silently skips a repo .lastlight/workflows/*.yaml, as it always has", () => {
    const repo = tmp();
    write(repo, "workflows", "build.yaml", wf("build"));
    write(repo, "workflows/prompts", "x.md", "repo prompt");
    const resolver = createAssetResolver([...getAssetLayers(), makeLayer("repo", repo)], getDisabledAssets(), {
      agentContextAdditiveOnly: true,
    });
    expect(resolver.loadPromptTemplate("prompts/x.md")).toBe("repo prompt");
    expect(() => validateAssets()).not.toThrow();
  });
});
