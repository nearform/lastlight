import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { dockerSandboxAllowlist, mergeAllowlist } from "./egress-allowlist.js";
import { isIP } from "node:net";
import { RESERVED_CIDRS_V4, isReservedIp } from "./reserved-ranges.js";
import {
  SANDBOX_NETWORKS,
  SANDBOX_OPEN_IP_RANGE,
  SANDBOX_OPEN_SUBNET,
  SANDBOX_STRICT_IP_RANGE,
  SANDBOX_STRICT_SUBNET,
  SIDECAR_CONFIG_SUBPATHS,
  type SandboxEgressMode,
} from "./sandbox-networks.js";

export { SANDBOX_OPEN_IP_RANGE, SANDBOX_OPEN_SUBNET, SANDBOX_STRICT_IP_RANGE, SANDBOX_STRICT_SUBNET };

/**
 * Egress firewall config generation for the docker sandbox backend.
 *
 * Architecture (replaces the earlier tinyproxy CONNECT-proxy):
 *
 *   sandbox-strict (internal: true, subnet 172.30.1.0/24) — default phases
 *     ├─ sandbox containers               (docker run --network …sandbox-strict --dns 172.30.1.10)
 *     ├─ coredns-strict      172.30.1.10  → returns nginx-strict IP for allowlist hosts, NXDOMAIN otherwise
 *     ├─ nginx-egress-strict 172.30.1.20  → ssl_preread, SNI must match allowlist; tunnel upstream via proxy-egress
 *     ├─ otel-collector      172.30.1.30
 *     └─ model-gateway       172.30.1.40  (opt-in profile)
 *
 *   sandbox-open (internal: true, subnet 172.30.2.0/24) — `unrestrictedEgress` phases
 *     ├─ sandbox containers               (docker run --network …sandbox-open --dns 172.30.2.11)
 *     ├─ coredns-open        172.30.2.11  → returns nginx-open IP for ANY hostname (except hard-deny SSRF magnets)
 *     ├─ nginx-egress-open   172.30.2.21  → tunnel any SNI whose PUBLIC address it resolved itself (see below)
 *     ├─ otel-collector      172.30.2.30
 *     └─ model-gateway       172.30.2.40
 *
 * The two firewalls sit on separate networks, so a strict sandbox cannot dial
 * the open firewall by IP: the network, not only the DNS answer, keeps it on
 * the allowlist. The collector and the gateway serve both kinds of sandbox and
 * hold an address on each network. The address plan lives in
 * `sandbox-networks.ts`.
 *
 * The open firewall resolves the client's SNI itself, so the DNS-level
 * hard-deny in coredns-open is not on its connection path. It therefore
 * resolves through DNS-over-HTTPS in an njs preread handler, refuses any name
 * with an answer in a reserved range (`reserved-ranges.ts`: private, loopback,
 * link-local, CGNAT, …) or an IP-literal SNI in one, and connects to the
 * address it checked — never to a name nginx would resolve a second time.
 * Public DNS also cannot see internal names (VPC private zones, compose
 * service names), so those never resolve there at all.
 *
 * Why this instead of a forward proxy (tinyproxy/smokescreen): clients
 * inside the sandbox (especially the OpenAI/Anthropic SDKs that build
 * their own undici dispatchers) don't honour HTTP_PROXY / HTTPS_PROXY.
 * Forcing them to cooperate is a losing battle. By spoofing DNS and
 * peeking SNI at the network layer, the sandbox sees no proxy at all —
 * it dials `api.openai.com:443` directly. The firewall intercepts the
 * connection by virtue of being the only thing the spoofed DNS pointed
 * at.
 *
 * Inspired by Vercel Sandbox's egress firewall (SNI peeking, no env
 * vars). Their implementation also handles TLS termination for
 * credentials brokering and Postgres STARTTLS — we don't (yet).
 *
 * ## Wildcards
 *
 * Entries in egress-allowlist.ts with a leading dot (`".github.com"`)
 * match the apex plus every subdomain. nginx's `map` directive supports
 * this syntax natively. CoreDNS uses the `template` plugin with an
 * anchored regex to do the same.
 */

/** Fixed IPs assigned in docker-compose.yml so `--dns` and nginx upstreams can reference them. */
export const COREDNS_STRICT_IP = SANDBOX_NETWORKS.strict.corednsIp;
export const COREDNS_OPEN_IP = SANDBOX_NETWORKS.open.corednsIp;
export const NGINX_STRICT_IP = SANDBOX_NETWORKS.strict.nginxIp;
export const NGINX_OPEN_IP = SANDBOX_NETWORKS.open.nginxIp;

/**
 * The in-network OTEL collector (docker backend). Sandboxes dial it directly
 * by IP — it holds an address on both sandbox networks, and a sandbox is told
 * the one on its own network — so no DNS lookup (and therefore no coredns
 * allowlist entry) is involved. The collector is the ONLY OTLP endpoint a
 * sandbox ever sees: it terminates the sandbox's telemetry and re-exports to
 * the real backend over `proxy-egress` using credentials that stay host-side.
 * This is why the strict SNI firewall no longer needs to know about collector
 * hosts or non-443 ports — that hop happens on the trusted outbound leg, not
 * through `ssl_preread`.
 */
export function otelCollectorIp(mode: SandboxEgressMode): string {
  return SANDBOX_NETWORKS[mode].otelCollectorIp;
}
/** OTLP/HTTP + OTLP/gRPC receiver ports the in-network collector listens on. */
export const OTEL_COLLECTOR_OTLP_HTTP_PORT = 4318;
export const OTEL_COLLECTOR_OTLP_GRPC_PORT = 4317;
/** Endpoint a docker sandbox on `mode`'s network is told to export OTLP to (HTTP/protobuf). */
export function otelCollectorSandboxEndpoint(mode: SandboxEgressMode): string {
  return `http://${otelCollectorIp(mode)}:${OTEL_COLLECTOR_OTLP_HTTP_PORT}`;
}

/**
 * UID the `otel/opentelemetry-collector` image runs as (its Dockerfile
 * `USER`). The collector reads the OTLP config (which can hold backend auth
 * headers) as this non-root user. To let it read a mode-0600 file from the
 * shared volume WITHOUT running as root or making the secret world-readable,
 * the harness's own `lastlight` user is pinned to this same UID (see the
 * Dockerfile `useradd -u`), so the collector reads files it wrote as their
 * owner. The Dockerfile and the collector image tag in docker-compose.yml
 * must move together if a future image bumps the UID — enforced by a test in
 * docker-compose.test.ts.
 */
export const OTEL_COLLECTOR_UID = 10001;

/**
 * The default DNS-over-HTTPS endpoint the open firewall resolves client SNIs
 * through (JSON API, `application/dns-json`). Reached over `proxy-egress` by
 * nginx itself (the guard's `ngx.fetch` is not a stream connection, so the
 * guard never sees it); its own name is resolved by docker's embedded DNS.
 * Override with `sandbox.egress.openResolverUrl` / `LASTLIGHT_EGRESS_DOH_URL`.
 */
export const DEFAULT_EGRESS_OPEN_DOH_URL = "https://cloudflare-dns.com/dns-query";

/**
 * The resolver the open guard queries. Installed ONCE by `loadConfig()` (the
 * `operatorAllowHosts` pattern: `config.ts` imports this module, so it can't
 * read the runtime config back), so both writers of the guard, the harness at
 * boot and compose's `egress-init`, render the same URL.
 */
let openResolverUrl = DEFAULT_EGRESS_OPEN_DOH_URL;

export function egressOpenResolverUrl(): string {
  return openResolverUrl;
}

/** Install the validated resolver URL. Called by `loadConfig()`; exported for tests. */
export function setEgressOpenResolverUrl(url: string): void {
  openResolverUrl = url;
}

export function resetEgressOpenResolverUrl(): void {
  openResolverUrl = DEFAULT_EGRESS_OPEN_DOH_URL;
}

/**
 * Validate the open guard's DoH URL: `LASTLIGHT_EGRESS_DOH_URL` when set, else
 * `sandbox.egress.openResolverUrl`, else the default. It must be https (the
 * answers decide which addresses a sandbox may reach), carry no credentials,
 * query or fragment (the guard appends its own query), and name a host: an IP
 * literal only when it is a public address, and never an internal name.
 */
export function parseEgressOpenResolverUrl(raw: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.LASTLIGHT_EGRESS_DOH_URL?.trim();
  const where = fromEnv ? "LASTLIGHT_EGRESS_DOH_URL" : "sandbox.egress.openResolverUrl";
  const value = fromEnv || raw;
  if (value === undefined || value === null) return DEFAULT_EGRESS_OPEN_DOH_URL;
  const bad = (why: string) => new Error(`Invalid config: ${where} ${JSON.stringify(value)} ${why}.`);
  if (typeof value !== "string" || !value.trim()) throw bad("must be an https URL string");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw bad("is not a URL");
  }
  if (url.protocol !== "https:") throw bad("must use https");
  if (url.username || url.password) throw bad("must not carry credentials");
  if (url.search || url.hash) throw bad("must not have a query or fragment (the guard adds its own query)");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isReservedIp(host)) throw bad("is a reserved or private address");
  } else {
    if (host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal") {
      throw bad("names an internal or cloud-metadata host");
    }
    if (!host.includes(".")) throw bad("must name a fully qualified host");
  }
  return url.toString();
}

/** Where the open firewall's njs guard is written, beside nginx-open.conf. */
export const EGRESS_OPEN_GUARD_FILE = "egress-open-guard.js";

/**
 * Hostnames the open coredns explicitly NXDOMAINs even in unrestricted
 * mode — known SSRF magnets. nginx's `ssl_preread` SNI inspection alone
 * can't catch hostnames that resolve to private IPs (the DNS server
 * we control gets the first say), so this is the right layer to enforce
 * "no cloud metadata, no internal services" even with `unrestricted_egress`.
 */
const OPEN_MODE_HARD_DENY: readonly string[] = [
  "metadata.google.internal",
  "169.254.169.254", // GCP / AWS / Azure metadata service IP literal
];

/**
 * Convert one allowlist entry to its nginx `map` line.
 *
 *   "openai.com" → '.openai.com  $ssl_preread_server_name:443;'
 *
 * Every entry is treated as apex+subdomain (see egress-allowlist.ts).
 * The generated line uses nginx's `.foo.com` leading-dot syntax,
 * which is its built-in "match this domain and all subdomains" form.
 * Upstream is whatever SNI the client sent — we don't know which
 * subdomain they're targeting at config-gen time.
 */
function nginxMapLine(entry: string): string {
  return `        .${entry} $ssl_preread_server_name:443;`;
}

/**
 * Build one CoreDNS `match` regex per allowlist entry. All entries
 * share a SINGLE `template` block (see renderCorefileStrict) because
 * CoreDNS only honours one `template` per zone — multiple blocks
 * silently shadow each other.
 *
 * The `(^|\.)` prefix matches the apex (`openai.com.`) or any subdomain
 * (`api.openai.com.`) — same semantics as nginx's leading-dot form.
 */
function corednsMatchLineForEntry(entry: string): string {
  const escapedHost = entry.replaceAll(".", "\\.");
  return `        match (^|\\.)${escapedHost}\\.$`;
}

/**
 * Concurrent connections one sandbox address may hold open through a shared
 * egress firewall. Every sandbox of one egress mode shares that firewall, so
 * without a per-address cap one sandbox could hold the whole connection table
 * (and, on the open firewall, start a DNS-over-HTTPS lookup per connection).
 * Generous for a package install's parallel downloads.
 */
export const FIREWALL_CONNECTIONS_PER_CLIENT = 128;

/** The worker sizing both firewalls share: room for many sandboxes at their cap. */
const FIREWALL_WORKER_LIMITS = `worker_processes auto;
# Each proxied connection holds two descriptors; the default soft limit (1024)
# would cap the worker below its connection count.
worker_rlimit_nofile 16384;

events { worker_connections 4096; }
`;

/** The per-address zone (stream context). */
const FIREWALL_PER_CLIENT_ZONE = `
  # One sandbox may not hold more than its share of this shared firewall.
  limit_conn_zone $binary_remote_addr zone=fw_per_client:1m;`;

/**
 * The per-address cap and a short ClientHello wait (server context): a
 * connection that never sends its ClientHello is closed in 5 s, not 30.
 */
const FIREWALL_PER_CLIENT_SERVER = `    limit_conn fw_per_client ${FIREWALL_CONNECTIONS_PER_CLIENT};
    preread_timeout 5s;`;

/** Build the strict nginx.conf — ssl_preread + map on SNI allowlist. */
export function renderNginxStrictConf(): string {
  const mapLines = mergeAllowlist(dockerSandboxAllowlist()).map(nginxMapLine).join("\n");
  return `# Generated by lastlight at harness boot. DO NOT EDIT BY HAND —
# source of truth is src/sandbox/egress-allowlist.ts.

error_log /dev/stderr warn;
pid /tmp/nginx.pid;
${FIREWALL_WORKER_LIMITS}

# Streams (TCP/UDP). \`ssl_preread\` reads the TLS ClientHello without
# terminating the session, exposing the SNI hostname as
# \`$ssl_preread_server_name\`. We \`map\` that to an upstream — anything
# unmatched is sunk to 127.0.0.1:1 (no listener, instant reset).
stream {
  log_format basic '$remote_addr -> $ssl_preread_server_name -> $upstream_addr status=$status';
  access_log /dev/stdout basic;
${FIREWALL_PER_CLIENT_ZONE}

  # Runtime resolver for upstream hostnames (docker's embedded DNS).
  resolver 127.0.0.11 valid=30s ipv6=off;

  # Allowlist. The \`hostnames\` directive enables nginx's wildcard
  # hostname match: a key like ".github.com" matches "github.com" AND
  # any subdomain. WITHOUT \`hostnames\`, map does exact string match
  # only and ".github.com" never matches anything real (we hit this
  # exact bug in prod — every allowlisted host fell through to the
  # black hole).
  map $ssl_preread_server_name $upstream_target {
    hostnames;
${mapLines}
    # Anything else → black hole. The connection resets immediately;
    # no data ever leaves the sandbox-strict network.
    default 127.0.0.1:1;
  }

  server {
    listen 443;
${FIREWALL_PER_CLIENT_SERVER}
    ssl_preread on;
    proxy_pass $upstream_target;
    proxy_connect_timeout 5s;
    proxy_timeout 60s;
  }
}
`;
}

/**
 * Build the open nginx.conf. No SNI allowlist, but no private destinations
 * either: the njs guard ({@link renderEgressOpenGuardJs}) reads the SNI from
 * the ClientHello, resolves it over DNS-over-HTTPS, and sets the upstream to
 * the checked IP only when every answer is a public address. Otherwise the
 * upstream stays the black hole and the connection resets.
 *
 * The guard parses the ClientHello itself because nginx runs the njs preread
 * handler before `ssl_preread`, so `$ssl_preread_server_name` is still empty
 * when the guard runs.
 */
export function renderNginxOpenConf(): string {
  return `# Generated by lastlight at harness boot. DO NOT EDIT BY HAND —
# source of truth is src/sandbox/egress-firewall-config.ts.
# Used only by phases that declared \`unrestrictedEgress: true\`. No SNI
# allowlist, but the destination must be a public address: ${EGRESS_OPEN_GUARD_FILE}
# resolves the SNI over DNS-over-HTTPS, refuses private, loopback, link-local,
# CGNAT and other reserved answers, and pins the upstream to the IP it checked.

load_module /usr/lib/nginx/modules/ngx_stream_js_module.so;

error_log /dev/stderr warn;
pid /tmp/nginx.pid;
${FIREWALL_WORKER_LIMITS}

stream {
  log_format basic '$remote_addr -> $egress_open_sni -> $upstream_addr status=$status';
  access_log /dev/stdout basic;
${FIREWALL_PER_CLIENT_ZONE}

  # Resolves only the DNS-over-HTTPS host the guard queries. Client SNIs are
  # never handed to this resolver: the upstream is always an IP literal.
  resolver 127.0.0.11 valid=30s ipv6=off;

  js_import guard from /app/data/proxy/${EGRESS_OPEN_GUARD_FILE};
  js_fetch_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
  js_fetch_timeout 10s;

  # Black hole until the guard has checked the destination.
  js_var $egress_open_target 127.0.0.1:1;
  js_var $egress_open_sni "";

  server {
    listen 443;
${FIREWALL_PER_CLIENT_SERVER}
    js_preread guard.preread;
    proxy_pass $egress_open_target;
    proxy_connect_timeout 5s;
    proxy_timeout 60s;
  }
}
`;
}

/** The reserved IPv4 ranges as `[network, prefix]` pairs the guard can test. */
function reservedV4Pairs(): Array<[number, number]> {
  return RESERVED_CIDRS_V4.map((cidr) => {
    const [net, bits] = cidr.split("/");
    const o = net.split(".").map(Number);
    return [((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0, Number(bits)];
  });
}

/**
 * The open firewall's njs preread guard. Plain njs (no destructuring, no
 * `latin1` Buffer encoding: njs supports neither).
 *
 * 1. Buffers the client's first bytes and parses the TLS ClientHello for the
 *    server_name extension (nginx's own `ssl_preread` runs after njs).
 * 2. An IPv4-literal SNI is used as-is if it is public. Anything that is not a
 *    plain hostname is refused.
 * 3. A hostname is resolved (A records) over DNS-over-HTTPS (the operator's
 *    `sandbox.egress.openResolverUrl`, Cloudflare by default). When there is no
 *    answer, or ANY answer is in a reserved range, the connection is refused.
 * 4. Otherwise the upstream is set to the first answer — the address just
 *    checked, so nginx never resolves the name again (no rebinding window).
 */
export function renderEgressOpenGuardJs(): string {
  return `// Generated by lastlight at harness boot. DO NOT EDIT BY HAND —
// source of truth is src/sandbox/egress-firewall-config.ts.
var DOH_URL = ${JSON.stringify(egressOpenResolverUrl())};
// [network, prefix] pairs from src/sandbox/reserved-ranges.ts.
var RESERVED_V4 = ${JSON.stringify(reservedV4Pairs())};
var MAX_HELLO = 16389;

function v4(ip) {
  var m = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(ip);
  if (!m) return null;
  var o = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  for (var i = 0; i < 4; i++) if (o[i] > 255) return null;
  return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}

function isPublicV4(ip) {
  var n = v4(ip);
  if (n === null) return false;
  for (var i = 0; i < RESERVED_V4.length; i++) {
    var shift = 32 - RESERVED_V4[i][1];
    if (n >>> shift === RESERVED_V4[i][0] >>> shift) return false;
  }
  return true;
}

// undefined: need more bytes; null: no usable server_name; string: the SNI.
function sniFrom(buf) {
  if (buf.length < 5) return undefined;
  if (buf[0] !== 0x16) return null;
  var end = 5 + ((buf[3] << 8) | buf[4]);
  if (buf.length < end) return undefined;
  var p = 5;
  if (buf[p] !== 0x01) return null;
  p += 4 + 2 + 32;
  if (p >= end) return null;
  p += 1 + buf[p];
  if (p + 2 > end) return null;
  p += 2 + ((buf[p] << 8) | buf[p + 1]);
  if (p >= end) return null;
  p += 1 + buf[p];
  if (p + 2 > end) return null;
  var extEnd = Math.min(end, p + 2 + ((buf[p] << 8) | buf[p + 1]));
  p += 2;
  while (p + 4 <= extEnd) {
    var type = (buf[p] << 8) | buf[p + 1];
    var len = (buf[p + 2] << 8) | buf[p + 3];
    p += 4;
    if (type === 0) {
      if (p + 5 > extEnd || buf[p + 2] !== 0) return null;
      var nlen = (buf[p + 3] << 8) | buf[p + 4];
      if (p + 5 + nlen > extEnd) return null;
      var name = "";
      for (var i = p + 5; i < p + 5 + nlen; i++) name += String.fromCharCode(buf[i]);
      return name;
    }
    p += len;
  }
  return null;
}

async function decide(s, sni) {
  try {
    s.variables.egress_open_sni = sni;
    if (!sni || sni.length > 253 || !/^[A-Za-z0-9.-]+$/.test(sni)) return;
    if (v4(sni) !== null) {
      if (isPublicV4(sni)) s.variables.egress_open_target = sni + ":443";
      return;
    }
    var r = await ngx.fetch(DOH_URL + "?type=A&name=" + encodeURIComponent(sni), {
      headers: { accept: "application/dns-json" },
    });
    if (!r.ok) return;
    var j = await r.json();
    if (j.Status !== 0) return;
    var ips = (j.Answer || []).filter(function (a) { return a.type === 1; }).map(function (a) { return a.data; });
    if (ips.length === 0 || !ips.every(isPublicV4)) {
      s.warn("egress-open: refused " + sni + " -> " + JSON.stringify(ips));
      return;
    }
    s.variables.egress_open_target = ips[0] + ":443";
  } catch (e) {
    s.error("egress-open: " + e);
  } finally {
    s.done();
  }
}

function preread(s) {
  var acc = Buffer.alloc(0);
  s.on("upstream", function (data, flags) {
    acc = Buffer.concat([acc, data]);
    var sni = sniFrom(acc);
    if (sni === undefined && !flags.last && acc.length < MAX_HELLO) return;
    s.off("upstream");
    decide(s, sni || "");
  });
}

export default { preread, isPublicV4, sniFrom };
`;
}

/** Build the Corefile that returns the strict nginx IP for allowlist hosts. */
export function renderCorefileStrict(): string {
  // ALL allowlist entries share a SINGLE template block. CoreDNS only
  // honours one `template` per (class, type, zone), so multiple blocks
  // silently overwrite each other — we learned this in prod when only
  // the first host in the list resolved.
  const matchLines = mergeAllowlist(dockerSandboxAllowlist()).map(corednsMatchLineForEntry).join("\n");
  return `# Generated by lastlight from src/sandbox/egress-allowlist.ts.
# All allowlist hosts live in a single \`template IN A\` block (multiple
# template blocks per zone are NOT additive — they shadow each other).
# Queries that don't match any \`match\` regex fall through to the
# catch-all NXDOMAIN at the end.
.:53 {
    template IN A {
${matchLines}
        answer "{{ .Name }} 60 IN A ${NGINX_STRICT_IP}"
    }
    # Catch-all: NXDOMAIN for everything else (including AAAA queries,
    # since nginx-egress only binds 443 on IPv4).
    template IN ANY {
        rcode NXDOMAIN
    }
    errors
    log
}
`;
}

/** Build the Corefile that returns the open nginx IP for ANY hostname (except hard-denies). */
export function renderCorefileOpen(): string {
  // Hard-deny hosts each get their OWN zone block. CoreDNS routes queries
  // to the longest-suffix-matching zone, so `metadata.google.internal:53`
  // catches both the apex and every subdomain before the catch-all `.`
  // zone ever sees them. We do NOT use a multi-`template` layout inside
  // the catch-all zone because CoreDNS only honours one template per
  // (class, type) and prior templates with non-matching `match` clauses
  // silently drop the query — leaving sandboxes with no DNS answer at
  // all (which is exactly what failed in prod the first time explore
  // ran on the open path).
  const hardDenyZones = OPEN_MODE_HARD_DENY.map(
    (host) => `# Hard-deny zone for ${host} (SSRF floor — NXDOMAIN even in unrestricted mode).
${host}:53 {
    template IN ANY {
        rcode NXDOMAIN
    }
    errors
    log
}
`,
  ).join("\n");
  return `# Generated by lastlight. Used by sandbox phases with unrestricted_egress: true.
# Returns nginx-egress-open's IP for every hostname EXCEPT the SSRF hard-denies
# (cloud metadata literals etc).
.:53 {
    # Everything → nginx-egress-open IP. Hard-deny names are intercepted
    # by the per-host zones declared below (longest-suffix zone match).
    template IN A {
        answer "{{ .Name }} 60 IN A ${NGINX_OPEN_IP}"
    }
    # AAAA returns empty (we route only via IPv4).
    template IN AAAA {
        rcode NOERROR
    }
    errors
    log
}

${hardDenyZones}`;
}

/**
 * Write the firewall config files (two nginx confs, the open guard, two
 * Corefiles) under $STATE_DIR/proxy/firewall/. Idempotent.
 * Returns the directory path. Compose mounts this dir, and only this dir,
 * into the coredns + nginx containers read-only.
 */
export function writeEgressFirewallConfigs(stateDir: string): string {
  const dir = join(stateDir, SIDECAR_CONFIG_SUBPATHS.firewall);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "nginx-strict.conf"), renderNginxStrictConf());
  writeFileSync(join(dir, "nginx-open.conf"), renderNginxOpenConf());
  writeFileSync(join(dir, EGRESS_OPEN_GUARD_FILE), renderEgressOpenGuardJs());
  writeFileSync(join(dir, "Corefile.strict"), renderCorefileStrict());
  writeFileSync(join(dir, "Corefile.open"), renderCorefileOpen());
  return dir;
}

/**
 * Parse an OTLP headers string (`key1=val1,key2=val2`, the OTEL spec format
 * used by `OTEL_EXPORTER_OTLP_HEADERS`) into an ordered list of pairs.
 * Malformed segments (no `=`, empty key) are dropped. Values keep any inner
 * `=` so bearer tokens survive intact.
 */
function parseOtlpHeaders(raw: string | undefined): Array<[string, string]> {
  if (!raw) return [];
  const out: Array<[string, string]> = [];
  for (const segment of raw.split(",")) {
    const eq = segment.indexOf("=");
    if (eq <= 0) continue;
    const key = segment.slice(0, eq).trim();
    const value = segment.slice(eq + 1).trim();
    // Reject CR/LF in either part: a real newline in an HTTP header value is
    // header injection on the collector→backend leg, and would also break the
    // YAML scalar. A header carrying a newline is corruption/injection, not a
    // valid OTLP config — drop the pair rather than emit something dangerous.
    if (!key || /[\r\n]/.test(key) || /[\r\n]/.test(value)) continue;
    out.push([key, value]);
  }
  return out;
}

/**
 * YAML double-quoted-scalar escape. Backslash and quote are the cases that
 * appear in tokens/URLs; CR/LF/TAB are escaped too as a hard guarantee that
 * we NEVER emit a syntactically invalid collector config regardless of input
 * (header values are already CR/LF-filtered in parseOtlpHeaders, but a stray
 * control char in any other field must not be able to break the file).
 */
function yamlQuote(s: string): string {
  return `"${s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")}"`;
}

/** OTLP signals the collector pipelines cover, in stable output order. */
const OTLP_SIGNALS = ["traces", "metrics", "logs"] as const;
type OtlpSignal = (typeof OTLP_SIGNALS)[number];

interface SignalBackend {
  /**
   * otlphttp exporter field for this signal's endpoint. The OTEL spec
   * gives the two endpoint forms different path semantics, and the
   * collector's otlphttp exporter mirrors them:
   *   - `endpoint` — a BASE URL; the collector appends `/v1/<signal>`.
   *     Used for the generic `OTEL_EXPORTER_OTLP_ENDPOINT`.
   *   - `<signal>_endpoint` — a FULL URL used verbatim. Used for a
   *     signal-specific `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT`.
   * Picking the right field is what keeps a signal-specific endpoint from
   * getting `/v1/<signal>` wrongly appended.
   */
  endpointField: "endpoint" | `${OtlpSignal}_endpoint`;
  endpoint: string;
  headers: Array<[string, string]>;
}

/**
 * Resolve one signal's backend per the OTEL env precedence: a
 * signal-specific endpoint/headers var wins, otherwise the generic one.
 * Returns null when neither is set — that signal's pipeline then drops to
 * the `debug` exporter instead of being misrouted to another signal's URL.
 */
function resolveSignalBackend(env: NodeJS.ProcessEnv, signal: OtlpSignal): SignalBackend | null {
  const SIG = signal.toUpperCase();
  const specificEndpoint = (env[`OTEL_EXPORTER_OTLP_${SIG}_ENDPOINT`] || "").trim();
  const genericEndpoint = (env.OTEL_EXPORTER_OTLP_ENDPOINT || "").trim();
  if (!specificEndpoint && !genericEndpoint) return null;

  const specificHeaders = (env[`OTEL_EXPORTER_OTLP_${SIG}_HEADERS`] || "").trim();
  const genericHeaders = env.OTEL_EXPORTER_OTLP_HEADERS;
  return specificEndpoint
    ? { endpointField: `${signal}_endpoint`, endpoint: specificEndpoint, headers: parseOtlpHeaders(specificHeaders || genericHeaders) }
    : { endpointField: "endpoint", endpoint: genericEndpoint, headers: parseOtlpHeaders(specificHeaders || genericHeaders) };
}

/**
 * Render the in-network OTEL collector config (docker backend).
 *
 * `opts.active` gates whether the collector forwards anywhere. It MUST track
 * the harness's effective `otel.enabled && otel.forwardToSandbox` — when
 * false, every pipeline is wired to a `debug` exporter (drops data) and NO
 * backend endpoint or credential is emitted, even if `OTEL_EXPORTER_OTLP_*`
 * env vars are present. This is the security floor: the collector listens on
 * a static IP that sandboxes can reach, so if forwarding weren't gated, a
 * sandbox could POST directly to it and exfil to the real backend regardless
 * of the documented `LASTLIGHT_OTEL_ENABLED` / `FORWARD_TO_SANDBOX` opt-outs.
 *
 * When active, the collector re-exports to the REAL backend — the standard
 * `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_HEADERS` plus their
 * per-signal `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` / `_HEADERS` overrides,
 * resolved with the spec's precedence. Each signal gets its own exporter so
 * a split traces/metrics/logs setup is routed correctly rather than all
 * collapsing onto whichever endpoint won a fallback chain. Those credentials
 * live here, in a file on the host mounted read-only into the collector, and
 * are NEVER forwarded into an untrusted sandbox. The sandbox can only
 * influence span *content* sent to the harness's own fixed backend — it
 * cannot redirect where the collector exports, so this adds no SSRF/exfil
 * surface.
 *
 * A signal with no configured endpoint (neither specific nor generic) is
 * likewise wired to `debug` so the collector still boots cleanly and accepts
 * connections — sandboxes simply never send what isn't routed.
 */
/** The largest OTLP request (HTTP body or gRPC message) the collector accepts. */
const OTEL_COLLECTOR_MAX_REQUEST_MIB = 8;

/**
 * The memory the collector may hold before its memory_limiter refuses data.
 * Below the compose service's `mem_limit` (512m), which
 * `tests/sandbox/docker-compose.test.ts` pins.
 */
export const OTEL_COLLECTOR_MEMORY_LIMIT_MIB = 384;

export function renderOtelCollectorConfig(opts: { active: boolean; env?: NodeJS.ProcessEnv }): string {
  const env = opts.env ?? process.env;
  const exporterBlocks: string[] = [];
  const pipelineBlocks: string[] = [];
  let needsDebug = false;

  for (const signal of OTLP_SIGNALS) {
    // When inactive, resolve NO backend — every signal drops to debug and
    // not a single OTEL_* value reaches the generated file.
    const backend = opts.active ? resolveSignalBackend(env, signal) : null;
    let exporterName: string;
    if (!backend) {
      exporterName = "debug";
      needsDebug = true;
    } else {
      exporterName = `otlphttp/${signal}`;
      const headerLines = backend.headers.length
        ? `\n    headers:\n${backend.headers.map(([k, v]) => `      ${yamlQuote(k)}: ${yamlQuote(v)}`).join("\n")}`
        : "";
      exporterBlocks.push(`  ${exporterName}:\n    ${backend.endpointField}: ${yamlQuote(backend.endpoint)}${headerLines}`);
    }
    pipelineBlocks.push(`    ${signal}:\n      receivers: [otlp]\n      processors: [memory_limiter, batch]\n      exporters: [${exporterName}]`);
  }

  if (needsDebug) exporterBlocks.push(`  debug:\n    verbosity: normal`);

  const statusComment = opts.active
    ? `# Sandboxes export OTLP to this collector (reached by its internal IP on
# sandbox-strict or sandbox-open); the collector re-exports to the configured backend over
# proxy-egress. Backend credentials below stay host-side — they are never
# forwarded into a sandbox.`
    : `# Telemetry forwarding is DISABLED (LASTLIGHT_OTEL_ENABLED is off, or
# LASTLIGHT_OTEL_FORWARD_TO_SANDBOX is false). The collector still listens so
# sandboxes don't get connection errors, but every signal drops to a local
# debug exporter — nothing is forwarded to any backend, and no OTEL_* endpoint
# or credential is emitted here. This is the egress floor for the static
# collector IP regardless of any OTEL_* env vars present.`;

  return `# Generated by lastlight at harness boot. DO NOT EDIT BY HAND —
# source of truth is src/sandbox/egress-firewall-config.ts.
#
${statusComment}
# Every sandbox on the host shares this collector, so what one can make it
# hold is bounded: each request's size, the gRPC streams per connection, and
# (memory_limiter, first in every pipeline) the memory it may fill before it
# refuses data. The compose service's mem_limit sits above limit_mib.
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:${OTEL_COLLECTOR_OTLP_HTTP_PORT}
        max_request_body_size: ${OTEL_COLLECTOR_MAX_REQUEST_MIB * 1024 * 1024}
      grpc:
        endpoint: 0.0.0.0:${OTEL_COLLECTOR_OTLP_GRPC_PORT}
        max_recv_msg_size_mib: ${OTEL_COLLECTOR_MAX_REQUEST_MIB}
        max_concurrent_streams: 16

processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: ${OTEL_COLLECTOR_MEMORY_LIMIT_MIB}
    spike_limit_mib: ${Math.floor(OTEL_COLLECTOR_MEMORY_LIMIT_MIB / 4)}
  batch: {}

exporters:
${exporterBlocks.join("\n")}

service:
  pipelines:
${pipelineBlocks.join("\n")}
`;
}

/**
 * Write the in-network collector config to $STATE_DIR/proxy/otel/otel-collector.yaml
 * (its own directory: no other sidecar mounts it).
 * Mode 0600 — it can contain backend auth headers. Called at harness boot
 * (and by the compose `egress-init` one-shot) so the file exists before the
 * `otel-collector` service reads it. `opts.active` gates forwarding — see
 * `renderOtelCollectorConfig`. The harness passes its parsed
 * `otel.enabled && otel.forwardToSandbox`; the env-only callers compute it
 * via `otelForwardActiveFromEnv`.
 */
export function writeOtelCollectorConfig(stateDir: string, opts: { active: boolean; env?: NodeJS.ProcessEnv }): string {
  const dir = join(stateDir, SIDECAR_CONFIG_SUBPATHS.otel);
  mkdirSync(dir, { recursive: true });
  // An earlier version wrote it to the shared proxy/ directory every sidecar mounted.
  rmSync(join(stateDir, "proxy", "otel-collector.yaml"), { force: true });
  const path = join(dir, "otel-collector.yaml");
  // Mode 0600 — it can carry backend auth headers. In the docker deployment
  // the writer (harness/egress-init, gosu'd to `lastlight`) and the collector
  // share UID 10001 (see OTEL_COLLECTOR_UID + the Dockerfile pin), so the
  // collector reads this file as its owner without it being world-readable.
  writeFileSync(path, renderOtelCollectorConfig(opts), { mode: 0o600 });
  return path;
}
