import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { parse } from "yaml";
import {
  COREDNS_OPEN_IP,
  COREDNS_STRICT_IP,
  NGINX_OPEN_IP,
  NGINX_STRICT_IP,
  OTEL_COLLECTOR_UID,
  otelCollectorIp,
  renderOtelCollectorConfig,
} from "#src/sandbox/egress-firewall-config.js";
import { modelGatewayIp } from "#src/sandbox/model-gateway.js";
import { SANDBOX_NETWORKS, type SandboxEgressMode } from "#src/sandbox/sandbox-networks.js";

/**
 * Regression test for the sandbox egress network topology.
 *
 * Two contracts pinned here:
 *
 * 1. **Static IPs match the constants the harness bakes into generated
 *    configs.** If compose and `egress-firewall-config.ts` drift on
 *    which IP belongs to which service, sandboxes will dial nowhere.
 *
 * 2. **The egress firewalls don't bridge into the harness's `internal`
 *    network.** If they did, docker DNS would resolve compose service
 *    names (`agent`, `caddy`) from the firewall's perspective, and an
 *    unrestricted sandbox could ride the firewall into harness services.
 *    The firewalls live on a sandbox network (ingress from sandboxes) and
 *    `proxy-egress` (outbound to internet) — never `internal`.
 *
 * 3. **Strict and open sandboxes share no firewall.** The open pair sits on
 *    `sandbox-open` only, so a strict sandbox cannot dial the open firewall by
 *    IP. Only the collector and the gateway are on both networks.
 */

interface ComposeService {
  // Networks can be a short array (`[a, b]`) or a long-form object with
  // per-network config (`{a: {ipv4_address: ...}, b: {}}`).
  networks?: string[] | Record<string, unknown>;
  user?: string;
  command?: string[] | string;
  volumes?: unknown[];
  mem_limit?: string;
}
interface ComposeFile {
  services: Record<string, ComposeService>;
  networks: Record<string, unknown>;
}

const compose: ComposeFile = parse(
  readFileSync(resolve("docker-compose.yml"), "utf-8"),
);

const FIREWALL_SERVICES = [
  "nginx-egress-strict",
  "nginx-egress-open",
  "coredns-strict",
  "coredns-open",
] as const;
const HARNESS_SERVICES = ["agent", "caddy"] as const;

function networkNamesOf(service: string): string[] {
  const nets = compose.services[service]?.networks;
  if (!nets) return [];
  if (Array.isArray(nets)) return nets;
  return Object.keys(nets);
}

function ipv4OnNetwork(service: string, net: string): string | undefined {
  const nets = compose.services[service]?.networks;
  if (!nets || Array.isArray(nets)) return undefined;
  const cfg = nets[net];
  if (cfg && typeof cfg === "object" && "ipv4_address" in cfg) {
    return String((cfg as { ipv4_address: unknown }).ipv4_address);
  }
  return undefined;
}

const MODES: SandboxEgressMode[] = ["strict", "open"];
type Ipam = { internal?: boolean; ipam?: { config?: Array<{ subnet?: string; ip_range?: string }> } };

describe("docker-compose egress topology", () => {
  it("declares the internal network, proxy-egress and the two sandbox networks", () => {
    expect(Object.keys(compose.networks).sort()).toEqual(
      ["internal", "proxy-egress", "sandbox-open", "sandbox-strict"].sort(),
    );
  });

  for (const mode of MODES) {
    const plan = SANDBOX_NETWORKS[mode];
    describe(plan.composeKey, () => {
      const net = compose.networks[plan.composeKey] as Ipam;

      it("is internal: true with the subnet and ip_range the harness constants assume", () => {
        expect(net?.internal).toBe(true);
        expect(net?.ipam?.config?.[0]?.subnet).toBe(plan.subnet);
        expect(net?.ipam?.config?.[0]?.ip_range).toBe(plan.ipRange);
      });

      it("hands dynamic sandboxes addresses only from an ip_range that no static sidecar IP is in", () => {
        const [base, bits] = plan.ipRange.split("/");
        const first = Number(base.split(".")[3]);
        const prefix = plan.subnet.split(".").slice(0, 3).join(".") + ".";
        expect(Number(bits)).toBe(25);
        for (const ip of [plan.corednsIp, plan.nginxIp, plan.otelCollectorIp, plan.modelGatewayIp]) {
          expect(ip.startsWith(prefix)).toBe(true);
          expect(Number(ip.split(".")[3])).toBeLessThan(first);
        }
        for (const [name, svc] of Object.entries(compose.services)) {
          const addr = (svc as { networks?: Record<string, { ipv4_address?: string } | null> }).networks?.[
            plan.composeKey
          ]?.ipv4_address;
          if (!addr) continue;
          expect(addr.startsWith(prefix), name).toBe(true);
          expect(Number(addr.split(".")[3]), name).toBeLessThan(first);
        }
      });
    });
  }

  it("the two sandbox subnets do not overlap each other or the pre-split 172.30.0.0/24", () => {
    const subnets = MODES.map((m) => SANDBOX_NETWORKS[m].subnet);
    expect(new Set([...subnets, "172.30.0.0/24"]).size).toBe(3);
  });

  it("puts each firewall pair on its own network only", () => {
    expect(networkNamesOf("coredns-strict").filter((n) => n.startsWith("sandbox-"))).toEqual(["sandbox-strict"]);
    expect(networkNamesOf("nginx-egress-strict").filter((n) => n.startsWith("sandbox-"))).toEqual(["sandbox-strict"]);
    expect(networkNamesOf("coredns-open").filter((n) => n.startsWith("sandbox-"))).toEqual(["sandbox-open"]);
    expect(networkNamesOf("nginx-egress-open").filter((n) => n.startsWith("sandbox-"))).toEqual(["sandbox-open"]);
  });

  it("puts only the collector and the gateway on both sandbox networks", () => {
    const onBoth = Object.keys(compose.services)
      .filter((name) => {
        const nets = networkNamesOf(name);
        return nets.includes("sandbox-strict") && nets.includes("sandbox-open");
      })
      .sort();
    expect(onBoth).toEqual(["model-gateway", "otel-collector"]);
    for (const mode of MODES) {
      const key = SANDBOX_NETWORKS[mode].composeKey;
      expect(ipv4OnNetwork("otel-collector", key)).toBe(otelCollectorIp(mode));
      expect(ipv4OnNetwork("model-gateway", key)).toBe(modelGatewayIp(mode));
    }
  });

  it("no service is still on the pre-split sandbox-egress network", () => {
    for (const name of Object.keys(compose.services)) {
      expect(networkNamesOf(name), name).not.toContain("sandbox-egress");
    }
  });

  it("proxy-egress is a regular bridge (no internal: true) so firewalls can reach the internet", () => {
    const net = compose.networks["proxy-egress"] as
      | { internal?: boolean }
      | null
      | undefined;
    // YAML `proxy-egress:` parses to null when no fields are set.
    expect(net == null || net.internal !== true).toBe(true);
  });

  for (const svc of FIREWALL_SERVICES) {
    describe(svc, () => {
      const nets = networkNamesOf(svc);

      it("does NOT attach to the harness `internal` network", () => {
        // Security-critical: if regressed, an unrestricted sandbox can
        // bridge into compose-internal services via the firewall.
        expect(nets).not.toContain("internal");
      });

      it("attaches to a sandbox network (so sandboxes can reach it)", () => {
        expect(nets.some((n) => n === "sandbox-strict" || n === "sandbox-open")).toBe(true);
      });
    });
  }

  it("nginx firewalls attach to proxy-egress (so they can reach the public internet)", () => {
    for (const svc of ["nginx-egress-strict", "nginx-egress-open"]) {
      expect(networkNamesOf(svc)).toContain("proxy-egress");
    }
  });

  describe("otel-collector", () => {
    const nets = networkNamesOf("otel-collector");

    it("is on both sandbox networks (ingress from sandboxes) + proxy-egress (outbound to backend)", () => {
      expect(nets).toContain("sandbox-strict");
      expect(nets).toContain("sandbox-open");
      expect(nets).toContain("proxy-egress");
    });

    it("does NOT attach to the harness `internal` network (can't bridge a sandbox into harness services)", () => {
      expect(nets).not.toContain("internal");
    });

    it("does NOT force root — runs as the image's non-root UID", () => {
      // The harness writes the mode-0600 config as UID OTEL_COLLECTOR_UID (its
      // `lastlight` user is pinned to it), so the collector reads it as owner
      // without root. If this ever regresses to `user: "0:0"`, we'd be running
      // a sandbox-facing service as root unnecessarily.
      expect(compose.services["otel-collector"]?.user).toBeUndefined();
    });

    it("has a memory cap above the memory_limiter's limit (a flood is refused, not grown into host memory)", () => {
      const raw = compose.services["otel-collector"]?.mem_limit;
      expect(raw).toMatch(/^\d+m$/);
      const capMib = Number(raw!.slice(0, -1));
      const cfg = parse(renderOtelCollectorConfig({ active: false })) as { processors: { memory_limiter: { limit_mib: number } } };
      expect(capMib).toBeGreaterThan(cfg.processors.memory_limiter.limit_mib);
    });
  });

  it("pins the harness `lastlight` UID to the collector image UID so it can read the 0600 config", () => {
    // The collector reads the harness-written mode-0600 OTLP config as its
    // owner. That only works if the harness writes it as the collector's UID,
    // so the Dockerfile must `useradd -u <OTEL_COLLECTOR_UID> lastlight`. If
    // the collector image's UID ever changes, this test fails loudly to force
    // bumping both together.
    const dockerfile = readFileSync(resolve("Dockerfile"), "utf-8");
    expect(dockerfile).toMatch(new RegExp(`useradd[^\\n]*-u\\s+${OTEL_COLLECTOR_UID}\\s+lastlight`));
  });

  it("coredns containers do NOT attach to proxy-egress (no internet needed)", () => {
    // CoreDNS only synthesises answers from its config; it never recurses.
    // Keeping it off proxy-egress is defence in depth.
    for (const svc of ["coredns-strict", "coredns-open"]) {
      expect(networkNamesOf(svc)).not.toContain("proxy-egress");
    }
  });

  it("static IPs match the constants the harness bakes into the generated configs", () => {
    expect(ipv4OnNetwork("coredns-strict", "sandbox-strict")).toBe(COREDNS_STRICT_IP);
    expect(ipv4OnNetwork("coredns-open", "sandbox-open")).toBe(COREDNS_OPEN_IP);
    expect(ipv4OnNetwork("nginx-egress-strict", "sandbox-strict")).toBe(NGINX_STRICT_IP);
    expect(ipv4OnNetwork("nginx-egress-open", "sandbox-open")).toBe(NGINX_OPEN_IP);
  });

  for (const svc of HARNESS_SERVICES) {
    it(`harness service \`${svc}\` does NOT attach to proxy-egress or a sandbox network`, () => {
      // Keeps the egress fabric isolated from anything carrying secrets.
      const nets = networkNamesOf(svc);
      expect(nets).not.toContain("proxy-egress");
      expect(nets).not.toContain("sandbox-strict");
      expect(nets).not.toContain("sandbox-open");
    });
  }

  it("proxy-egress contains exactly the two nginx firewalls, the otel-collector and the model gateway", () => {
    // These are the only services allowed an outbound path: the firewalls
    // tunnel sandbox HTTPS, and the collector re-exports sandbox telemetry.
    // None touch `internal`, so none can bridge a sandbox into harness
    // services. Any other service appearing here is a regression.
    const onProxyEgress = Object.keys(compose.services)
      .filter((name) => networkNamesOf(name).includes("proxy-egress"))
      .sort();
    expect(onProxyEgress).toEqual(["model-gateway", "nginx-egress-open", "nginx-egress-strict", "otel-collector"]);
  });

  describe("model-gateway", () => {
    const nets = networkNamesOf("model-gateway");

    it("is on both sandbox networks + proxy-egress", () => {
      expect(nets).toContain("sandbox-strict");
      expect(nets).toContain("sandbox-open");
      expect(nets).toContain("proxy-egress");
    });

    it("does NOT attach to the harness `internal` network", () => {
      expect(nets).not.toContain("internal");
    });

    it("runs by default, not behind a compose profile (docker keys go through it unless opted out)", () => {
      expect((compose.services["model-gateway"] as { profiles?: string[] })?.profiles).toBeUndefined();
    });

    it("runs nginx with /app/data/proxy/model-gateway.conf", () => {
      expect(compose.services["model-gateway"]?.command).toEqual([
        "nginx", "-c", "/app/data/proxy/model-gateway.conf", "-g", "daemon off;",
      ]);
    });

    it("pins the nginx version its generated config was checked against", () => {
      expect((compose.services["model-gateway"] as { image?: string })?.image).toBe("nginx:1.31-alpine");
    });
  });

  // Every sandbox-reachable sidecar reads only its config: none may see the
  // state DB, sessions, clones or the credential store under /app/data.
  // Which subdirectory each one mounts is pinned in sidecar-config-dirs.test.ts.
  it.each(["model-gateway", "otel-collector", ...FIREWALL_SERVICES])(
    "%s mounts only its own config directory under proxy/, read-only — not the whole agent-data volume",
    (svc) => {
      const volumes = compose.services[svc]?.volumes ?? [];
      expect(volumes).toHaveLength(1);
      expect(volumes[0]).toMatchObject({
        type: "volume",
        source: "agent-data",
        target: "/app/data/proxy",
        read_only: true,
        volume: { subpath: expect.stringMatching(/^proxy\/[a-z]+$/) },
      });
    },
  );

  it("pins the nginx image the open firewall's njs guard was checked against", () => {
    expect((compose.services["nginx-egress-open"] as { image?: string })?.image).toBe("nginx:1.31-alpine");
  });

  it("egress-init also writes the model gateway config", () => {
    const command = JSON.stringify(compose.services["egress-init"]?.command);
    expect(command).toContain("writeModelGatewayConfig(d,process.env,c.sandbox)");
  });
});

/**
 * The internet-facing Caddy container gets only DOMAIN, never the shared
 * secrets file. A one-shot `caddy-env` (no network) reads the secrets file
 * through compose's own env_file parsing and writes DOMAIN alone to a volume;
 * Caddy's entrypoint exports it from there.
 */
describe("caddy env", () => {
  type Svc = {
    env_file?: unknown;
    environment?: unknown;
    entrypoint?: string[];
    volumes?: string[];
    depends_on?: Record<string, { condition?: string }>;
    network_mode?: string;
    networks?: unknown;
    ports?: unknown;
    restart?: string;
  };
  const caddy = compose.services.caddy as Svc;
  const caddyEnv = compose.services["caddy-env"] as Svc;

  /** A compose `$$` is a literal `$` once compose has interpolated the file. */
  const shellOf = (svc: Svc): string => {
    const ep = svc.entrypoint ?? [];
    expect(ep.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    return ep[2].replaceAll("$$", "$");
  };

  it("caddy has no env_file and no environment beyond what its entrypoint sets", () => {
    expect(caddy.env_file).toBeUndefined();
    expect(caddy.environment).toBeUndefined();
  });

  it("caddy-env reads the secrets file but has no network and no ports, and caddy waits for it", () => {
    expect(JSON.stringify(caddyEnv.env_file)).toContain("./instance/secrets/.env");
    expect(caddyEnv.network_mode).toBe("none");
    expect(caddyEnv.networks).toBeUndefined();
    expect(caddyEnv.ports).toBeUndefined();
    expect(caddyEnv.restart).toBe("no");
    expect(caddy.depends_on?.["caddy-env"]?.condition).toBe("service_completed_successfully");
    expect(caddyEnv.volumes).toContain("caddy-env:/out");
    expect(caddy.volumes).toContain("caddy-env:/run/caddy-env:ro");
  });

  it("passes DOMAIN, and only DOMAIN, from caddy-env through to caddy's process env", () => {
    const dir = mkdtempSync(join(tmpdir(), "caddy-env-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      // Stand-in for the caddy binary: prints the env it was exec'd with.
      writeFileSync(join(bin, "caddy"), "#!/bin/sh\nenv\n", { mode: 0o755 });
      const writer = shellOf(caddyEnv).replaceAll("/out/", `${dir}/`);
      execFileSync("/bin/sh", ["-c", writer], {
        env: { PATH: process.env.PATH, DOMAIN: "bot.example.com", GITHUB_APP_PRIVATE_KEY: "secret" },
      });
      expect(readFileSync(join(dir, "domain"), "utf-8")).toBe("bot.example.com");

      const reader = shellOf(caddy).replaceAll("/run/caddy-env/", `${dir}/`);
      const out = execFileSync("/bin/sh", ["-c", reader], {
        env: { PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf-8",
      });
      expect(out.split("\n")).toContain("DOMAIN=bot.example.com");
      expect(out).not.toContain("secret");

      // Unset or empty DOMAIN stays unset in caddy: Caddy substitutes a set but
      // empty variable as empty, so only unset reaches the Caddyfile's
      // `{$DOMAIN:localhost}` fallback.
      execFileSync("/bin/sh", ["-c", writer], { env: { PATH: process.env.PATH } });
      expect(readFileSync(join(dir, "domain"), "utf-8")).toBe("");
      const noDomain = execFileSync("/bin/sh", ["-c", reader], {
        env: { PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf-8",
      });
      expect(noDomain).not.toMatch(/^DOMAIN=/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
