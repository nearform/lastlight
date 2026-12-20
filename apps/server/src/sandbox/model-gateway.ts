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
 * **Per-phase grants.** The gateway listens on both sandbox networks, so any
 * sandbox can reach it. A request is forwarded only when its credential header
 * carries a live gateway token whose grant names the location's scope (the
 * provider prefix, or {@link WEB_SEARCH_SCOPE}). Each phase gets its own token
 * ({@link grantGatewayAccess}) as its placeholder key; the harness adds a
 * provider to the grant when a turn of that phase resolves a model of it, and
 * deletes the grant when the phase ends. The gateway checks the token in njs
 * ({@link renderModelGatewayNjs}) against `proxy/gateway/gateway-tokens/<sha256>` (`/app/data/proxy/gateway-tokens/` in the sidecar), a
 * file holding only an expiry and the scopes — never the token itself.
 * Web-search routes (some of which fetch any URL from the provider's side)
 * exist only on the open network's listener: a strict sandbox has no route to
 * them at all, whatever its grant says.
 *
 * Kept free of imports from `egress-firewall-config.ts`: that module imports the
 * allowlist, which imports this one.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, chmodSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PROVIDERS,
  defaultProviderEnvKey,
  type ProviderEndpoint,
  type ProviderOverride,
  type ProviderOverrides,
} from "lastlight-shared/providers";
import type { SandboxBackend } from "../config/config.js";
import { providerRegistry, type WireEndpoint } from "../config/provider-registry.js";
import { SANDBOX_NETWORKS, SIDECAR_CONFIG_MOUNT, SIDECAR_CONFIG_SUBPATHS, type SandboxEgressMode } from "./sandbox-networks.js";

/**
 * The gateway's fixed address on one sandbox network. It holds one on each
 * (`sandbox-networks.ts`); a sandbox is told the one on its own network.
 */
export function modelGatewayIp(mode: SandboxEgressMode): string {
  return SANDBOX_NETWORKS[mode].modelGatewayIp;
}
export const MODEL_GATEWAY_PORT = 80;
/**
 * The placeholder a gated provider's env var holds when no phase grant applies
 * (detection only: the gateway refuses it). A phase's turns get their grant's
 * token instead ({@link grantGatewayAccess}).
 */
export const MODEL_GATEWAY_KEY_PLACEHOLDER = "lastlight-model-gateway";

/** The scope a grant needs for the web-search routes (open network only). */
export const WEB_SEARCH_SCOPE = "web-search";
/** Directory under `<stateDir>/proxy/gateway/` holding one file per live grant. */
export const GATEWAY_TOKENS_DIR = "gateway-tokens";
/** The token check, written beside the gateway config. */
export const MODEL_GATEWAY_NJS_FILE = "model-gateway.js";
/** Where the gateway container sees its own config directory (`proxy/gateway`). */
const GATEWAY_PROXY_DIR = SIDECAR_CONFIG_MOUNT;
/** A grant outlives no phase by much: revoked at phase end, expired after this. */
export const GATEWAY_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_PREFIX = "llgw_";

/** One phase's access to the gateway. */
export interface GatewayGrant {
  /** What the phase's sandbox sends as its key: `llgw_` + 64 hex. */
  readonly token: string;
  /** Let the token reach `scope` (a provider prefix or {@link WEB_SEARCH_SCOPE}). */
  allow(scope: string): void;
  /** Delete the grant: the token stops working at once. */
  revoke(): void;
}

/** The gateway's own config directory: no other sidecar mounts it. */
function gatewayDir(stateDir: string): string {
  return join(stateDir, SIDECAR_CONFIG_SUBPATHS.gateway);
}

function tokensDir(stateDir: string): string {
  return join(gatewayDir(stateDir), GATEWAY_TOKENS_DIR);
}

/**
 * Remove what an earlier version wrote to the shared `proxy/` directory that
 * every sidecar mounted: the gateway config (keys), its token check and grants.
 */
function removeLegacyGatewayFiles(stateDir: string): void {
  const legacy = join(stateDir, "proxy");
  for (const f of ["model-gateway.conf", MODEL_GATEWAY_NJS_FILE]) rmSync(join(legacy, f), { force: true });
  rmSync(join(legacy, GATEWAY_TOKENS_DIR), { recursive: true, force: true });
}

/**
 * Mint a gateway token for one phase and record its grant (no scopes yet).
 * The record is `<sha256(token)>`, mode 0644 in a 0755 directory so the
 * gateway's unprivileged nginx workers can read it, holding the expiry (ms
 * since epoch) and the space-separated scopes. Rewritten by rename, so the
 * gateway never reads half a file.
 */
export function grantGatewayAccess(stateDir: string, ttlMs = GATEWAY_GRANT_TTL_MS): GatewayGrant {
  const token = TOKEN_PREFIX + randomBytes(32).toString("hex");
  const dir = tokensDir(stateDir);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  const file = join(dir, createHash("sha256").update(token).digest("hex"));
  const expiresAt = Date.now() + ttlMs;
  const scopes = new Set<string>();
  let revoked = false;
  const write = () => {
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, `${expiresAt}\n${[...scopes].join(" ")}\n`, { mode: 0o644 });
    chmodSync(tmp, 0o644);
    renameSync(tmp, file);
  };
  write();
  return {
    token,
    allow(scope) {
      if (revoked || scopes.has(scope)) return;
      if (!/^[A-Za-z0-9._-]+$/.test(scope)) throw new Error(`gateway scope "${scope}" is not a plain name`);
      scopes.add(scope);
      write();
    },
    revoke() {
      revoked = true;
      rmSync(file, { force: true });
    },
  };
}

/** Delete every grant (harness boot: no phase from an earlier process is still running). */
export function clearGatewayTokens(stateDir: string): void {
  rmSync(tokensDir(stateDir), { recursive: true, force: true });
}

/**
 * The njs module the gateway checks each request with: `allowed(r)` is "1"
 * when a credential header (`Authorization: Bearer`, `x-api-key` or
 * `X-Subscription-Token`) holds a token shaped `llgw_<64 hex>` whose grant
 * file exists, has not expired and lists the location's `$gw_scope`.
 * `dir` is the grants directory as the gateway sees it.
 */
export function renderModelGatewayNjs(dir = `${GATEWAY_PROXY_DIR}/${GATEWAY_TOKENS_DIR}/`): string {
  return `// Generated by lastlight. DO NOT EDIT BY HAND. Source: src/sandbox/model-gateway.ts.
var fs = require('fs');
var crypto = require('crypto');
var DIR = ${JSON.stringify(dir)};
var TOKEN = /^${TOKEN_PREFIX}[0-9a-f]{64}$/;

function presented(r) {
  var h = r.headersIn;
  var auth = /^Bearer\\s+(\\S+)$/i.exec(h['Authorization'] || '');
  var candidates = [auth ? auth[1] : '', h['x-api-key'] || '', h['X-Subscription-Token'] || ''];
  for (var i = 0; i < candidates.length; i++) {
    if (TOKEN.test(candidates[i])) return candidates[i];
  }
  return '';
}

function allowed(r) {
  var token = presented(r);
  if (!token) return '0';
  var data;
  try {
    data = fs.readFileSync(DIR + crypto.createHash('sha256').update(token).digest('hex'), 'utf8');
  } catch (e) {
    return '0';
  }
  var lines = data.split('\\n');
  if (!(Number(lines[0]) > Date.now())) return '0';
  var scopes = (lines[1] || '').split(' ');
  return scopes.indexOf(r.variables.gw_scope) >= 0 ? '1' : '0';
}

export default { allowed };
`;
}

/** The in-sandbox base URL for a gateway provider: one path prefix per provider. */
export function modelGatewayBaseUrl(prefix: string, mode: SandboxEgressMode): string {
  return `http://${modelGatewayIp(mode)}/${prefix}`;
}

/** The providers this deployment routes through the gateway. */
export function gatewayEndpoints(): readonly ProviderEndpoint[] {
  return providerRegistry().endpoints.filter((e) => e.sandboxGateway === true);
}

/**
 * Built-in providers whose every catalogued model speaks a dialect the gateway
 * doesn't forward (Google's `generateContent`, Mistral's conversations): pi's
 * catalogue refuses them in {@link gatewayRoutes}. A test pins this list to
 * that catalogue.
 */
export const GATEWAY_UNFORWARDABLE_BUILTINS: ReadonlySet<string> = new Set(["google", "mistral"]);

/** The request families the gateway forwards (see `GATEWAY_PATHS`). */
const GATEWAY_FAMILIES: ReadonlySet<string> = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);

/**
 * The provider overrides with the docker default applied: every provider whose
 * key is set in `env` goes through the gateway (`sandboxGateway: true`) unless
 * the operator set `sandboxGateway` on it explicitly, or turned the default off
 * (`sandbox.modelGateway: false`). Left out, and returned in `direct` (their
 * key then reaches the sandbox's agent process, so the caller warns): a
 * built-in the gateway can't forward, a provider on a non-https URL or a
 * dialect the gateway doesn't speak, one that shares its key variable with a
 * provider that stays direct, and every keyed provider when the default is off
 * or a provider opted out. Every other backend gets `overrides` back.
 */
export function withDefaultSandboxGateway(
  overrides: ProviderOverrides,
  opts: { backend: SandboxBackend; env: NodeJS.ProcessEnv; enabled: boolean },
): { overrides: ProviderOverrides; defaulted: string[]; direct: string[] } {
  if (opts.backend !== "docker") return { overrides, defaulted: [], direct: [] };
  type Candidate = { prefix: string; envKey: string; o: ProviderOverride | undefined; eligible: boolean; explicit?: boolean };
  const candidates: Candidate[] = [];
  for (const spec of PROVIDERS) {
    const o = overrides[spec.prefix];
    const baseUrl = o?.baseUrl ?? spec.baseUrl;
    candidates.push({
      prefix: spec.prefix,
      envKey: o?.envKey ?? spec.envKey,
      o,
      explicit: o?.sandboxGateway,
      eligible: !GATEWAY_UNFORWARDABLE_BUILTINS.has(spec.prefix) && baseUrl.startsWith("https://"),
    });
  }
  for (const [prefix, o] of Object.entries(overrides)) {
    if (PROVIDERS.some((p) => p.prefix === prefix)) continue;
    candidates.push({
      prefix,
      envKey: o.envKey ?? defaultProviderEnvKey(prefix),
      o,
      explicit: o.sandboxGateway,
      eligible: !!o.baseUrl?.startsWith("https://") && GATEWAY_FAMILIES.has(o.api ?? "openai-completions"),
    });
  }
  const keyed = candidates.filter((c) => !!opts.env[c.envKey]);
  const gate = new Set(
    keyed.filter((c) => c.explicit === true || (opts.enabled && c.explicit === undefined && c.eligible)).map((c) => c.prefix),
  );
  // A key variable is either all-gateway or all-direct: a gated provider's
  // variable holds the gateway token in the sandbox, which a direct provider
  // reading the same variable would send to its vendor.
  for (let changed = true; changed; ) {
    changed = false;
    for (const c of keyed) {
      if (!gate.has(c.prefix) || c.explicit === true) continue;
      if (candidates.some((d) => !gate.has(d.prefix) && d.envKey === c.envKey)) {
        gate.delete(c.prefix);
        changed = true;
      }
    }
  }
  const out: Record<string, ProviderOverride> = { ...overrides };
  const defaulted: string[] = [];
  for (const c of keyed) {
    if (!gate.has(c.prefix) || c.explicit === true) continue;
    out[c.prefix] = { ...(c.o ?? {}), sandboxGateway: true };
    defaulted.push(c.prefix);
  }
  const direct = keyed.filter((c) => !gate.has(c.prefix)).map((c) => c.prefix);
  return { overrides: out, defaulted, direct };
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
 * keys: for each key set in `env`, the phase's gateway `token` and the
 * gateway base URL. Only an open-egress phase gets any: the search routes
 * exist only on the open network's listener (some fetch any URL from the
 * provider's side), so a strict phase gets `{}`. `undefined` when the gateway
 * is off, and the caller decides what to hand over directly.
 */
export function webSearchGatewayEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  backend: SandboxBackend,
  mode: SandboxEgressMode,
  token: string = MODEL_GATEWAY_KEY_PLACEHOLDER,
): Record<string, string> | undefined {
  if (!webSearchViaGateway(backend)) return undefined;
  const out: Record<string, string> = {};
  if (mode !== "open") return out;
  for (const api of WEB_SEARCH_GATEWAY_APIS) {
    if (!env[api.envKey]) continue;
    out[api.envKey] = token;
    out[api.baseUrlEnv] = modelGatewayBaseUrl(api.prefix, mode);
  }
  return out;
}

/** The directives that make a location answer only a token granted `scope`. */
function scopeGate(scope: string): string[] {
  return [`set $gw_scope "${scope}";`, `if ($gw_allowed != "1") { return 403; }`];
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
      ...scopeGate(WEB_SEARCH_SCOPE),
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

/** Concurrent connections one sandbox address may hold open to the gateway. */
export const GATEWAY_CONNECTIONS_PER_CLIENT = 64;

/**
 * The gateway's nginx config, or `undefined` when no provider uses the gateway.
 * When it renders, the open network's listener also carries each web-search
 * API whose key is set ({@link WEB_SEARCH_GATEWAY_APIS}); search keys alone
 * never start a gateway. Every forwarding location answers only a request
 * whose token is granted its scope (see the module header).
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
  const providers = gated.map((e) => renderProviderLocations(e, env, gatewayRoutes(e, catalogue).routes)).join("\n");
  return renderGatewayConf(providers, providers + renderWebSearchLocations(env));
}

/**
 * The key-free config for a docker deployment with nothing to carry: both
 * listeners answer 404 to everything. The sidecar always runs, so it needs a
 * config to load.
 */
export function renderModelGatewayStubConf(): string {
  return renderGatewayConf("", "");
}

function renderGatewayConf(strictLocations: string, openLocations: string): string {
  const server = (mode: SandboxEgressMode, locations: string) => `
  server {
    # Only this sandbox network's address: nothing on proxy-egress (the
    # firewalls' outbound network) can reach the keys, and a strict sandbox
    # reaches only the strict listener.
    listen ${modelGatewayIp(mode)}:${MODEL_GATEWAY_PORT};

    # One sandbox can't take every connection the gateway has.
    limit_conn gw_per_client ${GATEWAY_CONNECTIONS_PER_CLIENT};
    client_header_timeout 15s;
    client_body_timeout 60s;
    keepalive_timeout 30s;
    send_timeout 120s;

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

${locations}
    # Anything else: not a model or search call.
    location / {
      return 404;
    }
  }
`;
  return `# Generated by lastlight at harness boot. DO NOT EDIT BY HAND.
# Model gateway: holds provider (and web-search) keys so docker sandboxes never do.
# Source of truth: src/sandbox/model-gateway.ts. Mode 0600 — contains keys.

load_module /usr/lib/nginx/modules/ngx_http_js_module.so;

error_log /dev/stderr warn;
pid /tmp/nginx.pid;
worker_processes auto;
# Each proxied request holds two descriptors; the default soft limit (1024)
# would cap the worker below its connection count.
worker_rlimit_nofile 16384;

events { worker_connections 4096; }

http {
  access_log off;
  server_tokens off;
  client_body_temp_path /tmp/nginx-client-body;
  proxy_temp_path /tmp/nginx-proxy;

  # Runtime resolver (docker's embedded DNS): the upstream is a variable, so
  # nginx resolves it per request instead of pinning one IP at startup.
  resolver 127.0.0.11 valid=30s ipv6=off;

  # Each request's token, checked against the phase grants the harness writes.
  js_import gw from ${GATEWAY_PROXY_DIR}/${MODEL_GATEWAY_NJS_FILE};
  js_set $gw_allowed gw.allowed;

  limit_conn_zone $binary_remote_addr zone=gw_per_client:1m;
  limit_conn_status 429;
${server("strict", strictLocations)}${server("open", openLocations)}}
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
      ...scopeGate(e.prefix),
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
 * Write `<stateDir>/proxy/gateway/model-gateway.conf` (mode 0600: it holds keys) and
 * the token check beside it, and return the config's path. A docker
 * deployment with no gateway provider gets the key-free stub (the sidecar
 * always runs); every other backend gets nothing, and a stale file is removed
 * so a key from an earlier config does not linger on disk. Called at harness
 * boot and by the compose `egress-init`.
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
  const dir = gatewayDir(stateDir);
  const path = join(dir, "model-gateway.conf");
  removeLegacyGatewayFiles(stateDir);
  // Always present: compose mounts it as a volume subpath, which must exist.
  mkdirSync(dir, { recursive: true });
  // Only docker runs use the gateway; elsewhere a key file would be a needless
  // second copy of the key.
  if (backend !== "docker") {
    if (existsSync(path)) rmSync(path, { force: true });
    return undefined;
  }
  const gated = gatewayEndpoints();
  const catalogue = gated.some((e) => !e.custom) ? await loadModelCatalogue() : () => [];
  const conf = renderModelGatewayConf(env, catalogue) ?? renderModelGatewayStubConf();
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
  writeFileSync(join(dir, MODEL_GATEWAY_NJS_FILE), renderModelGatewayNjs(), { mode: 0o644 });
  // `mode` only applies when the file is created, so tighten an existing file
  // BEFORE the key goes into it.
  if (existsSync(path)) chmodSync(path, 0o600);
  writeFileSync(path, conf, { mode: 0o600 });
  return path;
}
