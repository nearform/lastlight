/**
 * `lastlight fork sandbox <name>` (issue #179): scaffolds a bring-your-own
 * sandbox profile image into the overlay.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forkSandbox, sandboxForkPaths } from "../src/fork-cli.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function overlay(config?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ll-fork-sandbox-"));
  dirs.push(dir);
  if (config) fs.writeFileSync(path.join(dir, "config.yaml"), config);
  return dir;
}

describe("forkSandbox", () => {
  it("writes a Dockerfile FROM the published sandbox at the overlay's pinned version, and its CI build", () => {
    const dir = overlay("deploy:\n  version: v0.53.0\n");
    const results = forkSandbox(dir, "jvm", false);
    const files = sandboxForkPaths("jvm");
    expect(results).toEqual([
      { rel: files.dockerfile, action: "copied" },
      { rel: files.workflow, action: "copied" },
    ]);
    const dockerfile = fs.readFileSync(path.join(dir, files.dockerfile), "utf8");
    expect(dockerfile).toContain("ARG LASTLIGHT_VERSION=v0.53.0");
    expect(dockerfile).toContain("FROM ghcr.io/nearform/lastlight-sandbox:${LASTLIGHT_VERSION}");
    const workflow = fs.readFileSync(path.join(dir, files.workflow), "utf8");
    expect(workflow).toContain("context: sandbox/jvm");
    expect(workflow).toContain("lastlight-sandbox-jvm:latest");
    expect(workflow).toContain("ghcr.io/${{ steps.core.outputs.owner }}/lastlight-sandbox-jvm:latest");
    expect(workflow).toContain("${GITHUB_REPOSITORY_OWNER,,}");
  });

  it("uses latest without a pin, and never overwrites without --force", () => {
    const dir = overlay();
    forkSandbox(dir, "py", false);
    const file = path.join(dir, sandboxForkPaths("py").dockerfile);
    expect(fs.readFileSync(file, "utf8")).toContain("ARG LASTLIGHT_VERSION=latest");
    fs.writeFileSync(file, "mine");
    expect(forkSandbox(dir, "py", false)[0]!.action).toBe("skipped");
    expect(fs.readFileSync(file, "utf8")).toBe("mine");
    expect(forkSandbox(dir, "py", true)[0]!.action).toBe("overwritten");
  });

  it("refuses an invalid or reserved name", () => {
    expect(() => forkSandbox(overlay(), "Stock", false)).toThrow("not a valid sandbox profile name");
    expect(() => forkSandbox(overlay(), "stock", false)).toThrow("not a valid sandbox profile name");
    expect(() => forkSandbox(overlay(), "../x", false)).toThrow("not a valid sandbox profile name");
  });
});
