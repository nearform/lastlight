/**
 * The model gateway (docker backend): the sandbox gets a placeholder key and
 * the gateway's URL for a `sandboxGateway` provider; the real key stays with
 * the gateway sidecar.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installProviderOverrides, providerEndpointOverrides, resetProviderRegistry } from "#src/config/provider-registry.js";
import {
  applyModelGateway,
  gatewayEndpoints,
  gatewayRoutes,
  loadModelCatalogue,
  type ModelCatalogue,
  MODEL_GATEWAY_KEY_PLACEHOLDER,
  modelGatewayBaseUrl,
  renderModelGatewayConf,
  webSearchGatewayEnv,
  writeModelGatewayConfig,
} from "#src/sandbox/model-gateway.js";

const REAL_KEY = "sk-test-not-a-real-key";

function wireFor(extra: Record<string, unknown> = {}) {
  return {
    acme: {
      baseUrl: "https://gw.example/v1",
      api: "openai-completions",
      apiKeyEnv: "ACME_API_KEY",
      headers: { "x-cmd-zdr": "1" },
      ...extra,
    },
  };
}

describe("model gateway", () => {
  beforeEach(() => {
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
  });
  afterEach(() => resetProviderRegistry());

  it("exposes the gateway URL per provider prefix", () => {
    expect(modelGatewayBaseUrl("acme", "strict")).toBe("http://172.30.1.40/acme");
    expect(modelGatewayBaseUrl("acme", "open")).toBe("http://172.30.2.40/acme");
    expect(MODEL_GATEWAY_KEY_PLACEHOLDER).toBe("lastlight-model-gateway");
    expect(gatewayEndpoints().map((e) => e.prefix)).toEqual(["acme"]);
  });

  it("docker: the real key is replaced by the placeholder and the URL points at the gateway", () => {
    const { env, wire } = applyModelGateway({ ACME_API_KEY: REAL_KEY, GITHUB_TOKEN: "t" }, wireFor(), "docker");
    expect(env.ACME_API_KEY).toBe("lastlight-model-gateway");
    expect(env.GITHUB_TOKEN).toBe("t");
    expect(wire!.acme.baseUrl).toBe("http://172.30.1.40/acme");
    expect(applyModelGateway({}, wireFor(), "docker", "open").wire!.acme.baseUrl).toBe("http://172.30.2.40/acme");
    expect(wire!.acme.headers).toEqual({ "x-cmd-zdr": "1" });
    expect(JSON.stringify({ env, wire })).not.toContain(REAL_KEY);
  });

  it("docker: sets the placeholder even when the key was absent from env", () => {
    const { env } = applyModelGateway({}, wireFor(), "docker");
    expect(env.ACME_API_KEY).toBe("lastlight-model-gateway");
  });

  it("gondolin/none: unchanged (the model call is host-side)", () => {
    for (const backend of ["gondolin", "none"] as const) {
      const inEnv = { ACME_API_KEY: REAL_KEY };
      const inWire = wireFor();
      const { env, wire } = applyModelGateway(inEnv, inWire, backend);
      expect(env.ACME_API_KEY).toBe(REAL_KEY);
      expect(wire!.acme.baseUrl).toBe("https://gw.example/v1");
    }
  });

  it("a provider without sandboxGateway keeps its real key and URL", () => {
    resetProviderRegistry();
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1" } });
    const { env, wire } = applyModelGateway({ ACME_API_KEY: REAL_KEY }, wireFor(), "docker");
    expect(env.ACME_API_KEY).toBe(REAL_KEY);
    expect(wire!.acme.baseUrl).toBe("https://gw.example/v1");
  });

  it("does not mutate its inputs", () => {
    const inEnv = { ACME_API_KEY: REAL_KEY };
    const inWire = wireFor();
    applyModelGateway(inEnv, inWire, "docker");
    expect(inEnv.ACME_API_KEY).toBe(REAL_KEY);
    expect(inWire.acme.baseUrl).toBe("https://gw.example/v1");
  });
});

describe("model gateway nginx config", () => {
  const env = { ACME_API_KEY: REAL_KEY };
  const install = (extra: Record<string, unknown> = {}) =>
    installProviderOverrides({
      acme: {
        baseUrl: "https://gw.example/provider/v1",
        sandboxGateway: true,
        headers: { "x-cmd-zdr": "1" },
        ...extra,
      },
    });
  afterEach(() => resetProviderRegistry());

  it("forwards only the allowed paths, everything else 404", () => {
    install();
    const conf = renderModelGatewayConf(env)!;
    expect(conf).toContain("location = /acme/chat/completions {");
    expect(conf).toContain("/provider/v1/chat/completions$is_args$args;");
    expect(conf).toContain("location = /acme/models {");
    expect(conf).toContain("/provider/v1/models$is_args$args;");
    // openai-completions never needs the anthropic paths
    expect(conf).not.toContain("location = /acme/v1/messages");
    expect(conf).toMatch(/location \/ \{\s*return 404;\s*\}/);
    // Two paths, rendered once on each network's listener.
    expect(conf.match(/location = /g)).toHaveLength(4);
  });

  it("anthropic-messages: forwards the paths the Anthropic SDK appends (v1/messages, v1/models)", () => {
    install({ api: "anthropic-messages", baseUrl: "https://gw.example/provider" });
    const conf = renderModelGatewayConf(env)!;
    expect(conf).toContain("location = /acme/v1/messages {");
    expect(conf).toContain("/provider/v1/messages$is_args$args;");
    expect(conf).toContain("location = /acme/v1/models {");
    expect(conf).not.toContain("location = /acme/chat/completions");
  });

  it("replaces the client credential with the real one (openai-completions)", () => {
    install();
    const conf = renderModelGatewayConf(env)!;
    expect(conf).toContain(`proxy_set_header Authorization "Bearer ${REAL_KEY}";`);
    expect(conf).toContain('proxy_set_header x-api-key "";');
  });

  it("replaces the client credential with the real one (anthropic-messages)", () => {
    install({ api: "anthropic-messages", baseUrl: "https://gw.example/provider" });
    const conf = renderModelGatewayConf(env)!;
    expect(conf).toContain(`proxy_set_header x-api-key "${REAL_KEY}";`);
    expect(conf).toContain('proxy_set_header Authorization "";');
  });

  it("adds the provider's literal headers", () => {
    install();
    expect(renderModelGatewayConf(env)).toContain('proxy_set_header x-cmd-zdr "1";');
  });

  it("streams, allows big bodies, long reads, verified TLS", () => {
    install();
    const conf = renderModelGatewayConf(env)!;
    for (const line of [
      "proxy_buffering off;",
      "proxy_request_buffering off;",
      "client_max_body_size 64m;",
      "proxy_read_timeout 600s;",
      "proxy_send_timeout 600s;",
      "proxy_ssl_server_name on;",
      'proxy_ssl_name "gw.example";',
      "proxy_ssl_verify on;",
      "proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;",
      "proxy_http_version 1.1;",
      'proxy_set_header Host "gw.example";',
      "resolver 127.0.0.11 valid=30s ipv6=off;",
      "access_log off;",
    ]) {
      expect(conf).toContain(line);
    }
    expect(conf).toContain('set $upstream "https://gw.example";');
  });

  it('clears Connection in every forwarding location (a location-level proxy_set_header drops the server-level ones)', () => {
    install();
    const conf = renderModelGatewayConf(env)!;
    const blocks = conf.split("location = ").slice(1).map((b) => b.slice(0, b.indexOf("proxy_pass")));
    expect(blocks).toHaveLength(4);
    for (const block of blocks) expect(block).toContain('proxy_set_header Connection "";');
    // not left at server level, where nginx would ignore it
    expect(conf.match(/proxy_set_header Connection "";/g)).toHaveLength(blocks.length);
  });

  it("refuses a baseUrl with a query string, userinfo or fragment, without echoing it", () => {
    for (const baseUrl of [
      "https://gw.example/v1?tenant=secret-q",
      "https://user:secret-p@gw.example/v1",
      "https://secret-u@gw.example/v1",
      "https://gw.example/v1#secret-f",
    ]) {
      resetProviderRegistry();
      install({ baseUrl });
      let message = "";
      try {
        renderModelGatewayConf(env);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/providers\.acme\.baseUrl/);
      expect(message).not.toContain("secret");
    }
  });

  it("keeps a non-default upstream port", () => {
    install({ baseUrl: "https://gw.example:8443/v1" });
    const conf = renderModelGatewayConf(env)!;
    expect(conf).toContain('set $upstream "https://gw.example:8443";');
    expect(conf).toContain('proxy_set_header Host "gw.example:8443";');
    expect(conf).toContain('proxy_ssl_name "gw.example";');
  });

  it("listens on port 80 of its two sandbox-network addresses only (not on proxy-egress)", () => {
    install();
    const listens = renderModelGatewayConf(env)!.match(/^\s*listen .*$/gm)!;
    expect(listens.map((l) => l.trim())).toEqual(["listen 172.30.1.40:80;", "listen 172.30.2.40:80;"]);
  });

  it("throws, naming the env var, when the key is missing or empty", () => {
    install();
    expect(() => renderModelGatewayConf({})).toThrow(/ACME_API_KEY/);
    expect(() => renderModelGatewayConf({ ACME_API_KEY: "" })).toThrow(/ACME_API_KEY/);
  });

  it("throws on a key value nginx would interpret, naming the var and never echoing the value", () => {
    install();
    for (const bad of ['a"b', "a\\b", "a$b", "a;b", "a{b", "a}b", "a b", "a\nb", "a\tb", "caf\u00e9"]) {
      const value = `sk-secret-${bad}`;
      let message = "";
      try {
        renderModelGatewayConf({ ACME_API_KEY: value });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/ACME_API_KEY/);
      expect(message).not.toContain("sk-secret");
    }
  });

  it("carries any header value the registry accepts, escaping quotes and backslashes", () => {
    // Every one of these passes config load, so none may fail the boot.
    const cases: [string, string][] = [
      ["Last Light", "Last Light"],
      ["a\tb", "a\tb"],
      ["a;b{c}", "a;b{c}"],
      ['say "hi"', 'say \\"hi\\"'],
      ["a\\b", "a\\\\b"],
    ];
    for (const [value, rendered] of cases) {
      resetProviderRegistry();
      install({ headers: { "x-title": value } });
      expect(renderModelGatewayConf(env), value).toContain(`proxy_set_header x-title "${rendered}";`);
    }
  });

  it("refuses a non-ASCII header value at config load, naming the header", () => {
    expect(() => install({ headers: { "x-title": "caf\u00e9" } })).toThrow(/providers\.acme\.headers\.x-title/);
  });

  it("refuses a plain-http upstream at config load, even where http is otherwise allowed", () => {
    expect(() => install({ baseUrl: "http://127.0.0.1:8080/v1" })).toThrow(/providers\.acme\.baseUrl must be https/);
    expect(() =>
      installProviderOverrides(
        { acme: { baseUrl: "http://gw.example/v1", sandboxGateway: true } },
        { allowInsecure: true },
      ),
    ).toThrow(/providers\.acme\.baseUrl must be https/);
    // A provider without the gateway keeps the existing http rules.
    expect(() =>
      installProviderOverrides({ acme: { baseUrl: "http://127.0.0.1:8080/v1" } }),
    ).not.toThrow();
  });

  it("renders nothing without a gateway provider", () => {
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1" } });
    expect(renderModelGatewayConf(env)).toBeUndefined();
  });

  it("writer: 0600 file in <stateDir>/proxy/gateway", async () => {
    install();
    const stateDir = mkdtempSync(join(tmpdir(), "ll-gw-"));
    const path = (await writeModelGatewayConfig(stateDir, env))!;
    expect(path).toBe(join(stateDir, "proxy", "gateway", "model-gateway.conf"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("writer: tightens an existing file's mode to 0600", async () => {
    install();
    const stateDir = mkdtempSync(join(tmpdir(), "ll-gw-"));
    mkdirSync(join(stateDir, "proxy", "gateway"), { recursive: true });
    writeFileSync(join(stateDir, "proxy", "gateway", "model-gateway.conf"), "old", { mode: 0o644 });
    const path = (await writeModelGatewayConfig(stateDir, env))!;
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("writer: writes no key file on a backend that never uses the gateway, and removes a stale one", async () => {
    install();
    const stateDir = mkdtempSync(join(tmpdir(), "ll-gw-"));
    const path = (await writeModelGatewayConfig(stateDir, env, "docker"))!;
    for (const backend of ["gondolin", "none"] as const) {
      expect(await writeModelGatewayConfig(stateDir, env, backend)).toBeUndefined();
      expect(existsSync(path)).toBe(false);
    }
  });

  it("writer: replaces a config holding a key with the key-free stub when no provider uses the gateway", async () => {
    install();
    const stateDir = mkdtempSync(join(tmpdir(), "ll-gw-"));
    const path = (await writeModelGatewayConfig(stateDir, env))!;
    resetProviderRegistry();
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1" } });
    expect(await writeModelGatewayConfig(stateDir, env)).toBe(path);
    expect(readFileSync(path, "utf8")).not.toContain(REAL_KEY);
  });

  it("throws on a header name nginx would misread or that would corrupt the request", () => {
    for (const bad of ["#x", "'x", "Host", "content-length", "Transfer-Encoding", "Connection", "x_flag"]) {
      resetProviderRegistry();
      install({ headers: { [bad]: "1" } });
      expect(() => renderModelGatewayConf(env), bad).toThrow(/providers\.acme\.headers\./);
    }
  });
});

describe("model gateway: shared key env var", () => {
  afterEach(() => resetProviderRegistry());

  it("refuses a gateway provider whose envKey another provider uses directly", () => {
    // The placeholder would replace that provider's real key in the sandbox
    // too, and its runs would 401 against the vendor with no boot error.
    expect(() =>
      installProviderOverrides({
        myproxy: { baseUrl: "https://gw.example/v1", envKey: "ANTHROPIC_API_KEY", sandboxGateway: true },
      }),
    ).toThrow(/providers\.myproxy\.envKey ANTHROPIC_API_KEY is also used by anthropic/);
  });

  it("allows two gateway providers to share a key", () => {
    expect(() =>
      installProviderOverrides({
        a: { baseUrl: "https://gw.example/a/v1", envKey: "GW_KEY", sandboxGateway: true },
        b: { baseUrl: "https://gw.example/b/v1", envKey: "GW_KEY", sandboxGateway: true },
      }),
    ).not.toThrow();
  });
});

describe("model gateway: built-in providers", () => {
  const env = { ANTHROPIC_API_KEY: REAL_KEY, OPENAI_API_KEY: REAL_KEY, OPENCODE_API_KEY: REAL_KEY };
  const fake =
    (models: Record<string, Array<{ api: string; baseUrl: string }>>): ModelCatalogue =>
    (prefix) =>
      models[prefix] ?? [];
  const gated = (prefix: string) => gatewayEndpoints().find((e) => e.prefix === prefix)!;
  afterEach(() => resetProviderRegistry());

  it("sends each family to the upstream pi's catalogue gives it, not the registry's URL", () => {
    installProviderOverrides({ anthropic: { sandboxGateway: true } });
    const catalogue = fake({ anthropic: [{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }] });
    expect(gatewayRoutes(gated("anthropic"), catalogue).routes).toEqual([
      { api: "anthropic-messages", upstream: "https://api.anthropic.com" },
    ]);
    const conf = renderModelGatewayConf(env, catalogue)!;
    // The registry says …/v1; pi's SDK adds /v1 itself, so the upstream must be bare.
    expect(conf).toContain("location = /anthropic/v1/messages {");
    expect(conf).toContain("proxy_pass $upstream/v1/messages$is_args$args;");
    expect(conf).not.toContain("/v1/v1/messages");
    expect(conf).toContain(`proxy_set_header x-api-key "${REAL_KEY}";`);
  });

  it("forwards the Responses API (openai's GPT models) with a bearer key", () => {
    installProviderOverrides({ openai: { sandboxGateway: true } });
    const catalogue = fake({ openai: [{ api: "openai-responses", baseUrl: "https://api.openai.com/v1" }] });
    const conf = renderModelGatewayConf(env, catalogue)!;
    expect(conf).toContain("location = /openai/responses {");
    expect(conf).toContain("proxy_pass $upstream/v1/responses$is_args$args;");
    expect(conf).toContain(`proxy_set_header Authorization "Bearer ${REAL_KEY}";`);
    // The registry's own family stays reachable for a model id pi doesn't know yet.
    expect(conf).toContain("location = /openai/chat/completions {");
  });

  it("routes a multi-dialect provider by path, each family to its own upstream and credential header", () => {
    installProviderOverrides({ opencode: { sandboxGateway: true } });
    const catalogue = fake({
      opencode: [
        { api: "anthropic-messages", baseUrl: "https://opencode.ai/inference/anthropic" },
        { api: "openai-completions", baseUrl: "https://opencode.ai/inference/openai/v1" },
        { api: "openai-responses", baseUrl: "https://opencode.ai/inference/openai/v1" },
      ],
    });
    const conf = renderModelGatewayConf(env, catalogue)!;
    expect(conf).toContain("proxy_pass $upstream/inference/anthropic/v1/messages$is_args$args;");
    expect(conf).toContain("proxy_pass $upstream/inference/openai/v1/chat/completions$is_args$args;");
    expect(conf).toContain("proxy_pass $upstream/inference/openai/v1/responses$is_args$args;");
    // `models` is on both OpenAI shapes: rendered once (nginx refuses a duplicate location).
    expect(conf.match(/location = \/opencode\/models \{/g)).toHaveLength(2); // once per listener
    const messages = conf.slice(conf.indexOf("location = /opencode/v1/messages"));
    expect(messages.slice(0, messages.indexOf("proxy_pass"))).toContain(`x-api-key "${REAL_KEY}"`);
  });

  it("reports families it can't forward, and refuses a provider with none it can", () => {
    installProviderOverrides({ opencode: { sandboxGateway: true }, google: { sandboxGateway: true } });
    const catalogue = fake({
      opencode: [
        { api: "openai-completions", baseUrl: "https://opencode.ai/inference/openai/v1" },
        { api: "google-generative-ai", baseUrl: "https://opencode.ai/inference/google/v1beta" },
        { api: "google-generative-ai", baseUrl: "https://opencode.ai/inference/google/v1beta" },
      ],
      google: [{ api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" }],
    });
    expect(gatewayRoutes(gated("opencode"), catalogue).skipped).toEqual([{ api: "google-generative-ai", models: 2 }]);
    // Every google model is in a dialect the gateway can't forward: refused, naming it.
    expect(() => gatewayRoutes(gated("google"), catalogue)).toThrow(
      /providers\.google\.sandboxGateway: pi calls google over google-generative-ai, which the model gateway doesn't forward/,
    );
  });

  it("refuses a family pi sends to two different upstreams (the gateway couldn't tell them apart)", () => {
    installProviderOverrides({ openai: { sandboxGateway: true } });
    const catalogue = fake({
      openai: [
        { api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
        { api: "openai-responses", baseUrl: "https://eu.api.openai.com/v1" },
      ],
    });
    expect(() => renderModelGatewayConf(env, catalogue)).toThrow(/more than one base URL/);
  });

  it("keeps Anthropic message threads on only where the upstream is Anthropic's own API", () => {
    const wire = (overrides: Parameters<typeof installProviderOverrides>[0]) => {
      installProviderOverrides(overrides);
      return applyModelGateway({}, providerEndpointOverrides(), "docker").wire!;
    };
    expect(wire({ anthropic: { sandboxGateway: true } }).anthropic.messageThreads).toBe(true);
    // Moved to some other endpoint: we can't vouch for it, so pi's own rule applies.
    expect(wire({ anthropic: { baseUrl: "https://gw.internal/a", sandboxGateway: true } }).anthropic).not.toHaveProperty(
      "messageThreads",
    );
    expect(wire({ opencode: { sandboxGateway: true } }).opencode).not.toHaveProperty("messageThreads");
  });

  it("a built-in the deployment moved: every family goes to the moved URL", () => {
    installProviderOverrides({ openai: { baseUrl: "https://gw.internal/openai", sandboxGateway: true } });
    const catalogue = fake({ openai: [{ api: "openai-responses", baseUrl: "https://api.openai.com/v1" }] });
    const conf = renderModelGatewayConf(env, catalogue)!;
    expect(conf).toContain('set $upstream "https://gw.internal";');
    expect(conf).toContain("proxy_pass $upstream/openai/responses$is_args$args;");
    expect(conf).not.toContain("api.openai.com");
  });

  it("pi's real catalogue: the upstreams our deployments rely on", async () => {
    installProviderOverrides({
      anthropic: { sandboxGateway: true },
      openai: { sandboxGateway: true },
      opencode: { sandboxGateway: true },
    });
    const catalogue = await loadModelCatalogue();
    const routes = (p: string) => Object.fromEntries(gatewayRoutes(gated(p), catalogue).routes.map((r) => [r.api, r.upstream]));
    expect(routes("anthropic")["anthropic-messages"]).toBe("https://api.anthropic.com");
    expect(routes("openai")["openai-responses"]).toBe("https://api.openai.com/v1");
    expect(routes("opencode")).toMatchObject({
      "anthropic-messages": "https://opencode.ai/inference/anthropic",
      "openai-responses": "https://opencode.ai/inference/openai/v1",
    });
  });

  it("writer: loads pi's catalogue for a gated built-in and warns about families it skips", async () => {
    installProviderOverrides({ opencode: { sandboxGateway: true } });
    const stateDir = mkdtempSync(join(tmpdir(), "ll-gw-builtin-"));
    const warnings: Array<Record<string, unknown>> = [];
    const path = (await writeModelGatewayConfig(stateDir, env, "docker", (_m, f) => warnings.push(f)))!;
    expect(existsSync(path)).toBe(true);
    expect(warnings).toEqual([expect.objectContaining({ provider: "opencode", api: "google-generative-ai" })]);
  });
});

describe("model gateway: web-search upstreams", () => {
  const SEARCH = { TAVILY_API_KEY: "tvly-real", BRAVE_SEARCH_API_KEY: "brave-real", EXA_API_KEY: "exa-real" };
  beforeEach(() => installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } }));
  afterEach(() => resetProviderRegistry());

  /** The body of `location = <path> { … }`. */
  function block(conf: string, path: string): string {
    const start = conf.indexOf(`location = ${path} {`);
    expect(start, `no location for ${path}`).toBeGreaterThan(-1);
    return conf.slice(start, conf.indexOf("proxy_pass", start) + 200);
  }

  it("renders each search API's paths with its own auth header swapped in", () => {
    const conf = renderModelGatewayConf({ ACME_API_KEY: REAL_KEY, ...SEARCH })!;
    for (const p of ["/web-search/tavily/search", "/web-search/tavily/extract"]) {
      const b = block(conf, p);
      expect(b).toContain('proxy_set_header Authorization "Bearer tvly-real";');
      expect(b).toContain('proxy_set_header x-api-key "";');
      expect(b).toContain('proxy_set_header X-Subscription-Token "";');
      expect(b).toContain('proxy_set_header Host "api.tavily.com";');
      expect(b).toContain(`proxy_pass $upstream/${p.split("/").pop()}$is_args$args;`);
    }
    const brave = block(conf, "/web-search/brave/web/search");
    expect(brave).toContain('proxy_set_header X-Subscription-Token "brave-real";');
    expect(brave).toContain('proxy_set_header Authorization "";');
    expect(brave).toContain('set $upstream "https://api.search.brave.com";');
    expect(brave).toContain("proxy_pass $upstream/res/v1/web/search$is_args$args;");
    for (const p of ["/web-search/exa/search", "/web-search/exa/contents"]) {
      const b = block(conf, p);
      expect(b).toContain('proxy_set_header x-api-key "exa-real";');
      expect(b).toContain('proxy_set_header Authorization "";');
      expect(b).toContain('proxy_set_header Host "api.exa.ai";');
    }
  });

  it("renders only the search APIs whose key is set", () => {
    const conf = renderModelGatewayConf({ ACME_API_KEY: REAL_KEY, TAVILY_API_KEY: "tvly-real" })!;
    expect(conf).toContain("location = /web-search/tavily/search {");
    expect(conf).not.toContain("/web-search/brave/");
    expect(conf).not.toContain("/web-search/exa/");
  });

  it("renders nothing without a gateway provider: search keys alone do not start the gateway", () => {
    resetProviderRegistry();
    expect(renderModelGatewayConf(SEARCH)).toBeUndefined();
  });

  it("refuses a search key nginx can't carry, naming the variable and not the value", () => {
    expect(() => renderModelGatewayConf({ ACME_API_KEY: REAL_KEY, EXA_API_KEY: 'bad"key' })).toThrow(/EXA_API_KEY/);
    expect(() => renderModelGatewayConf({ ACME_API_KEY: REAL_KEY, EXA_API_KEY: 'bad"key' })).not.toThrow(/bad"key/);
  });

  it("webSearchGatewayEnv: the phase token and open-listener base URLs, for an open phase only, only with the gateway on docker", () => {
    const token = `llgw_${"0".repeat(64)}`;
    expect(webSearchGatewayEnv(SEARCH, "docker", "open", token)).toEqual({
      TAVILY_API_KEY: token,
      TAVILY_API_BASE_URL: "http://172.30.2.40/web-search/tavily",
      BRAVE_SEARCH_API_KEY: token,
      BRAVE_SEARCH_API_BASE_URL: "http://172.30.2.40/web-search/brave",
      EXA_API_KEY: token,
      EXA_API_BASE_URL: "http://172.30.2.40/web-search/exa",
    });
    // The strict listener has no search route: a strict phase gets nothing.
    expect(webSearchGatewayEnv(SEARCH, "docker", "strict", token)).toEqual({});
    expect(webSearchGatewayEnv({ EXA_API_KEY: "x" }, "docker", "open")).toEqual({
      EXA_API_KEY: MODEL_GATEWAY_KEY_PLACEHOLDER,
      EXA_API_BASE_URL: "http://172.30.2.40/web-search/exa",
    });
    expect(webSearchGatewayEnv(SEARCH, "kubernetes", "strict")).toBeUndefined();
    resetProviderRegistry();
    expect(webSearchGatewayEnv(SEARCH, "docker", "strict")).toBeUndefined();
  });
});
