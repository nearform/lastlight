import { afterEach, describe, it, expect } from "vitest";
import { installProviderOverrides, resetProviderRegistry } from "#src/config/provider-registry.js";
import {
  COREDNS_OPEN_IP,
  COREDNS_STRICT_IP,
  NGINX_OPEN_IP,
  NGINX_STRICT_IP,
  OTEL_COLLECTOR_OTLP_GRPC_PORT,
  OTEL_COLLECTOR_OTLP_HTTP_PORT,
  otelCollectorIp,
  otelCollectorSandboxEndpoint,
  EGRESS_OPEN_GUARD_FILE,
  renderCorefileOpen,
  renderCorefileStrict,
  renderEgressOpenGuardJs,
  renderNginxOpenConf,
  renderNginxStrictConf,
  renderOtelCollectorConfig,
  SANDBOX_OPEN_SUBNET,
  SANDBOX_STRICT_SUBNET,
  writeEgressFirewallConfigs,
} from "#src/sandbox/egress-firewall-config.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultAllowlist } from "#src/sandbox/egress-allowlist.js";
import { parse as parseYaml } from "yaml";

const prefixOf = (subnet: string) => subnet.split("/")[0].split(".").slice(0, 3).join(".") + ".";

describe("static IP constants", () => {
  it("each firewall pair sits inside its own network's subnet", () => {
    for (const ip of [COREDNS_STRICT_IP, NGINX_STRICT_IP, otelCollectorIp("strict")]) {
      expect(ip.startsWith(prefixOf(SANDBOX_STRICT_SUBNET))).toBe(true);
    }
    for (const ip of [COREDNS_OPEN_IP, NGINX_OPEN_IP, otelCollectorIp("open")]) {
      expect(ip.startsWith(prefixOf(SANDBOX_OPEN_SUBNET))).toBe(true);
    }
  });

  it("strict and open sit on different subnets", () => {
    expect(prefixOf(SANDBOX_STRICT_SUBNET)).not.toBe(prefixOf(SANDBOX_OPEN_SUBNET));
  });

  it("strict and open IPs are distinct in both pairs", () => {
    expect(COREDNS_STRICT_IP).not.toBe(COREDNS_OPEN_IP);
    expect(NGINX_STRICT_IP).not.toBe(NGINX_OPEN_IP);
  });
});

describe("nginx strict config", () => {
  const conf = renderNginxStrictConf();

  it("listens on 443 with ssl_preread enabled", () => {
    expect(conf).toMatch(/listen\s+443;/);
    expect(conf).toMatch(/ssl_preread\s+on;/);
  });

  it("defaults unknown SNIs to a black-hole upstream (instant reset)", () => {
    expect(conf).toMatch(/default\s+127\.0\.0\.1:1;/);
  });

  it("emits a leading-dot map entry per allowlist host (apex+subdomain match)", () => {
    for (const host of defaultAllowlist()) {
      // nginx's `.foo.com` syntax matches `foo.com` and any subdomain.
      // Upstream is the live SNI value, not pinned at config time.
      expect(conf).toContain(`.${host} $ssl_preread_server_name:443;`);
    }
  });

  it("uses docker's embedded DNS as the upstream resolver", () => {
    expect(conf).toMatch(/resolver\s+127\.0\.0\.11/);
  });

  it("declares `hostnames` in the map block so leading-dot wildcards work", () => {
    // Without `hostnames;`, nginx's `map` does exact string match only —
    // `.github.com` becomes a literal key that never matches anything.
    // We hit this in prod: every allowlisted host fell through to the
    // black-hole default. Pin the contract so it can't regress.
    expect(conf).toMatch(/map\s+\$ssl_preread_server_name\s+\$upstream_target\s*\{\s*\n\s*hostnames;/);
  });
});

describe("nginx open config", () => {
  const conf = renderNginxOpenConf();

  it("never proxies to the client's SNI name: the upstream is the guard's checked address", () => {
    expect(conf).not.toMatch(/proxy_pass\s+\$ssl_preread_server_name/);
    expect(conf).toMatch(/proxy_pass\s+\$egress_open_target;/);
    // Until the guard sets it, the upstream is the black hole.
    expect(conf).toMatch(/js_var\s+\$egress_open_target\s+127\.0\.0\.1:1;/);
  });

  it("runs the njs guard in the preread phase", () => {
    expect(conf).toContain("load_module /usr/lib/nginx/modules/ngx_stream_js_module.so;");
    expect(conf).toContain(`js_import guard from /app/data/proxy/${EGRESS_OPEN_GUARD_FILE};`);
    expect(conf).toMatch(/js_preread\s+guard\.preread;/);
    expect(conf).toMatch(/listen\s+443;/);
  });

  it("is written beside its guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-cfg-"));
    try {
      const out = writeEgressFirewallConfigs(dir);
      expect(readFileSync(join(out, "nginx-open.conf"), "utf8")).toBe(conf);
      expect(existsSync(join(out, EGRESS_OPEN_GUARD_FILE))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * The open firewall's guard, run for real: the rendered njs module is
 * evaluated here with a stand-in `ngx.fetch` (DNS-over-HTTPS) and a stand-in
 * stream session, and fed real TLS ClientHello bytes.
 */
describe("nginx open guard", () => {
  type Guard = {
    preread(s: unknown): void;
    isPublicV4(ip: string): boolean;
    sniFrom(buf: Buffer): string | null | undefined;
  };
  function loadGuard(answers: Record<string, string[]>): { guard: Guard; queried: string[] } {
    const queried: string[] = [];
    const ngx = {
      fetch: async (url: string) => {
        const name = new URL(url).searchParams.get("name") ?? "";
        queried.push(name);
        const ips = answers[name] ?? [];
        return {
          ok: true,
          json: async () => ({ Status: 0, Answer: ips.map((data) => ({ type: 1, data })) }),
        };
      },
    };
    const body = renderEgressOpenGuardJs().replace(/^export default /m, "return ");
    const guard = new Function("ngx", body)(ngx) as Guard;
    return { guard, queried };
  }

  /** A minimal TLS 1.2 ClientHello carrying `sni` (any string). */
  function clientHello(sni: string): Buffer {
    const name = Buffer.from(sni, "latin1");
    const sniExt = Buffer.concat([
      Buffer.from([0x00, 0x00]),
      u16(name.length + 5),
      u16(name.length + 3),
      Buffer.from([0x00]),
      u16(name.length),
      name,
    ]);
    const body = Buffer.concat([
      Buffer.from([0x03, 0x03]),
      Buffer.alloc(32, 7),
      Buffer.from([0x00]),
      u16(2), Buffer.from([0x13, 0x01]),
      Buffer.from([0x01, 0x00]),
      u16(sniExt.length), sniExt,
    ]);
    const hs = Buffer.concat([Buffer.from([0x01, 0, (body.length >> 8) & 0xff, body.length & 0xff]), body]);
    return Buffer.concat([Buffer.from([0x16, 0x03, 0x01]), u16(hs.length), hs]);
  }
  function u16(n: number): Buffer {
    return Buffer.from([(n >> 8) & 0xff, n & 0xff]);
  }

  /** Drive one connection through the guard; resolves with the upstream it chose. */
  async function route(guard: Guard, hello: Buffer, chunks = 1): Promise<string> {
    const variables: Record<string, string> = { egress_open_target: "127.0.0.1:1" };
    let onData: ((data: Buffer, flags: { last: boolean }) => void) | undefined;
    const done = new Promise<void>((resolve) => {
      const s = {
        variables,
        on: (_ev: string, cb: typeof onData) => (onData = cb),
        off: () => (onData = undefined),
        done: () => resolve(),
        warn: () => {},
        error: () => {},
        log: () => {},
      };
      guard.preread(s);
    });
    const step = Math.ceil(hello.length / chunks);
    for (let i = 0; i < hello.length && onData; i += step) {
      onData(hello.subarray(i, i + step), { last: i + step >= hello.length });
    }
    await done;
    return variables.egress_open_target;
  }

  it("pins a public name to the public address it resolved", async () => {
    const { guard } = loadGuard({ "example.com": ["93.184.215.14"] });
    expect(await route(guard, clientHello("example.com"))).toBe("93.184.215.14:443");
  });

  it("parses a ClientHello split across several reads", async () => {
    const { guard } = loadGuard({ "example.com": ["93.184.215.14"] });
    expect(await route(guard, clientHello("example.com"), 4)).toBe("93.184.215.14:443");
  });

  it.each([
    ["10.0.0.1.nip.io", ["10.0.0.1"]],
    ["internal.example", ["172.20.1.5"]],
    ["loop.example", ["127.0.0.1"]],
    ["meta.example", ["169.254.169.254"]],
    ["cgnat.example", ["100.64.3.4"]],
    ["bench.example", ["198.18.0.9"]],
    ["mixed.example", ["93.184.215.14", "192.168.1.1"]],
    ["nothing.example", []],
  ])("refuses %s when it resolves to %j", async (name, ips) => {
    const { guard } = loadGuard({ [name]: ips });
    expect(await route(guard, clientHello(name))).toBe("127.0.0.1:1");
  });

  it.each(["169.254.169.254", "10.1.2.3", "100.100.100.200", "0.0.0.0", "240.1.1.1"])(
    "refuses the IP-literal SNI %s without resolving anything",
    async (ip) => {
      const { guard, queried } = loadGuard({});
      expect(await route(guard, clientHello(ip))).toBe("127.0.0.1:1");
      expect(queried).toEqual([]);
    },
  );

  it("accepts a public IP-literal SNI as-is", async () => {
    const { guard, queried } = loadGuard({});
    expect(await route(guard, clientHello("1.1.1.1"))).toBe("1.1.1.1:443");
    expect(queried).toEqual([]);
  });

  it("refuses an SNI that is not a plain hostname, and a hello with no SNI", async () => {
    const { guard, queried } = loadGuard({});
    expect(await route(guard, clientHello("evil.com:22"))).toBe("127.0.0.1:1");
    expect(await route(guard, Buffer.from("GET / HTTP/1.1\r\n\r\n"))).toBe("127.0.0.1:1");
    expect(queried).toEqual([]);
  });

  it("reads the server name from a real Node TLS ClientHello", async () => {
    const { guard } = loadGuard({});
    const hello = await new Promise<Buffer>((resolve, reject) => {
      const server = createServer((sock) => {
        sock.once("data", (d: Buffer) => {
          resolve(d);
          sock.destroy();
          server.close();
        });
      }).listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        tlsConnect({ host: "127.0.0.1", port, servername: "api.example.org" }).on("error", () => {});
      });
      server.on("error", reject);
    });
    expect(guard.sniFrom(hello)).toBe("api.example.org");
  });
});

describe("coredns strict Corefile", () => {
  const conf = renderCorefileStrict();

  it("uses a SINGLE template block with one match line per allowlist host", () => {
    // CoreDNS only honours one `template` block per (class, type, zone) —
    // multiple blocks silently shadow each other. Catching a regression
    // matters because we hit this exact bug in prod.
    const templateBlocks = conf.match(/template\s+IN\s+A\s*\{/g) || [];
    expect(templateBlocks.length).toBe(1);

    for (const host of defaultAllowlist()) {
      const escaped = host.replaceAll(".", "\\.");
      expect(conf).toContain(`(^|\\.)${escaped}\\.$`);
    }
  });

  it("answers with the nginx-strict IP", () => {
    expect(conf).toContain(`IN A ${NGINX_STRICT_IP}`);
  });

  it("catches every unmatched query with an NXDOMAIN template", () => {
    expect(conf).toMatch(/template\s+IN\s+ANY\s*\{[\s\S]*rcode\s+NXDOMAIN[\s\S]*\}/);
  });
});

describe("coredns open Corefile", () => {
  const conf = renderCorefileOpen();

  it("returns the nginx-open IP for arbitrary A queries", () => {
    expect(conf).toContain(`IN A ${NGINX_OPEN_IP}`);
  });

  it("hard-denies cloud metadata literals even in unrestricted mode", () => {
    // Each hard-deny host gets its own zone block so CoreDNS's
    // longest-suffix routing intercepts the apex + subdomains before
    // the catch-all `.` zone sees them.
    expect(conf).toMatch(/metadata\.google\.internal:53\s*\{[\s\S]*?rcode\s+NXDOMAIN/);
    expect(conf).toMatch(/169\.254\.169\.254:53\s*\{[\s\S]*?rcode\s+NXDOMAIN/);
  });

  it("returns NOERROR / empty for AAAA so IPv6 doesn't accidentally bypass us", () => {
    expect(conf).toMatch(/template\s+IN\s+AAAA\s*\{[\s\S]*rcode\s+NOERROR[\s\S]*\}/);
  });
});

describe("otel collector config", () => {
  // Most tests run with forwarding active; the gating tests below cover inactive.
  const renderActive = (env: NodeJS.ProcessEnv) => parseYaml(renderOtelCollectorConfig({ active: true, env })) as any;

  it("sandbox endpoint points at the collector's static IP on the sandbox's own network", () => {
    expect(otelCollectorSandboxEndpoint("strict")).toBe(`http://${otelCollectorIp("strict")}:${OTEL_COLLECTOR_OTLP_HTTP_PORT}`);
    expect(otelCollectorSandboxEndpoint("open")).toBe(`http://${otelCollectorIp("open")}:${OTEL_COLLECTOR_OTLP_HTTP_PORT}`);
    expect(otelCollectorIp("strict")).not.toBe(otelCollectorIp("open"));
  });

  it("receives OTLP on both http and grpc, on all interfaces", () => {
    const cfg = renderActive({});
    expect(cfg.receivers.otlp.protocols.http.endpoint).toBe(`0.0.0.0:${OTEL_COLLECTOR_OTLP_HTTP_PORT}`);
    expect(cfg.receivers.otlp.protocols.grpc.endpoint).toBe(`0.0.0.0:${OTEL_COLLECTOR_OTLP_GRPC_PORT}`);
  });

  it("re-exports to the generic endpoint (as a base URL) with parsed auth headers on every signal", () => {
    const cfg = renderActive({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com:4318",
      OTEL_EXPORTER_OTLP_HEADERS: "api-key=secret-123,x-tenant=acme",
    });
    for (const signal of ["traces", "metrics", "logs"]) {
      const exp = cfg.exporters[`otlphttp/${signal}`];
      // Generic endpoint → `endpoint` field (collector appends /v1/<signal>).
      expect(exp.endpoint).toBe("https://collector.example.com:4318");
      expect(exp[`${signal}_endpoint`]).toBeUndefined();
      expect(exp.headers).toEqual({ "api-key": "secret-123", "x-tenant": "acme" });
      expect(cfg.service.pipelines[signal].exporters).toEqual([`otlphttp/${signal}`]);
    }
  });

  it("routes per-signal endpoints to their own pipeline (no fallback-chain misrouting)", () => {
    // The bug the reviewer flagged: separate traces/metrics endpoints must not
    // both export to whichever one won a `||` chain.
    const cfg = renderActive({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://traces.example.com/v1/traces",
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://metrics.example.com/v1/metrics",
    });
    // Signal-specific endpoints are used verbatim via `<signal>_endpoint`.
    expect(cfg.exporters["otlphttp/traces"].traces_endpoint).toBe("https://traces.example.com/v1/traces");
    expect(cfg.exporters["otlphttp/metrics"].metrics_endpoint).toBe("https://metrics.example.com/v1/metrics");
    expect(cfg.service.pipelines.traces.exporters).toEqual(["otlphttp/traces"]);
    expect(cfg.service.pipelines.metrics.exporters).toEqual(["otlphttp/metrics"]);
    // logs had no endpoint configured → debug, not silently misrouted.
    expect(cfg.service.pipelines.logs.exporters).toEqual(["debug"]);
    expect(cfg.exporters.debug).toBeDefined();
  });

  it("honours a logs-only endpoint instead of dropping it (the silent-drop case)", () => {
    const cfg = renderActive({
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://logs.example.com/v1/logs",
    });
    expect(cfg.exporters["otlphttp/logs"].logs_endpoint).toBe("https://logs.example.com/v1/logs");
    expect(cfg.service.pipelines.logs.exporters).toEqual(["otlphttp/logs"]);
    expect(cfg.service.pipelines.traces.exporters).toEqual(["debug"]);
    expect(cfg.service.pipelines.metrics.exporters).toEqual(["debug"]);
  });

  it("lets a signal-specific endpoint override the generic one for just that signal", () => {
    const cfg = renderActive({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://generic.example.com",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://traces.example.com/v1/traces",
    });
    // traces → verbatim specific URL; metrics/logs → generic base.
    expect(cfg.exporters["otlphttp/traces"].traces_endpoint).toBe("https://traces.example.com/v1/traces");
    expect(cfg.exporters["otlphttp/metrics"].endpoint).toBe("https://generic.example.com");
    expect(cfg.exporters["otlphttp/logs"].endpoint).toBe("https://generic.example.com");
  });

  it("applies per-signal header overrides, falling back to generic headers", () => {
    const cfg = renderActive({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://generic.example.com",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=generic",
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: "authorization=traces-only",
    });
    expect(cfg.exporters["otlphttp/traces"].headers.authorization).toBe("traces-only");
    expect(cfg.exporters["otlphttp/metrics"].headers.authorization).toBe("generic");
  });

  it("supports a non-443 / custom-port HTTPS backend the strict SNI firewall could not reach", () => {
    // This is the case the reviewer flagged for the old direct-forward path.
    // It now works because the collector dials the backend on its trusted
    // outbound leg, not through ssl_preread.
    const cfg = renderActive({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.internal:4318" });
    expect(cfg.exporters["otlphttp/traces"].endpoint).toBe("https://otel.internal:4318");
  });

  it("preserves '=' inside header values (bearer tokens survive intact)", () => {
    const cfg = renderActive({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://b.example.com",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer abc=def==",
    });
    expect(cfg.exporters["otlphttp/traces"].headers.authorization).toBe("Bearer abc=def==");
  });

  it("falls back to a debug exporter (no data leaves) when active but no backend is configured", () => {
    const cfg = renderActive({});
    expect(cfg.exporters.debug).toBeDefined();
    expect(cfg.exporters["otlphttp/traces"]).toBeUndefined();
    for (const signal of ["traces", "metrics", "logs"]) {
      expect(cfg.service.pipelines[signal].exporters).toEqual(["debug"]);
    }
  });

  it("produces valid YAML even with quote/backslash-bearing header values", () => {
    // Crucially, a single quote in a header value no longer fails anything:
    // it lives in the host-side collector config, never a sandbox shell wrap.
    const cfg = renderActive({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://b.example.com",
      OTEL_EXPORTER_OTLP_HEADERS: `x-quote=it's "quoted" \\ backslash`,
    });
    expect(cfg.exporters["otlphttp/traces"].headers["x-quote"]).toBe(`it's "quoted" \\ backslash`);
  });

  it("drops CR/LF-bearing header pairs (no header injection, no broken YAML) but keeps the rest", () => {
    // A newline in a header value would be header injection on the
    // collector→backend leg and would also break the YAML scalar.
    const raw = renderOtelCollectorConfig({
      active: true,
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://b.example.com",
        OTEL_EXPORTER_OTLP_HEADERS: "x-good=ok,x-bad=line1\nline2",
      },
    });
    expect(() => parseYaml(raw)).not.toThrow();
    const cfg = parseYaml(raw) as any;
    expect(cfg.exporters["otlphttp/traces"].headers).toEqual({ "x-good": "ok" });
  });

  describe("forwarding gate (security floor)", () => {
    it("when inactive, drops every signal to debug and emits no backend endpoint or credential", () => {
      const raw = renderOtelCollectorConfig({
        active: false,
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://real-backend.example.com",
          OTEL_EXPORTER_OTLP_HEADERS: "authorization=super-secret-token",
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://traces.example.com",
        },
      });
      // No backend URL or secret leaks into the generated file at all.
      expect(raw).not.toContain("real-backend.example.com");
      expect(raw).not.toContain("super-secret-token");
      expect(raw).not.toContain("traces.example.com");
      expect(raw).not.toContain("otlphttp");
      const cfg = parseYaml(raw) as any;
      expect(cfg.exporters.debug).toBeDefined();
      for (const signal of ["traces", "metrics", "logs"]) {
        expect(cfg.service.pipelines[signal].exporters).toEqual(["debug"]);
      }
      // Receiver still listens so sandboxes don't get connection errors.
      expect(cfg.receivers.otlp.protocols.http.endpoint).toBe(`0.0.0.0:${OTEL_COLLECTOR_OTLP_HTTP_PORT}`);
    });
  });
});

describe("shared sidecars bound what one sandbox can take", () => {
  /** The `server { … }` block of a stream config (one per firewall). */
  const serverBlock = (conf: string) => conf.slice(conf.indexOf("  server {"));

  it.each([
    ["strict", renderNginxStrictConf],
    ["open", renderNginxOpenConf],
  ])("the %s firewall caps connections per sandbox address and sizes the worker above it", (_mode, render) => {
    const conf = render();
    expect(conf).toContain("worker_processes auto;");
    const connections = Number(conf.match(/worker_connections (\d+);/)![1]);
    expect(connections).toBeGreaterThanOrEqual(4096);
    expect(Number(conf.match(/worker_rlimit_nofile (\d+);/)![1])).toBeGreaterThanOrEqual(2 * connections);
    const zone = conf.match(/limit_conn_zone \$binary_remote_addr zone=(\w+):\d+[km];/);
    expect(zone).not.toBeNull();
    const server = serverBlock(conf);
    const perClient = Number(server.match(new RegExp(`limit_conn ${zone![1]} (\\d+);`))![1]);
    expect(perClient).toBeGreaterThan(0);
    // Room for many sandboxes at their cap on one worker.
    expect(connections / perClient).toBeGreaterThanOrEqual(16);
    const preread = Number(server.match(/preread_timeout (\d+)s;/)![1]);
    expect(preread).toBeLessThanOrEqual(10);
  });

  it("the collector refuses data under memory pressure and bounds each request", () => {
    for (const active of [true, false]) {
      const cfg = parseYaml(
        renderOtelCollectorConfig({ active, env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com" } }),
      ) as any;
      const limiter = cfg.processors.memory_limiter;
      expect(limiter.check_interval).toBeTruthy();
      expect(limiter.limit_mib).toBeGreaterThan(0);
      expect(limiter.spike_limit_mib).toBeGreaterThan(0);
      for (const pipeline of Object.values(cfg.service.pipelines) as Array<{ processors: string[] }>) {
        expect(pipeline.processors[0]).toBe("memory_limiter");
      }
      const http = cfg.receivers.otlp.protocols.http;
      const grpc = cfg.receivers.otlp.protocols.grpc;
      expect(http.max_request_body_size).toBeGreaterThan(0);
      expect(grpc.max_recv_msg_size_mib).toBeGreaterThan(0);
      expect(grpc.max_concurrent_streams).toBeGreaterThan(0);
    }
  });
});

describe("apex + subdomain match sanity", () => {
  // Pin behaviour: a bare entry like "github.com" must match both
  // the apex and any subdomain in both backends.

  it("'github.com' generates an nginx leading-dot map entry", () => {
    const conf = renderNginxStrictConf();
    expect(conf).toMatch(/\s\.github\.com\s+\$ssl_preread_server_name:443;/);
  });

  it("'github.com' generates a CoreDNS pattern matching apex + subdomains", () => {
    const conf = renderCorefileStrict();
    // (^|\.)github\.com\.$ matches both "github.com." and "api.github.com."
    // in FQDN-with-trailing-dot form.
    expect(conf).toContain("(^|\\.)github\\.com\\.$");
  });
});

describe("model gateway: gateway-only provider hosts", () => {
  afterEach(() => resetProviderRegistry());

  it("strict nginx and coredns configs omit the gateway-only host", () => {
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    expect(renderNginxStrictConf()).not.toContain("gw.example");
    expect(renderCorefileStrict()).not.toContain("gw.example");
  });

  // Stated limitation (design §4.3): the open pair allows every host, so a
  // phase with unrestricted egress could still reach the provider directly —
  // with only the placeholder key.
  it("open configs are unchanged", () => {
    const before = [renderNginxOpenConf(), renderCorefileOpen()];
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    expect([renderNginxOpenConf(), renderCorefileOpen()]).toEqual(before);
  });
});
