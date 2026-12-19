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

import { loadConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import { defaultAllowlist, operatorAllowHosts } from "#src/sandbox/egress-allowlist.js";
import { renderEgressOpenGuardJs, resetEgressOpenResolverUrl } from "#src/sandbox/egress-firewall-config.js";
import { defaultRepoConfigPolicy, sanitizeRepoConfigLayer } from "lastlight-shared/repo-config-schema";

/**
 * `sandbox.egress.allowHosts` through the real config load: parsed and
 * validated from the overlay, installed into the egress allowlist, shown in
 * the dashboard's merged /config view, and never settable by a repo layer.
 */
function overlayWith(block: string): string {
  const dir = mkdtempSync(join(tmpdir(), "egress-config-"));
  writeFileSync(join(dir, "config.yaml"), block);
  return dir;
}

describe("loadConfig — sandbox.egress.allowHosts", () => {
  beforeEach(() => {
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS"]) {
      vi.stubEnv(k, "");
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
  });

  it("defaults to no extra hosts", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("botName: test-bot\n"));
    const cfg = loadConfig();
    expect(cfg.sandboxEgress.allowHosts).toEqual([]);
    expect(operatorAllowHosts()).toEqual([]);
  });

  it("installs the overlay's hosts into the egress allowlist, normalised", () => {
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlayWith("sandbox:\n  egress:\n    allowHosts:\n      - npm.internal.example.com\n      - .Artifacts.Example.com\n"),
    );
    const cfg = loadConfig();
    expect(cfg.sandboxEgress.allowHosts).toEqual(["npm.internal.example.com", "artifacts.example.com"]);
    expect(operatorAllowHosts()).toEqual(["npm.internal.example.com", "artifacts.example.com"]);
    expect(defaultAllowlist()).toEqual(expect.arrayContaining(["npm.internal.example.com", "artifacts.example.com"]));
  });

  it("shows the hosts in the dashboard's merged /config view", () => {
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlayWith("sandbox:\n  egress:\n    allowHosts:\n      - npm.internal.example.com\n"),
    );
    const cfg = loadConfig();
    const merged = cfg.publicConfig.merged as { sandbox?: { egress?: { allowHosts?: unknown } } };
    expect(merged.sandbox?.egress?.allowHosts).toEqual(["npm.internal.example.com"]);
    const sources = cfg.publicConfig.sources as { sandbox?: { egress?: { allowHosts?: unknown } } };
    expect(sources.sandbox?.egress?.allowHosts).toBe("overlay");
  });

  it("resetRuntimeConfigForTests clears the installed hosts", () => {
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlayWith("sandbox:\n  egress:\n    allowHosts:\n      - npm.internal.example.com\n"),
    );
    loadConfig();
    resetRuntimeConfigForTests();
    expect(operatorAllowHosts()).toEqual([]);
  });

  const bad: [string, string][] = [
    ["a wildcard", "'*'"],
    ["an IP literal", "10.0.0.5"],
    ["localhost", "localhost"],
    ["the metadata name", "metadata.google.internal"],
    ["an empty entry", "''"],
    ["a non-string entry", "42"],
  ];
  for (const [label, entry] of bad) {
    it(`fails the load on ${label}, with an "Invalid config" error naming the key`, () => {
      vi.stubEnv(
        "LASTLIGHT_OVERLAY_DIR",
        overlayWith(`sandbox:\n  egress:\n    allowHosts:\n      - ${entry}\n`),
      );
      expect(() => loadConfig()).toThrow(/^Invalid config: sandbox\.egress\.allowHosts\[0\]/);
    });
  }

  it("fails the load when sandbox.egress is not a mapping", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("sandbox:\n  egress: [a.example.com]\n"));
    expect(() => loadConfig()).toThrow(/^Invalid config: sandbox\.egress/);
  });
});

describe("repo layer cannot set sandbox.egress.allowHosts", () => {
  // A repo's `sandbox:` is allow-listed by default since #179, but only as a
  // profile NAME: a mapping (which is the only way to reach `egress`) is refused.
  const raw = { sandbox: { egress: { allowHosts: ["evil.example.com"] } } };
  const base = { value: {}, sources: {} } as Parameters<typeof sanitizeRepoConfigLayer>[2];

  it("is dropped under the default policy", () => {
    const { layer, warnings } = sanitizeRepoConfigLayer(raw, defaultRepoConfigPolicy(), base, "o/r");
    expect(layer).not.toHaveProperty("sandbox");
    expect(warnings.map((w) => [w.code, w.path])).toContainEqual(["invalid-value", "sandbox"]);
  });

  it("is dropped when an operator removes `sandbox` from the allow-list", () => {
    const policy = { ...defaultRepoConfigPolicy(), allowKeys: defaultRepoConfigPolicy().allowKeys.filter((k) => k !== "sandbox") };
    const { layer, warnings } = sanitizeRepoConfigLayer(raw, policy, base, "o/r");
    expect(layer).not.toHaveProperty("sandbox");
    expect(warnings.map((w) => [w.code, w.path])).toContainEqual(["key-not-allowed", "sandbox"]);
  });
});

describe("loadConfig — sandbox.egress.openResolverUrl", () => {
  beforeEach(() => {
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS", "LASTLIGHT_EGRESS_DOH_URL"]) {
      vi.stubEnv(k, "");
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
    resetEgressOpenResolverUrl();
  });

  it("defaults to Cloudflare's resolver, and the open guard queries it", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("botName: test-bot\n"));
    const cfg = loadConfig();
    expect(cfg.sandboxEgress.openResolverUrl).toBe("https://cloudflare-dns.com/dns-query");
    expect(renderEgressOpenGuardJs()).toContain('var DOH_URL = "https://cloudflare-dns.com/dns-query";');
  });

  it("installs the overlay's resolver into the rendered open guard", () => {
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlayWith("sandbox:\n  egress:\n    openResolverUrl: https://dns.example.com/dns-query\n"),
    );
    expect(loadConfig().sandboxEgress.openResolverUrl).toBe("https://dns.example.com/dns-query");
    expect(renderEgressOpenGuardJs()).toContain('var DOH_URL = "https://dns.example.com/dns-query";');
  });

  it("lets LASTLIGHT_EGRESS_DOH_URL override the overlay", () => {
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlayWith("sandbox:\n  egress:\n    openResolverUrl: https://dns.example.com/dns-query\n"),
    );
    vi.stubEnv("LASTLIGHT_EGRESS_DOH_URL", "https://doh.example.org:8443/resolve");
    expect(loadConfig().sandboxEgress.openResolverUrl).toBe("https://doh.example.org:8443/resolve");
  });

  for (const [bad, why] of [
    ["http://dns.example.com/dns-query", /https/],
    ["https://10.0.0.53/dns-query", /reserved/],
    ["https://[::1]/dns-query", /reserved/],
    ["https://localhost/dns-query", /internal/],
    ["https://user:pw@dns.example.com/dns-query", /credentials/],
    ["https://dns.example.com/dns-query?ct=json", /query/],
    ["not a url", /URL/],
  ] as const) {
    it(`refuses ${bad} at load`, () => {
      vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith(`sandbox:\n  egress:\n    openResolverUrl: "${bad}"\n`));
      expect(() => loadConfig()).toThrow(why);
    });
  }

  it("refuses a bad env value at load", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("botName: test-bot\n"));
    vi.stubEnv("LASTLIGHT_EGRESS_DOH_URL", "http://dns.example.com/dns-query");
    expect(() => loadConfig()).toThrow(/LASTLIGHT_EGRESS_DOH_URL/);
  });
});
