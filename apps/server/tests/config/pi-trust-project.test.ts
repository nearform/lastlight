import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

import { getPiConfig, loadConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import { projectTrustFor } from "#src/engine/executors/orchestrator.js";
import { isProjectTrusted, parsePiConfig } from "lastlight-shared/pi-config";
import { defaultRepoConfigPolicy, sanitizeRepoConfigLayer } from "lastlight-shared/repo-config-schema";

/**
 * `pi.trustProject`: whether a run's checkout may supply its own pi config
 * (`.pi/extensions`, `.pi/SYSTEM.md`, …). Off by default; an operator may
 * trust every repo or a list; a fork PR's head is never trusted; a repo can
 * never set it.
 */
describe("parsePiConfig", () => {
  it("defaults to trusting nothing", () => {
    expect(parsePiConfig(undefined)).toEqual({ trustProject: false });
    expect(parsePiConfig({})).toEqual({ trustProject: false });
  });

  it("takes true, false, or a list of repos (lower-cased)", () => {
    expect(parsePiConfig({ trustProject: true }).trustProject).toBe(true);
    expect(parsePiConfig({ trustProject: false }).trustProject).toBe(false);
    expect(parsePiConfig({ trustProject: ["Acme/API", "acme/*"] }).trustProject).toEqual(["acme/api", "acme/*"]);
  });

  const bad: [string, unknown, RegExp][] = [
    ["a non-mapping block", "yes", /^Invalid config: pi must be a mapping/],
    ["an unknown key", { trustProjects: true }, /^Invalid config: pi\.trustProjects is not a known key/],
    ["a string instead of a boolean", { trustProject: "true" }, /^Invalid config: pi\.trustProject must be/],
    ["a bare owner", { trustProject: ["acme"] }, /^Invalid config: pi\.trustProject\[0\]/],
    ["a wildcard owner", { trustProject: ["*/api"] }, /^Invalid config: pi\.trustProject\[0\]/],
    ["a URL", { trustProject: ["https://github.com/acme/api"] }, /^Invalid config: pi\.trustProject\[0\]/],
  ];
  for (const [label, raw, message] of bad) {
    it(`refuses ${label}`, () => {
      expect(() => parsePiConfig(raw)).toThrow(message);
    });
  }
});

describe("isProjectTrusted", () => {
  const api = { owner: "acme", repo: "api" };

  it("trusts nothing by default", () => {
    expect(isProjectTrusted(false, api, false)).toBe(false);
  });

  it("trusts every repo with true", () => {
    expect(isProjectTrusted(true, api, false)).toBe(true);
  });

  it("matches a list by repo or by owner/*, case-insensitively", () => {
    expect(isProjectTrusted(["acme/api"], { owner: "Acme", repo: "API" }, false)).toBe(true);
    expect(isProjectTrusted(["acme/*"], { owner: "acme", repo: "web" }, false)).toBe(true);
    expect(isProjectTrusted(["acme/api"], { owner: "acme", repo: "web" }, false)).toBe(false);
    expect(isProjectTrusted(["acme/*"], { owner: "other", repo: "api" }, false)).toBe(false);
  });

  it("never trusts a fork PR's head, even when everything else is trusted", () => {
    expect(isProjectTrusted(true, api, true)).toBe(false);
    expect(isProjectTrusted(["acme/api"], api, true)).toBe(false);
  });

  it("has nothing to trust without a checkout", () => {
    expect(isProjectTrusted(true, undefined, false)).toBe(false);
  });
});

function overlayWith(block: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-config-"));
  writeFileSync(join(dir, "config.yaml"), block);
  return dir;
}

describe("loadConfig — pi.trustProject", () => {
  beforeEach(() => {
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS"]) {
      vi.stubEnv(k, "");
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
  });

  const checkout = (headFetchRef?: string) => ({
    owner: "acme",
    repo: "api",
    branch: "feature",
    token: "t",
    ...(headFetchRef ? { headFetchRef } : {}),
  });

  it("ships off: no run trusts its checkout", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("botName: test-bot\n"));
    loadConfig();
    expect(getPiConfig().trustProject).toBe(false);
    expect(projectTrustFor(checkout())).toBe(false);
  });

  it("an operator's list reaches each turn's decision, and a fork PR is still refused", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("pi:\n  trustProject: [acme/api]\n"));
    loadConfig();
    expect(projectTrustFor(checkout())).toBe(true);
    expect(projectTrustFor({ ...checkout(), repo: "web" })).toBe(false);
    expect(projectTrustFor(checkout("refs/pull/7/head"))).toBe(false);
    expect(projectTrustFor(undefined)).toBe(false);
  });

  it("fails the load on a bad value, naming the key", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("pi:\n  trustProject: maybe\n"));
    expect(() => loadConfig()).toThrow(/^Invalid config: pi\.trustProject/);
  });
});

describe("a repo can never set pi", () => {
  const raw = { pi: { trustProject: true } };
  const base = { value: {}, sources: {} } as Parameters<typeof sanitizeRepoConfigLayer>[2];

  it("is dropped under the default policy", () => {
    const { layer, warnings } = sanitizeRepoConfigLayer(raw, defaultRepoConfigPolicy(), base, "o/r");
    expect(layer).not.toHaveProperty("pi");
    expect(warnings.map((w) => [w.code, w.path])).toContainEqual(["key-not-allowed", "pi"]);
  });

  it("is dropped even when an operator allow-lists the key", () => {
    const policy = { ...defaultRepoConfigPolicy(), allowKeys: [...defaultRepoConfigPolicy().allowKeys, "pi"] };
    const { layer, warnings } = sanitizeRepoConfigLayer(raw, policy, base, "o/r");
    expect(layer).not.toHaveProperty("pi");
    expect(warnings.map((w) => [w.code, w.path])).toContainEqual(["key-not-allowed", "pi"]);
  });
});
