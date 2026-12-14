import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const ROOT = join(import.meta.dirname, "..", "..");

describe.each(["sandbox.Dockerfile", "sandbox-qa.Dockerfile"])("%s — Claude Code CLI", (file) => {
  const text = readFileSync(join(ROOT, file), "utf8");

  it("does not install it unless the build opts in", () => {
    expect(text).toMatch(/^ARG INSTALL_CLAUDE_CODE=false$/m);
    // The only install is inside the opt-in branch.
    const install = text.indexOf("npm i -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}");
    const guard = text.indexOf('if [ "$INSTALL_CLAUDE_CODE" = "true" ]; then');
    expect(guard).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(guard);
    // ...and it is the only mention of the package at all.
    expect(text.split("@anthropic-ai/claude-code").length - 1).toBe(1);
  });

  it("pins an exact Claude Code version for an opted-in build", () => {
    expect(text).toMatch(/^ARG CLAUDE_CODE_VERSION=\d+\.\d+\.\d+$/m);
  });
});

describe("the published images never opt in", () => {
  const bake = readFileSync(join(ROOT, "docker-bake.hcl"), "utf8");
  const publish = readFileSync(join(ROOT, "..", "..", ".github", "workflows", "publish.yml"), "utf8");

  it("neither the bake file nor the publish workflow sets INSTALL_CLAUDE_CODE", () => {
    expect(bake).not.toContain("INSTALL_CLAUDE_CODE");
    expect(publish).not.toContain("INSTALL_CLAUDE_CODE");
  });

  it("compose defaults it to false", () => {
    const compose = readFileSync(join(ROOT, "docker-compose.yml"), "utf8");
    expect(compose.match(/INSTALL_CLAUDE_CODE: \$\{LASTLIGHT_INSTALL_CLAUDE_CODE:-false\}/g)).toHaveLength(2);
  });
});
