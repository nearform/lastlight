import { afterEach, describe, it, expect } from "vitest";
import { installProviderOverrides, resetProviderRegistry } from "#src/config/provider-registry.js";
import {
  ALLOW_ALL_SENTINEL,
  defaultAllowlist,
  dockerSandboxAllowlist,
  GITHUB_HOSTS,
  PACKAGE_REGISTRY_HOSTS,
  operatorAllowHosts,
  parseOperatorAllowHosts,
  providerHosts,
  resetOperatorAllowHosts,
  setOperatorAllowHosts,
} from "#src/sandbox/egress-allowlist.js";
import { renderCorefileStrict, renderNginxStrictConf } from "#src/sandbox/egress-firewall-config.js";
import { egressPolicyFor } from "#src/engine/executors/orchestrator.js";

/**
 * `sandbox.egress.allowHosts` (operator-added egress hosts). One seam —
 * `defaultAllowlist()` — feeds gondolin/smol/none (via `egressPolicyFor`),
 * kubernetes, and docker's generated nginx + coredns configs, so each consumer
 * is checked here (kubernetes in `k8s/kubernetes-sandbox.test.ts`).
 */

afterEach(() => {
  resetOperatorAllowHosts();
  resetProviderRegistry();
});

describe("parseOperatorAllowHosts", () => {
  it("treats an absent key as no extra hosts", () => {
    expect(parseOperatorAllowHosts(undefined)).toEqual([]);
    expect(parseOperatorAllowHosts(null)).toEqual([]);
    expect(parseOperatorAllowHosts([])).toEqual([]);
  });

  it("normalises entries: lowercase, leading dot dropped, de-duplicated, config order kept", () => {
    expect(
      parseOperatorAllowHosts([
        "npm.internal.example.com",
        ".Artifacts.Example.com",
        "  mirror.example.org ",
        "artifacts.example.com",
      ]),
    ).toEqual(["npm.internal.example.com", "artifacts.example.com", "mirror.example.org"]);
  });

  it("accepts hyphens inside labels and digit-led labels", () => {
    expect(parseOperatorAllowHosts(["my-mirror.example-corp.com", "1password.example.com"])).toEqual([
      "my-mirror.example-corp.com",
      "1password.example.com",
    ]);
  });

  it("rejects a value that is not a list", () => {
    expect(() => parseOperatorAllowHosts("npm.example.com")).toThrow(/^Invalid config: sandbox\.egress\.allowHosts/);
    expect(() => parseOperatorAllowHosts({ a: 1 })).toThrow(/^Invalid config: sandbox\.egress\.allowHosts/);
  });

  const rejected: [string, unknown][] = [
    ["a non-string entry", 42],
    ["a null entry", null],
    ["an empty entry", ""],
    ["a whitespace entry", "   "],
    ["the allow-all sentinel", ALLOW_ALL_SENTINEL],
    ["a wildcard pattern", "*.example.com"],
    ["an IPv4 literal", "8.8.8.8"],
    ["a private IPv4 literal", "10.0.0.5"],
    ["the cloud-metadata IP", "169.254.169.254"],
    ["an IPv6 literal", "2001:4860:4860::8888"],
    ["a bracketed IPv6 literal", "[fd00::1]"],
    ["localhost", "localhost"],
    ["a .localhost name", "app.localhost"],
    ["the GCP metadata name", "metadata.google.internal"],
    ["a single-label name", "artifactory"],
    ["a URL", "https://npm.example.com"],
    ["a host with a port", "npm.example.com:8443"],
    ["a host with a path", "npm.example.com/registry"],
    ["an empty label", "a..example.com"],
    ["a label starting with a hyphen", "-bad.example.com"],
    ["a label ending with a hyphen", "bad-.example.com"],
    ["a label over 63 characters", `${"a".repeat(64)}.example.com`],
  ];
  for (const [label, entry] of rejected) {
    it(`rejects ${label}, naming the entry's index`, () => {
      expect(() => parseOperatorAllowHosts(["ok.example.com", entry])).toThrow(
        /^Invalid config: sandbox\.egress\.allowHosts\[1\]/,
      );
    });
  }

  it("names the offending value in the error", () => {
    expect(() => parseOperatorAllowHosts(["169.254.169.254"])).toThrow(/169\.254\.169\.254/);
  });
});

describe("defaultAllowlist with operator hosts", () => {
  it("appends operator hosts after github → providers → registries", () => {
    setOperatorAllowHosts(["npm.internal.example.com", "artifacts.example.com"]);
    expect([...defaultAllowlist()]).toEqual([
      ...GITHUB_HOSTS,
      ...providerHosts(),
      ...PACKAGE_REGISTRY_HOSTS,
      "npm.internal.example.com",
      "artifacts.example.com",
    ]);
  });

  it("de-duplicates an operator host that repeats a built-in, keeping the built-in position", () => {
    setOperatorAllowHosts(["github.com", "npm.internal.example.com"]);
    const list = [...defaultAllowlist()];
    expect(list.filter((h) => h === "github.com")).toHaveLength(1);
    expect(list.indexOf("github.com")).toBe(GITHUB_HOSTS.indexOf("github.com"));
    expect(list.at(-1)).toBe("npm.internal.example.com");
  });

  it("is empty again after reset", () => {
    setOperatorAllowHosts(["npm.internal.example.com"]);
    resetOperatorAllowHosts();
    expect(operatorAllowHosts()).toEqual([]);
    expect(defaultAllowlist()).not.toContain("npm.internal.example.com");
  });
});

describe("docker backend keeps operator hosts", () => {
  it("dockerSandboxAllowlist keeps every operator host with a sandboxGateway provider configured", () => {
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    setOperatorAllowHosts(["npm.internal.example.com"]);
    const list = dockerSandboxAllowlist();
    expect(list).not.toContain("gw.example");
    expect(list).toContain("npm.internal.example.com");
  });

  it("never strips an operator host even when it is also a gateway-only provider host", () => {
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    setOperatorAllowHosts(["gw.example"]);
    expect(dockerSandboxAllowlist()).toContain("gw.example");
  });

  it("the generated strict nginx and coredns configs contain the operator hosts", () => {
    setOperatorAllowHosts(["npm.internal.example.com"]);
    expect(renderNginxStrictConf()).toContain(".npm.internal.example.com");
    expect(renderCorefileStrict()).toContain("npm\\.internal\\.example\\.com");
  });
});

describe("egressPolicyFor (gondolin / smol / none)", () => {
  it("a restricted phase's hosts include the operator hosts", () => {
    setOperatorAllowHosts(["npm.internal.example.com"]);
    const policy = egressPolicyFor({} as Parameters<typeof egressPolicyFor>[0]);
    expect(policy.unrestricted).toBe(false);
    expect(policy.hosts).toContain("npm.internal.example.com");
  });
});
