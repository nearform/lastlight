/**
 * The model gateway answers a sandbox only for what its own phase was given:
 * each request must carry the phase's gateway token (its placeholder key), the
 * token names the providers (and web search) the phase may use, and the
 * web-search routes exist only on the open network's listener.
 */
import * as nodeCrypto from "node:crypto";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installProviderOverrides, resetProviderRegistry } from "#src/config/provider-registry.js";
import {
  GATEWAY_TOKENS_DIR,
  WEB_SEARCH_SCOPE,
  clearGatewayTokens,
  grantGatewayAccess,
  modelGatewayIp,
  renderModelGatewayConf,
  renderModelGatewayNjs,
  writeModelGatewayConfig,
} from "#src/sandbox/model-gateway.js";

const REAL_KEY = "sk-test-not-a-real-key";
const ENV = { ACME_API_KEY: REAL_KEY, OTHER_API_KEY: REAL_KEY, TAVILY_API_KEY: "tvly-real", EXA_API_KEY: "exa-real" };

function install() {
  installProviderOverrides({
    acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true },
    other: { baseUrl: "https://other.example/v1", sandboxGateway: true },
  });
}

/** The server block that listens on `ip`. */
function serverFor(conf: string, ip: string): string {
  const servers = conf.split(/\n  server \{/).slice(1);
  const mine = servers.filter((s) => s.includes(`listen ${ip}:80;`));
  expect(mine, `one server listens on ${ip}`).toHaveLength(1);
  return mine[0]!;
}

function locations(server: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of server.matchAll(/location = (\S+) \{([\s\S]*?)\n    \}/g)) out.set(m[1]!, m[2]!);
  return out;
}

describe("model gateway: per-network listeners and per-phase scopes", () => {
  beforeEach(install);
  afterEach(() => resetProviderRegistry());

  it("the strict listener carries no web-search route at all; the open one carries search and fetch", () => {
    const conf = renderModelGatewayConf(ENV)!;
    const strict = locations(serverFor(conf, modelGatewayIp("strict")));
    const open = locations(serverFor(conf, modelGatewayIp("open")));
    expect([...strict.keys()].filter((p) => p.startsWith("/web-search/"))).toEqual([]);
    expect(strict.has("/acme/chat/completions")).toBe(true);
    expect(open.has("/acme/chat/completions")).toBe(true);
    expect(open.has("/web-search/tavily/search")).toBe(true);
    expect(open.has("/web-search/tavily/extract")).toBe(true);
    expect(open.has("/web-search/exa/contents")).toBe(true);
  });

  it("every forwarding location requires a token scoped to it before it adds the real key", () => {
    const conf = renderModelGatewayConf(ENV)!;
    expect(conf).toContain("load_module /usr/lib/nginx/modules/ngx_http_js_module.so;");
    expect(conf).toMatch(/js_import gw from \/app\/data\/proxy\/model-gateway\.js;/);
    expect(conf).toContain("js_set $gw_allowed gw.allowed;");
    let checked = 0;
    for (const ip of [modelGatewayIp("strict"), modelGatewayIp("open")]) {
      for (const [path, body] of locations(serverFor(conf, ip))) {
        const scope = path.startsWith("/web-search/") ? WEB_SEARCH_SCOPE : path.split("/")[1];
        const set = body.indexOf(`set $gw_scope "${scope}";`);
        const gate = body.indexOf('if ($gw_allowed != "1") { return 403; }');
        expect(set, path).toBeGreaterThan(-1);
        expect(gate, path).toBeGreaterThan(set);
        expect(gate, path).toBeLessThan(body.indexOf("proxy_pass"));
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(6);
  });

  it("sizes nginx for every sandbox on the host and caps each client's connections", () => {
    const conf = renderModelGatewayConf(ENV)!;
    expect(conf).toContain("worker_processes auto;");
    const connections = Number(conf.match(/worker_connections (\d+);/)![1]);
    expect(connections).toBeGreaterThanOrEqual(4096);
    expect(Number(conf.match(/worker_rlimit_nofile (\d+);/)![1])).toBeGreaterThanOrEqual(2 * connections);
    expect(conf).toContain("limit_conn_zone $binary_remote_addr zone=gw_per_client:");
    expect(conf).toContain("limit_conn_status 429;");
    for (const ip of [modelGatewayIp("strict"), modelGatewayIp("open")]) {
      const server = serverFor(conf, ip);
      expect(server).toMatch(/limit_conn gw_per_client \d+;/);
      expect(server).toMatch(/client_header_timeout \d+s;/);
      expect(server).toMatch(/client_body_timeout \d+s;/);
    }
  });

  it("writer: a key-free stub that answers 404 when no provider uses the gateway (the sidecar always runs)", async () => {
    resetProviderRegistry();
    const stateDir = mkdtempSync(join(tmpdir(), "ll-gw-stub-"));
    const path = (await writeModelGatewayConfig(stateDir, ENV, "docker"))!;
    const conf = readFileSync(path, "utf8");
    expect(conf).not.toContain(REAL_KEY);
    expect(conf).not.toContain("tvly-real");
    expect(conf).not.toMatch(/location = /);
    expect(conf).toMatch(/location \/ \{\s*return 404;\s*\}/);
  });

  it("writer: puts the token check script beside the config", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ll-gw-njs-"));
    await writeModelGatewayConfig(stateDir, ENV, "docker");
    expect(readFileSync(join(stateDir, "proxy", "gateway", "model-gateway.js"), "utf8")).toBe(renderModelGatewayNjs());
  });
});

describe("gateway grants", () => {
  const hash = (t: string) => createHash("sha256").update(t).digest("hex");

  it("mints an unguessable token and records only its hash, its expiry and its scopes", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ll-gw-grant-"));
    const a = grantGatewayAccess(stateDir);
    const b = grantGatewayAccess(stateDir);
    expect(a.token).toMatch(/^llgw_[0-9a-f]{64}$/);
    expect(a.token).not.toBe(b.token);
    a.allow("acme");
    a.allow(WEB_SEARCH_SCOPE);
    a.allow("acme");
    const dir = join(stateDir, "proxy", "gateway", GATEWAY_TOKENS_DIR);
    const file = join(dir, hash(a.token));
    const [expiry, scopes] = readFileSync(file, "utf8").split("\n");
    expect(Number(expiry)).toBeGreaterThan(Date.now());
    expect(scopes!.split(" ").sort()).toEqual(["acme", WEB_SEARCH_SCOPE].sort());
    expect(readFileSync(file, "utf8")).not.toContain(a.token);
    // The gateway's nginx workers run as another user: readable, not writable.
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    a.revoke();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dir, hash(b.token)))).toBe(true);
    clearGatewayTokens(stateDir);
    expect(existsSync(join(dir, hash(b.token)))).toBe(false);
  });
});

describe("gateway token check (njs)", () => {
  let dir: string;
  let allowed: (r: unknown) => string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ll-gw-njs-run-"));
    // Run the generated njs module in Node: the same fs/crypto calls exist in both.
    const src = renderModelGatewayNjs(`${dir}/`).replace(/export default ([^;]+);/, "return $1;");
    const mod = new Function("require", src)((m: string) => (m === "fs" ? nodeFs : nodeCrypto));
    allowed = mod.allowed;
  });

  const grantFile = (token: string, scopes: string[], expiry = Date.now() + 60_000) =>
    nodeFs.writeFileSync(join(dir, createHash("sha256").update(token).digest("hex")), `${expiry}\n${scopes.join(" ")}\n`);
  const req = (scope: string, headers: Record<string, string>) => ({ headersIn: headers, variables: { gw_scope: scope } });
  const TOKEN = `llgw_${"a1".repeat(32)}`;

  it("allows a live token for a scope it holds, in any of the credential headers", () => {
    grantFile(TOKEN, ["acme", WEB_SEARCH_SCOPE]);
    expect(allowed(req("acme", { Authorization: `Bearer ${TOKEN}` }))).toBe("1");
    expect(allowed(req("acme", { "x-api-key": TOKEN }))).toBe("1");
    expect(allowed(req(WEB_SEARCH_SCOPE, { "X-Subscription-Token": TOKEN }))).toBe("1");
  });

  it("refuses another provider's scope, an expired or unknown token, and anything not shaped like a token", () => {
    grantFile(TOKEN, ["acme"]);
    expect(allowed(req("other", { Authorization: `Bearer ${TOKEN}` }))).toBe("0");
    expect(allowed(req(WEB_SEARCH_SCOPE, { Authorization: `Bearer ${TOKEN}` }))).toBe("0");
    expect(allowed(req("acme", { Authorization: `Bearer llgw_${"b2".repeat(32)}` }))).toBe("0");
    expect(allowed(req("acme", {}))).toBe("0");
    expect(allowed(req("acme", { Authorization: "Bearer lastlight-model-gateway" }))).toBe("0");
    expect(allowed(req("acme", { "x-api-key": "../../model-gateway.conf" }))).toBe("0");
    const old = `llgw_${"c3".repeat(32)}`;
    grantFile(old, ["acme"], Date.now() - 1);
    expect(allowed(req("acme", { "x-api-key": old }))).toBe("0");
  });
});
