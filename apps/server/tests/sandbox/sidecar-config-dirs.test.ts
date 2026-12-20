/**
 * Each sandbox-facing sidecar reads its generated config from its own
 * directory under `$STATE_DIR/proxy/`, and compose mounts only that directory
 * into it: the DNS and SNI firewalls never see the model gateway's provider
 * keys or the collector's backend auth headers, and the gateway and the
 * collector never see each other's.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { installProviderOverrides, resetProviderRegistry } from "#src/config/provider-registry.js";
import { writeEgressFirewallConfigs, writeOtelCollectorConfig } from "#src/sandbox/egress-firewall-config.js";
import { grantGatewayAccess, writeModelGatewayConfig } from "#src/sandbox/model-gateway.js";
import { SIDECAR_CONFIG_MOUNT, SIDECAR_CONFIG_SUBPATHS } from "#src/sandbox/sandbox-networks.js";

const KEY = "sk-test-sidecar-key";
const OTLP_SECRET = "otlp-header-secret";

/** Every file under `dir`, as contents joined, so a test can look for a secret anywhere in it. */
function allText(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else out.push(readFileSync(join(d, e.name), "utf8"));
    }
  };
  walk(dir);
  return out.join("\n");
}

describe("sidecar config directories", () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ll-sidecar-cfg-"));
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
  });
  afterEach(() => {
    resetProviderRegistry();
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function writeAll(): Promise<void> {
    writeEgressFirewallConfigs(stateDir);
    writeOtelCollectorConfig(stateDir, {
      active: true,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example", OTEL_EXPORTER_OTLP_HEADERS: `authorization=${OTLP_SECRET}` },
    });
    await writeModelGatewayConfig(stateDir, { ACME_API_KEY: KEY }, "docker");
    grantGatewayAccess(stateDir).allow("acme");
  }

  it("gives each sidecar its own directory, holding only its own secret", async () => {
    await writeAll();
    const dir = (k: keyof typeof SIDECAR_CONFIG_SUBPATHS) => join(stateDir, SIDECAR_CONFIG_SUBPATHS[k]);

    expect(readdirSync(dir("firewall")).sort()).toEqual(
      expect.arrayContaining(["Corefile.open", "Corefile.strict", "nginx-open.conf", "nginx-strict.conf"]),
    );
    expect(allText(dir("firewall"))).not.toContain(KEY);
    expect(allText(dir("firewall"))).not.toContain(OTLP_SECRET);

    expect(readdirSync(dir("otel"))).toEqual(["otel-collector.yaml"]);
    expect(allText(dir("otel"))).toContain(OTLP_SECRET);
    expect(allText(dir("otel"))).not.toContain(KEY);

    expect(readdirSync(dir("gateway")).sort()).toEqual(["gateway-tokens", "model-gateway.conf", "model-gateway.js"]);
    expect(allText(dir("gateway"))).toContain(KEY);
    expect(allText(dir("gateway"))).not.toContain(OTLP_SECRET);
  });

  it("removes the secret-bearing files an earlier version left in the shared proxy directory", async () => {
    const legacy = join(stateDir, "proxy");
    mkdirSync(join(legacy, "gateway-tokens"), { recursive: true });
    for (const f of ["model-gateway.conf", "model-gateway.js", "otel-collector.yaml", "gateway-tokens/abc"]) {
      writeFileSync(join(legacy, f), "old secret\n");
    }
    await writeAll();
    for (const f of ["model-gateway.conf", "model-gateway.js", "otel-collector.yaml", "gateway-tokens"]) {
      expect(existsSync(join(legacy, f)), f).toBe(false);
    }
  });

  it("uses a distinct subpath per sidecar, none of them the shared proxy directory itself", () => {
    const paths = Object.values(SIDECAR_CONFIG_SUBPATHS);
    expect(new Set(paths).size).toBe(paths.length);
    for (const p of paths) {
      expect(p).not.toBe("proxy");
      expect(p.startsWith("proxy/")).toBe(true);
    }
  });
});

describe("compose mounts each sidecar's own config directory only", () => {
  const compose = parse(readFileSync(resolve(__dirname, "../../docker-compose.yml"), "utf8")) as {
    services: Record<string, { volumes?: unknown[] }>;
  };
  const expected: Record<string, string> = {
    "coredns-strict": SIDECAR_CONFIG_SUBPATHS.firewall,
    "coredns-open": SIDECAR_CONFIG_SUBPATHS.firewall,
    "nginx-egress-strict": SIDECAR_CONFIG_SUBPATHS.firewall,
    "nginx-egress-open": SIDECAR_CONFIG_SUBPATHS.firewall,
    "model-gateway": SIDECAR_CONFIG_SUBPATHS.gateway,
    "otel-collector": SIDECAR_CONFIG_SUBPATHS.otel,
  };
  it.each(Object.entries(expected))("%s mounts %s read-only and nothing else", (svc, subpath) => {
    expect(compose.services[svc]?.volumes).toEqual([
      { type: "volume", source: "agent-data", target: SIDECAR_CONFIG_MOUNT, read_only: true, volume: { subpath } },
    ]);
  });
});
