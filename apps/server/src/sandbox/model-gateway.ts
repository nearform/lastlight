/**
 * The model gateway (docker backend only).
 *
 * A provider with `sandboxGateway: true` (built-in or custom) never hands its
 * key to a docker sandbox. The sandbox gets a placeholder key and a base URL on
 * the gateway sidecar (`model-gateway`, on both sandbox networks); the
 * gateway strips whatever credential the client sent, adds the real key and a
 * custom provider's literal headers, and forwards over HTTPS. The real key
 * lives only in the server's env and in the gateway's mode-0600 config.
 *
 * pi moves EVERY model of a provider onto the gateway URL (a provider-level
 * `baseUrl` replaces each model's), but a built-in's models do not share one
 * upstream: pi's catalogue gives each its own base URL and request family
 * (`opencode` alone has four). Each family appends different paths, so the
 * gateway routes by path back to that family's upstream — see
 * {@link gatewayRoutes}.
 *
 * Kept free of imports from `egress-firewall-config.ts`: that module imports the
 * allowlist, which imports this one.
 */
import { existsSync, mkdirSync, rmSync, chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderEndpoint } from "lastlight-shared/providers";
import type { SandboxBackend } from "../config/config.js";
import { providerRegistry, type WireEndpoint } from "../config/provider-registry.js";
import { SANDBOX_NETWORKS, type SandboxEgressMode } from "./sandbox-networks.js";

/**
 * The gateway's fixed address on one sandbox network. It holds one on each
 * (`sandbox-networks.ts`); a sandbox is told the one on its own network.
 */
export function modelGatewayIp(mode: SandboxEgressMode): string {
  return SANDBOX_NETWORKS[mode].modelGatewayIp;
}
export const MODEL_GATEWAY_PORT = 80;
/** What the sandbox holds instead of the key. The gateway overwrites it. */
export const MODEL_GATEWAY_KEY_PLACEHOLDER = "lastlight-model-gateway";

/** The in-sandbox base URL for a gateway provider: one path prefix per provider. */
export function modelGatewayBaseUrl(prefix: string, mode: SandboxEgressMode): string {
  return `http://${modelGatewayIp(mode)}/${prefix}`;
}

/** The providers this deployment routes through the gateway. */
export function gatewayEndpoints(): readonly ProviderEndpoint[] {
  return providerRegistry().endpoints.filter((e) => e.sandboxGateway === true);
}

/**
 * Swap a gateway provider's key and base URL for the placeholder and the
 * gateway URL, for docker runs. Pure: returns new objects. Every other backend
 * gets its inputs back, since gondolin and none make the model call host-side
 * and smol/kubernetes refuse `sandboxGateway` at config load.
 *
 * The placeholder is set even when the key is absent from `env`, so pi always
 * has a key to send and the gateway always has one to replace. `mode` is the
 * phase's egress mode: it picks the network the sandbox joins, and so which of
 * the gateway's two addresses the sandbox can reach.
 */
export function applyModelGateway(
  env: Record<string, string>,
  wire: Record<string, WireEndpoint> | undefined,
  backend: SandboxBackend,
  mode: SandboxEgressMode = "strict",
): { env: Record<string, string>; wire: Record<string, WireEndpoint> | undefined } {
  const gated = backend === "docker" ? gatewayEndpoints() : [];
  if (gated.length === 0) return { env, wire };
  const outEnv = { ...env };
  const outWire: Record<string, WireEndpoint> = { ...(wire ?? {}) };
  for (const e of gated) {
    outEnv[e.envKey] = MODEL_GATEWAY_KEY_PLACEHOLDER;
    const current = outWire[e.prefix];
    if (!current) continue;
    outWire[e.prefix] = {
      ...current,
      baseUrl: modelGatewayBaseUrl(e.prefix, mode),
      // pi turns Anthropic message threads on only for a URL naming
      // api.anthropic.com, because some proxies drop the request's `thread`
      // field. The gateway forwards the body untouched, so keep them on where
      // its upstream is still Anthropic's own API.
      ...(e.prefix === "anthropic" && !e.custom && !e.baseUrlOverridden ? { messageThreads: true } : {}),
    };
  }
  return { env: outEnv, wire: outWire };
}

/**
 * The web-search APIs the gateway also carries (agentic-pi's `web_search` /
 * `web_fetch` providers). When the gateway is on, a web-search step's sandbox
 * gets the placeholder under each key's env var and a base URL on the gateway
 * under the provider's base-URL var (both read by agentic-pi); the gateway
 * strips every credential header the client sent and adds the real key in the
 * API's own header. Only the paths agentic-pi calls are forwarded.
 *
 * `prefix` is the location prefix on the gateway; it has a `/`, which a
 * provider prefix may not, so it can't collide with a model provider's.
 */
export interface WebSearchGatewayApi {
  readonly envKey: string;
  readonly baseUrlEnv: string;
  readonly prefix: string;
  /** Upstream origin + base path (no trailing slash). */
  readonly upstream: string;
  /** Paths agentic-pi appends to its base URL. */
  readonly paths: readonly string[];
  /** The header the real key goes in, and its value for `key`. */
  readonly authHeader: string;
  readonly authValue: (key: string) => string;
}

export const WEB_SEARCH_GATEWAY_APIS: readonly WebSearchGatewayApi[] = [
  {
    envKey: "TAVILY_API_KEY",
    baseUrlEnv: "TAVILY_API_BASE_URL",
    prefix: "web-search/tavily",
    upstream: "https://api.tavily.com",
    paths: ["search", "extract"],
    authHeader: "Authorization",
    authValue: (key) => `Bearer ${key}`,
  },
  {
    envKey: "BRAVE_SEARCH_API_KEY",
    baseUrlEnv: "BRAVE_SEARCH_API_BASE_URL",
    prefix: "web-search/brave",
    upstream: "https://api.search.brave.com/res/v1",
    paths: ["web/search"],
    authHeader: "X-Subscription-Token",
    authValue: (key) => key,
  },
  {
    envKey: "EXA_API_KEY",
    baseUrlEnv: "EXA_API_BASE_URL",
    prefix: "web-search/exa",
    upstream: "https://api.exa.ai",
    paths: ["search", "contents"],
    authHeader: "x-api-key",
    authValue: (key) => key,
  },
];

/** Every credential header a search API reads; the gateway clears the ones it doesn't set. */
const WEB_SEARCH_AUTH_HEADERS = ["Authorization", "x-api-key", "X-Subscription-Token"] as const;

/**
 * True when web-search keys go through the gateway: the docker backend with at
 * least one `sandboxGateway` provider (the gateway exists only then).
 */
export function webSearchViaGateway(backend: SandboxBackend): boolean {
  return backend === "docker" && gatewayEndpoints().length > 0;
}

/**
 * The sandbox env for a web-search step when the gateway carries the search
 * keys: for each key set in `env`, the placeholder and the gateway base URL on
 * the phase's own network. `undefined` when the gateway is off, and the caller
 * keeps handing the keys over directly.
 */
export function webSearchGatewayEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  backend: SandboxBackend,
  mode: SandboxEgressMode,
): Record<string, string> | undefined {
  if (!webSearchViaGateway(backend)) return undefined;
  const out: Record<string, string> = {};
  for (const api of WEB_SEARCH_GATEWAY_APIS) {
    if (!env[api.envKey]) continue;
    out[api.envKey] = MODEL_GATEWAY_KEY_PLACEHOLDER;
    out[api.baseUrlEnv] = modelGatewayBaseUrl(api.prefix, mode);
  }
  return out;
}

function renderWebSearchLocations(env: NodeJS.ProcessEnv): string {
  const blocks: string[] = [];
  for (const api of WEB_SEARCH_GATEWAY_APIS) {
    const key = env[api.envKey];
    if (!key) continue;
    assertNginxSafe(key, api.envKey);
    const url = new URL(api.upstream);
    const basePath = url.pathname.replace(/\/+$/, "");
    const directives = [
      `set $upstream "https://${url.host}";`,
      `proxy_set_header Host "${url.host}";`,
      `proxy_set_header Connection "";`,
      `proxy_ssl_name "${url.hostname}";`,
      ...WEB_SEARCH_AUTH_HEADERS.filter((h) => h !== api.authHeader).map((h) => `proxy_set_header ${h} "";`),
      `proxy_set_header ${api.authHeader} "${api.authValue(key)}";`,
    ];
    for (const path of api.paths) {
      blocks.push(`    location = /${api.prefix}/${path} {
${directives.map((d) => `      ${d}`).join("\n")}
      proxy_pass $upstream${basePath}/${path}$is_args$args;
    }
`);
    }
  }
  return blocks.join("\n");
}

/**
 * The request families the gateway forwards, and the paths each appends to its
 * `baseUrl` — so the only paths it forwards. The OpenAI client posts
 * `chat/completions` or `responses`; the Anthropic SDK posts `/v1/messages`
 * onto a bare base URL (it adds the `/v1` itself). `models` is the cheap
 * listing the deploy health check reads.
 *
 * Not here: Google's `generateContent` and Mistral's conversations dialects.
 * A gated provider whose models need one of those is refused at boot, or
 * warned about when only some of its models do (see {@link gatewayRoutes}).
 */
const GATEWAY_PATHS = {
  "openai-completions": ["chat/completions", "models"],
  "openai-responses": ["responses", "models"],
  "anthropic-messages": ["v1/messages", "v1/models"],
} as const satisfies Record<string, readonly string[]>;

export type GatewayApi = keyof typeof GATEWAY_PATHS;

function isGatewayApi(api: string): api is GatewayApi {
  return Object.hasOwn(GATEWAY_PATHS, api);
}

/** The slice of a pi catalogue model the gateway reads. */
export interface CatalogueModel {
  readonly api: string;
  readonly baseUrl: string;
}

/** pi's built-in models for a provider prefix (`[]` for one pi doesn't know). */
export type ModelCatalogue = (prefix: string) => readonly CatalogueModel[];

/** pi's own catalogue. Loaded on demand: it is only needed when a built-in is gated. */
export async function loadModelCatalogue(): Promise<ModelCatalogue> {
  const { getBuiltinModels } = await import("@earendil-works/pi-ai/providers/all");
  const lookup = getBuiltinModels as unknown as (p: string) => readonly CatalogueModel[];
  return (prefix) => {
    try {
      return lookup(prefix) ?? [];
    } catch {
      return [];
    }
  };
}

/** One request family of a gateway provider, and where the gateway sends it. */
export interface GatewayRoute {
  readonly api: GatewayApi;
  readonly upstream: string;
}

/** Request families a gated provider's models use that the gateway can't forward. */
export interface SkippedFamily {
  readonly api: string;
  readonly models: number;
}

/**
 * Where the gateway sends each request family of `e`.
 *
 * - **custom provider** — its one `api`, to its `baseUrl`.
 * - **built-in whose `baseUrl` this deployment moved** — pi sends every model
 *   to that URL, so every family pi uses for the provider goes there.
 * - **built-in left on its vendor** — each family to the base URL pi's
 *   catalogue gives its models. The registry's own family is added when the
 *   catalogue lacks it, at the registry's URL: it is the shape agentic-pi
 *   falls back to for a model id the catalogue doesn't know yet.
 *
 * Families the gateway can't forward are returned in `skipped` (the caller
 * warns); a provider left with no forwardable family at all throws.
 */
export function gatewayRoutes(
  e: ProviderEndpoint,
  catalogue: ModelCatalogue,
): { routes: GatewayRoute[]; skipped: SkippedFamily[] } {
  const models = e.custom ? [] : catalogue(e.prefix);
  const moved = e.custom || e.baseUrlOverridden === true;
  const byApi = new Map<string, { upstream: string; models: number }>();
  for (const m of models) {
    const upstream = moved ? e.baseUrl : m.baseUrl.replace(/\/+$/, "");
    const seen = byApi.get(m.api);
    if (seen && seen.upstream !== upstream) {
      throw new Error(
        `providers.${e.prefix}.sandboxGateway: pi sends ${e.prefix}'s ${m.api} models to more than one ` +
          `base URL, so the model gateway can't tell their requests apart`,
      );
    }
    byApi.set(m.api, { upstream, models: (seen?.models ?? 0) + 1 });
  }
  // Every catalogued model in a dialect the gateway can't forward: each run on
  // this provider would fail at the gateway, so refuse rather than warn.
  const forwardable = [...byApi.keys()].some(isGatewayApi);
  if (models.length > 0 && !forwardable) byApi.delete(e.api);
  else if (!byApi.has(e.api)) byApi.set(e.api, { upstream: e.baseUrl, models: 0 });

  const routes: GatewayRoute[] = [];
  const skipped: SkippedFamily[] = [];
  for (const [api, { upstream, models: count }] of byApi) {
    if (isGatewayApi(api)) routes.push({ api, upstream });
    else skipped.push({ api, models: count });
  }
  if (routes.length === 0) {
    throw new Error(
      `providers.${e.prefix}.sandboxGateway: pi calls ${e.prefix} over ${skipped.map((f) => f.api).join(", ")}, ` +
        `which the model gateway doesn't forward (it forwards ${Object.keys(GATEWAY_PATHS).join(", ")})`,
    );
  }
  return { routes, skipped };
}

/**
 * What a value inside a double-quoted nginx string may contain: printable
 * ASCII without whitespace, minus the characters nginx would read as syntax
 * or as a variable (`"`, `\`, `$`, `;`, `{`, `}`).
 */
const NGINX_SAFE_VALUE = /^[\x21-\x7e]+$/;
const NGINX_SPECIAL = /["\\$;{}]/;
/**
 * What a literal header value may contain: printable ASCII plus space and tab,
 * without `$` (nginx would expand it as a variable). `"` and `\` are escaped by
 * {@link nginxHeaderValue}; `;`, `{` and `}` are plain characters inside quotes.
 */
const HEADER_VALUE_SAFE = /^[\t\x20-\x7e]*$/;
const URL_PATH_SAFE = /^[A-Za-z0-9._~/%-]*$/;
const PREFIX_SAFE = /^[A-Za-z0-9._-]+$/;
/** A header name nginx reads as one plain token (no `#` comment, no quote). */
const HEADER_NAME_SAFE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
/** Headers the gateway itself owns: overriding them corrupts every request. */
const RESERVED_HEADERS = new Set([
  "host", "content-length", "transfer-encoding", "connection", "keep-alive", "upgrade",
  "te", "trailer", "proxy-connection", "proxy-authorization", "authorization", "x-api-key",
]);

/** A header value as the body of a double-quoted nginx string. */
function nginxHeaderValue(value: string, what: string): string {
  if (!HEADER_VALUE_SAFE.test(value) || value.includes("$")) {
    throw new Error(
      `${what}: the model gateway can't carry this value — it must be printable ASCII (spaces and tabs ` +
        `allowed) without "$"`,
    );
  }
  return value.replace(/[\\"]/g, (c) => `\\${c}`);
}

/** Never echoes `value`: the key must not reach a log or an error. */
function assertNginxSafe(value: string, what: string): void {
  if (!NGINX_SAFE_VALUE.test(value) || NGINX_SPECIAL.test(value)) {
    throw new Error(
      `${what}: the model gateway can't carry this value — it must be printable ASCII without ` +
        `whitespace, quotes, backslashes, "$", ";", "{" or "}"`,
    );
  }
}

/**
 * The gateway's nginx config, or `undefined` when no provider uses the gateway.
 * When it renders, it also carries each web-search API whose key is set
 * ({@link WEB_SEARCH_GATEWAY_APIS}); search keys alone never start a gateway.
 * Throws (naming the env var or header, never echoing a value) when a gateway
 * provider's key is missing or a key/header value can't be written safely,
 * which fails the boot instead of starting a gateway that can't authenticate.
 */
export function renderModelGatewayConf(
  env: NodeJS.ProcessEnv = process.env,
  catalogue: ModelCatalogue = () => [],
): string | undefined {
  const gated = gatewayEndpoints();
  if (gated.length === 0) return undefined;
  const servers =
    gated.map((e) => renderProviderLocations(e, env, gatewayRoutes(e, catalogue).routes)).join("\n") +
    renderWebSearchLocations(env);
  return `# Generated by lastlight at harness boot. DO NOT EDIT BY HAND.
# Model gateway: holds provider (and web-search) keys so docker sandboxes never do.
# Source of truth: src/sandbox/model-gateway.ts. Mode 0600 — contains keys.

error_log /dev/stderr warn;
pid /tmp/nginx.pid;

events { worker_connections 256; }

http {
  access_log off;
  server_tokens off;
  client_body_temp_path /tmp/nginx-client-body;
  proxy_temp_path /tmp/nginx-proxy;

  # Runtime resolver (docker's embedded DNS): the upstream is a variable, so
  # nginx resolves it per request instead of pinning one IP at startup.
  resolver 127.0.0.11 valid=30s ipv6=off;

  server {
    # Only the two sandbox-network addresses: nothing on proxy-egress (the
    # firewalls' outbound network) can reach the keys.
    listen ${modelGatewayIp("strict")}:${MODEL_GATEWAY_PORT};
    listen ${modelGatewayIp("open")}:${MODEL_GATEWAY_PORT};

    # Agent runs send big contexts and stream long generations.
    client_max_body_size 64m;
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
    proxy_connect_timeout 10s;
    proxy_http_version 1.1;

    proxy_ssl_server_name on;
    proxy_ssl_verify on;
    proxy_ssl_verify_depth 3;
    proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;

${servers}
    # Anything else: not a model or search call.
    location / {
      return 404;
    }
  }
}
`;
}

function renderProviderLocations(e: ProviderEndpoint, env: NodeJS.ProcessEnv, routes: GatewayRoute[]): string {
  if (!PREFIX_SAFE.test(e.prefix)) {
    throw new Error(`providers.${e.prefix}: the model gateway needs a prefix of letters, digits, ".", "_" or "-"`);
  }
  const key = env[e.envKey];
  if (!key) {
    throw new Error(
      `${e.envKey} is not set: providers.${e.prefix} uses the model gateway, which needs the key to add it`,
    );
  }
  assertNginxSafe(key, e.envKey);
  const headers = Object.entries(e.headers ?? {}).map(([name, value]) => {
    if (!HEADER_NAME_SAFE.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) {
      throw new Error(
        `providers.${e.prefix}.headers.${name}: the model gateway only sends header names of letters, ` +
          `digits and "-", and sets Host, Content-Length, Connection and the credential headers itself`,
      );
    }
    return `proxy_set_header ${name} "${nginxHeaderValue(value, `providers.${e.prefix}.headers.${name}`)}";`;
  });
  // Two families can share a path (`models`, on both OpenAI shapes): the first
  // route keeps it. Only the listing can collide; the model calls can't.
  const rendered = new Set<string>();
  const blocks: string[] = [];
  for (const route of routes) {
    const url = upstreamUrl(e.prefix, route.upstream);
    const basePath = url.pathname.replace(/\/+$/, "");
    const auth =
      route.api === "anthropic-messages"
        ? [`proxy_set_header x-api-key "${key}";`, `proxy_set_header Authorization "";`]
        : [`proxy_set_header Authorization "Bearer ${key}";`, `proxy_set_header x-api-key "";`];
    const directives = [
      `set $upstream "https://${url.host}";`,
      `proxy_set_header Host "${url.host}";`,
      // Here, not at server level: any proxy_set_header in a location replaces
      // every inherited one.
      `proxy_set_header Connection "";`,
      `proxy_ssl_name "${url.hostname}";`,
      ...auth,
      ...headers,
    ];
    for (const path of GATEWAY_PATHS[route.api]) {
      if (rendered.has(path)) continue;
      rendered.add(path);
      blocks.push(`    location = /${e.prefix}/${path} {
${directives.map((d) => `      ${d}`).join("\n")}
      proxy_pass $upstream${basePath}/${path}$is_args$args;
    }
`);
    }
  }
  return blocks.join("\n");
}

/** Parse and vet one upstream base URL. Never echoes it: userinfo or a query may hold a credential. */
function upstreamUrl(prefix: string, raw: string): URL {
  const url = new URL(raw);
  // The real key goes on every forwarded request: never over plain http. The
  // registry refuses this at config load; this guards the renderer itself.
  if (url.protocol !== "https:") {
    throw new Error(`providers.${prefix}.baseUrl: the model gateway only forwards to https:// upstreams`);
  }
  // The gateway forwards to origin + path only; refuse what it would drop.
  if (url.search || url.hash || url.username || url.password) {
    throw new Error(
      `providers.${prefix}.baseUrl: the model gateway can't forward a query string, fragment or ` +
        `user:password; put credentials in the key env var or in headers`,
    );
  }
  if (!URL_PATH_SAFE.test(url.pathname.replace(/\/+$/, ""))) {
    throw new Error(`providers.${prefix}.baseUrl: the model gateway can't forward this path`);
  }
  return url;
}

/**
 * Write `<stateDir>/proxy/model-gateway.conf` (mode 0600: it holds keys) and
 * return its path; or, when no provider uses the gateway, remove a stale file
 * so a key from an earlier config does not linger on disk, and return
 * `undefined` — also on every backend but docker. Called at harness boot and
 * by the compose `egress-init`.
 *
 * Async only to load pi's model catalogue, which a gated built-in needs and
 * which is ESM-only. `onWarn` hears about the models of a gated provider that
 * the gateway can't forward (they would 404 there).
 */
export async function writeModelGatewayConfig(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
  backend: SandboxBackend = "docker",
  onWarn: (msg: string, fields: Record<string, unknown>) => void = () => undefined,
): Promise<string | undefined> {
  const dir = join(stateDir, "proxy");
  const path = join(dir, "model-gateway.conf");
  // Only docker runs use the gateway; elsewhere a key file would be a needless
  // second copy of the key.
  const gated = backend === "docker" ? gatewayEndpoints() : [];
  const catalogue = gated.some((e) => !e.custom) ? await loadModelCatalogue() : () => [];
  const conf = backend === "docker" ? renderModelGatewayConf(env, catalogue) : undefined;
  if (conf === undefined) {
    if (existsSync(path)) rmSync(path, { force: true });
    return undefined;
  }
  for (const e of gated) {
    for (const family of gatewayRoutes(e, catalogue).skipped) {
      onWarn("Some models of a gateway provider can't go through the model gateway", {
        provider: e.prefix,
        api: family.api,
        models: family.models,
        reason: "the gateway doesn't forward this request family; a docker run on one of these models fails",
      });
    }
  }
  mkdirSync(dir, { recursive: true });
  // `mode` only applies when the file is created, so tighten an existing file
  // BEFORE the key goes into it.
  if (existsSync(path)) chmodSync(path, 0o600);
  writeFileSync(path, conf, { mode: 0o600 });
  return path;
}
