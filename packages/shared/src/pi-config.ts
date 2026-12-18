/**
 * The operator's `pi:` block: configuration of the pi coding agent that runs
 * every agent turn.
 *
 * ```yaml
 * pi:
 *   trustProject: false            # the checkout's own .pi/ (below)
 *   codemode: { enabled: false, mode: on, inlineBudget: 0, models: true }
 *   toolSearch: false
 *   settings: {}                   # pi settings, allowlisted (PI_ALLOWED_SETTINGS)
 *   mcp:
 *     servers:
 *       docs: { command: docs-mcp, args: [--stdio], env: { DOCS_KEY: "${DOCS_KEY}" } }
 *       sentry: { url: https://mcp.sentry.dev/mcp, oauth: {} }
 *   extensions: [my-tools]         # instance/pi/extensions/<name>.ts or <name>/index.ts
 *   workflows:
 *     pr-review: { codemode: { enabled: true }, mcp: { servers: [sentry] } }
 * ```
 *
 * Two files in the overlay are the BASE this block is laid over:
 * `instance/pi/settings.json` under `pi.settings` (deep-merged, config.yaml
 * wins) and `instance/pi/mcp.json` (`{ "mcpServers": {…} }`) under
 * `pi.mcp.servers` (merged by name, a config.yaml entry replacing the file's
 * whole). Core reads them and passes them in: this module stays PURE — no fs,
 * no runtime config — because the CLI validates the overlay offline and may
 * never gain an edge to core.
 *
 * **Secrets never sit in config.** A value in a server's `env` / `headers` /
 * `oauth.clientSecret` may reference `${VAR}`, which the harness resolves per
 * turn from its own env (`instance/secrets/.env`) and hands the turn through
 * the credential channel. pi's `!command` interpolation is refused, as is a
 * bare `$NAME` (agentic-pi resolves only `${NAME}`; `$$` is a literal `$`), a
 * `${VAR}` naming a model / web-search credential, and a credential-looking
 * header, env value or URL parameter written in literally.
 *
 * `trustProject` decides whether a run loads the CHECKOUT's own pi config —
 * `.pi/settings.json`, `.pi/extensions/*.ts`, `.pi/mcp.json`, `.pi/SYSTEM.md`,
 * project skills. That config is code and prompt: an extension runs in the
 * agent process beside the turn's model key and GitHub token, and `SYSTEM.md`
 * replaces the system prompt. And the checkout is whatever branch the run is
 * on — a PR head under review included — so trusting it means trusting
 * everyone who can push a branch. Off by default; an organisation whose repos
 * are all private and whose contributors are all its own may turn it on, for
 * every repo or for a list. **A fork PR is never trusted**, whatever this says.
 *
 * Operator-only, every key: a repo's `.lastlight/` can never set `pi` (it would
 * be a repo vouching for itself), and an overlay's `pi/` is never a repo asset
 * layer.
 */

import { OAUTH_PROVIDERS, PROVIDER_ENV_KEYS } from "./providers.js";

/** `false`, `true`, or the repos (`owner/repo`, or `owner/*`) whose checkouts are trusted. */
export type PiTrustProject = boolean | string[];

export type PiCodemodeMode = "on" | "only";

export interface PiCodemodeConfig {
  enabled: boolean;
  mode?: PiCodemodeMode;
  inlineBudget?: number;
  models?: boolean;
}

export type PiMcpExposure = "codemode" | "codemode-deferred" | "deferred" | "direct" | "hidden";

/** The harness-side OAuth client settings of an HTTP server. The harness signs in; a turn only ever sees an access token. */
export interface PiMcpOAuthConfig {
  clientId?: string;
  /** A `${VAR}` reference; resolved host-side by the OAuth module, never handed to a turn. */
  clientSecret?: string;
  scope?: string;
  authServerMetadataUrl?: string;
  clientName?: string;
}

/**
 * One MCP server, in pi's own `McpServerConfig` shape (stdio: command / args /
 * env / cwd; http: url / headers) plus the harness's `oauth` block. Exactly one
 * of `command` / `url`.
 */
export interface PiMcpServerConfig {
  type?: "stdio" | "http" | "streamable-http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  oauth?: PiMcpOAuthConfig;
  description?: string;
  exposure?: PiMcpExposure;
  toolExposure?: Record<string, PiMcpExposure>;
  timeout?: number;
  enabled?: boolean;
  protocol?: string;
}

/** A `pi.workflows.<name>` override. `mcp.servers` names the servers this workflow gets (opt-in: none unless listed); `extensions` replaces the global set. */
export interface PiWorkflowConfig {
  codemode?: Partial<PiCodemodeConfig>;
  toolSearch?: boolean;
  settings?: Record<string, unknown>;
  mcp?: { servers: string[] };
  extensions?: string[];
}

export interface PiConfig {
  trustProject: PiTrustProject;
  /** `enabled` unset = the operator said nothing; an explicit `false` reaches the turn (it keeps codemode out). */
  codemode: Partial<PiCodemodeConfig>;
  toolSearch: boolean;
  settings: Record<string, unknown>;
  mcp: { servers: Record<string, PiMcpServerConfig> };
  /** Extension NAMES; each is a file the overlay ships (`instance/pi/extensions/`). */
  extensions: string[];
  workflows: Record<string, PiWorkflowConfig>;
}

/**
 * What the harness tells agentic-pi beyond the model and prompt — agentic-pi's
 * `PiRunConfig`, mirrored here because shared can't import agentic-pi.
 */
export interface PiRunConfig {
  settings?: Record<string, unknown>;
  codemode?: PiCodemodeConfig;
  toolSearch?: boolean;
  /** pi's McpServerConfig shape, no `oauth` key; `${VAR}` in env / headers resolves from the turn's env. */
  mcpServers?: Record<string, Record<string, unknown>>;
  /** Absolute paths of staged extension files/dirs (NAMES in {@link ResolvedPiConfig.run}; core maps them). */
  extensionPaths?: string[];
}

/** A workflow's pi config, resolved at dispatch and frozen into the run. Holds no secret. */
export interface ResolvedPiConfig {
  /** No secrets; `extensionPaths` holds extension NAMES — core maps each to its staged path per turn. */
  run: PiRunConfig;
  /** Every `${VAR}` the run's servers reference (env + headers), resolved per turn from the harness env. */
  envVars: string[];
  /** Servers whose bearer token the harness supplies per turn (`LASTLIGHT_MCP_TOKEN_<NAME>`). */
  oauthServers: string[];
  /**
   * Each OAuth server's client settings, frozen with the run so the turn signs
   * in with what dispatch saw. Holds no secret: `clientSecret` is a `${VAR}`.
   */
  oauth: Record<string, PiMcpOAuthConfig>;
  /** Hosts the run's HTTP servers live on (the sandbox talks to them; the auth server is the harness's). Not validated here. */
  hosts: string[];
}

/** Options for {@link parsePiConfig} that come from the rest of the config. */
export interface PiParseOptions {
  /**
   * Env names a `${VAR}` may not reference beyond the built-in provider,
   * OAuth and web-search credentials — the deployment's custom provider keys
   * (`providers.<prefix>.envKey`), which only the rest of the config knows.
   */
  reservedEnvVars?: Iterable<string>;
}

/** The overlay's `pi/` files, as core read them. */
export interface PiConfigFiles {
  /** Parsed `instance/pi/settings.json`. */
  settings?: unknown;
  /** Parsed `instance/pi/mcp.json`. */
  mcp?: unknown;
  /** The extension names the overlay ships (`pi/extensions/<name>.ts` or `<name>/index.ts`). */
  extensionNames?: Iterable<string>;
}

/**
 * Credential env vars a `${VAR}` may not name: every model credential the
 * registry knows (API keys and the OAuth tokens the sandbox reads) and the
 * web-search keys. A server's env / headers ride the same per-turn channel as
 * the turn's model credential, so naming one would either override it (a
 * gateway placeholder replaced by the real key) or hand it to an MCP server.
 */
export const PI_CREDENTIAL_ENV_VARS: readonly string[] = [
  ...PROVIDER_ENV_KEYS,
  ...OAUTH_PROVIDERS.flatMap((p) => (p.sandboxEnvVar ? [p.sandboxEnvVar] : [])),
  "TAVILY_API_KEY",
  "BRAVE_SEARCH_API_KEY",
  "EXA_API_KEY",
];

/**
 * The pi settings (top-level keys of pi 1.10 `docs/settings.md`) an operator
 * may set in `pi.settings`, `pi/settings.json` and `pi.workflows.<name>.settings`
 * — the ones that only tune how the agent behaves. Everything else is refused
 * at load, naming the path: a denylist let through settings that run commands
 * (`shellPath`, `shellCommandPrefix`, `npmCommand`, `selfUpdateCommand`,
 * `externalEditor`), redirect traffic or files (`httpProxy`, `sessionDir`),
 * load resources the harness never staged (`packages`, `extensions`, `skills`,
 * `prompts`, `themes` — extensions go in `pi.extensions`, skills in the
 * overlay's `skills/`), or override what the harness decides per turn (model,
 * thinking level, `defaultTools`, project trust). Nested keys under an allowed
 * key are pi's own (`retry.provider.timeoutMs`, …) and pass as-is.
 */
export const PI_ALLOWED_SETTINGS: Readonly<Record<string, string>> = {
  // Agent- and provider-level retry of transient failures (counts, delays, timeouts).
  retry: "retry of transient model failures",
  // When the context is summarised and how much recent history it keeps.
  compaction: "automatic context compaction thresholds",
  // Token reserve for summarising branch history.
  branchSummary: "branch-summary token reserve",
  // Token budget per thinking level; the level itself stays the harness's choice.
  thinkingBudgets: "token budget per thinking level",
  // How the codemode tool presents tools (`mode`, `inlineBudget`); on/off is `pi.codemode`.
  codemode: "how the codemode tool presents tools",
  // Wire transport for providers that support several; the endpoint is unchanged.
  transport: "provider transport (sse / websocket)",
  // Network timeouts for provider calls.
  httpIdleTimeoutMs: "HTTP idle timeout for provider calls",
  websocketConnectTimeoutMs: "WebSocket connect timeout for provider calls",
  // How queued steering / follow-up messages reach the model.
  steeringMode: "delivery of queued steering messages",
  followUpMode: "delivery of queued follow-up messages",
  // Whether images are resized or kept from the model.
  images: "image resizing / blocking before a model call",
};

const REPO_PATTERN_RE = /^[A-Za-z0-9_.-]+\/(?:\*|[A-Za-z0-9_.-]+)$/;
const NAME_RE = /^[A-Za-z0-9_-]+$/;
const VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
/** Env prefixes a `${VAR}` may not name: the harness's own credentials and channels. */
const RESERVED_VAR_PREFIXES = ["LASTLIGHT_", "GITHUB_", "GIT_", "AGENTIC_PI_"];
/** The env var a turn's OAuth bearer token for `server` travels in. */
export const MCP_TOKEN_ENV_PREFIX = "LASTLIGHT_MCP_TOKEN_";

const PI_KEYS = new Set(["trustProject", "codemode", "toolSearch", "settings", "mcp", "extensions", "workflows"]);
const CODEMODE_KEYS = new Set(["enabled", "mode", "inlineBudget", "models"]);
const WORKFLOW_KEYS = new Set(["codemode", "toolSearch", "settings", "mcp", "extensions"]);
const SERVER_KEYS = new Set([
  "type", "command", "args", "env", "cwd", "url", "headers", "oauth",
  "description", "exposure", "toolExposure", "timeout", "enabled", "protocol",
]);
const OAUTH_KEYS = new Set(["clientId", "clientSecret", "scope", "authServerMetadataUrl", "clientName"]);
const EXPOSURES = new Set<PiMcpExposure>(["codemode", "codemode-deferred", "deferred", "direct", "hidden"]);
/** A header whose value is a credential (and so must be a `${VAR}`). */
const CREDENTIAL_HEADER_RE = /^(?:proxy-)?authorization$|cookie|(?:^|[-_])(?:token|key|secret|password|api-?key)$/i;
/** An env var whose value is a credential. */
const CREDENTIAL_ENV_RE = /(?:^|_)(?:KEY|TOKEN|SECRET)$|PASSWORD/i;
/** A URL query parameter that carries a credential, by any part of its name. */
const CREDENTIAL_PARAM_PARTS = new Set([
  "token", "key", "apikey", "secret", "password", "passwd", "pwd", "auth", "sig", "signature", "credential", "credentials", "session",
]);

export function defaultPiConfig(): PiConfig {
  return {
    trustProject: false,
    codemode: {},
    toolSearch: false,
    settings: {},
    mcp: { servers: {} },
    extensions: [],
    workflows: {},
  };
}

/** `LASTLIGHT_MCP_TOKEN_<NAME>`: the server name upper-cased, `-` → `_`. */
export function mcpTokenEnvName(server: string): string {
  return `${MCP_TOKEN_ENV_PREFIX}${server.toUpperCase().replace(/-/g, "_")}`;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const invalid = (path: string, why: string) => new Error(`Invalid config: ${path} ${why}`);

function assertKnownKeys(block: Record<string, unknown>, known: Set<string>, path: string): void {
  for (const key of Object.keys(block)) {
    if (!known.has(key)) throw invalid(`${path}.${key}`, `is not a known key (known: ${[...known].join(", ")}).`);
  }
}

/** Deep merge of plain objects; `over` wins, arrays and scalars replace. */
export function deepMergePi(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isPlainObject(b) && isPlainObject(v) ? deepMergePi(b, v) : v;
  }
  return out;
}

/**
 * Parse the `pi:` block over the overlay's `pi/` files. Throws `Invalid config:
 * pi.…` naming the offending path, so a typo fails the boot (exit 78) instead of
 * silently loading — or not loading — an agent capability.
 *
 * Checks needing the workflow catalog (`pi.workflows.<name>` naming a real
 * workflow) or the backend (stdio servers in-process, extensions on
 * kubernetes) belong to core.
 */
export function parsePiConfig(raw: unknown, files: PiConfigFiles = {}, opts: PiParseOptions = {}): PiConfig {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    throw new Error(`Invalid config: pi must be a mapping (got ${JSON.stringify(raw)}).`);
  }
  const block = (raw ?? {}) as Record<string, unknown>;
  assertKnownKeys(block, PI_KEYS, "pi");

  const settingsBase = parseFileSettings(files.settings);
  const settingsOver = parseSettings(block.settings, "pi.settings");
  assertAllowedSettings(settingsBase, "pi/settings.json");
  assertAllowedSettings(settingsOver, "pi.settings");
  const settings = deepMergePi(settingsBase, settingsOver);
  assertNoCommand(settings, "pi.settings");

  const reserved = new Set([...PI_CREDENTIAL_ENV_VARS, ...(opts.reservedEnvVars ?? [])]);
  const servers = parseServers(files, block.mcp, reserved);
  const available = new Set(files.extensionNames ?? []);
  const extensions = parseNameList(block.extensions, "pi.extensions");
  for (const [i, name] of extensions.entries()) {
    if (!available.has(name)) {
      throw invalid(
        `pi.extensions[${i}]`,
        `"${name}" has no file: expected pi/extensions/${name}.ts or pi/extensions/${name}/index.ts in the overlay.`,
      );
    }
  }

  const workflows: Record<string, PiWorkflowConfig> = {};
  if (block.workflows !== undefined && block.workflows !== null) {
    if (!isPlainObject(block.workflows)) throw invalid("pi.workflows", "must be a mapping of workflow name → pi overrides.");
    for (const [name, wf] of Object.entries(block.workflows)) {
      workflows[name] = parseWorkflow(wf, `pi.workflows.${name}`, servers, new Set(extensions));
    }
  }

  return {
    trustProject: parseTrustProject(block.trustProject),
    codemode: parseCodemode(block.codemode, "pi.codemode"),
    toolSearch: parseBool(block.toolSearch, "pi.toolSearch") ?? false,
    settings,
    mcp: { servers },
    extensions,
    workflows,
  };
}

function parseTrustProject(raw: unknown): PiTrustProject {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "boolean") return raw;
  if (!Array.isArray(raw)) {
    throw new Error(
      `Invalid config: pi.trustProject must be true, false or a list of repos (got ${JSON.stringify(raw)}).`,
    );
  }
  return raw.map((entry, i) => {
    if (typeof entry !== "string" || !REPO_PATTERN_RE.test(entry)) {
      throw new Error(
        `Invalid config: pi.trustProject[${i}] must be "owner/repo" or "owner/*" (got ${JSON.stringify(entry)}).`,
      );
    }
    return entry.toLowerCase();
  });
}

function parseBool(raw: unknown, path: string): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "boolean") throw invalid(path, `must be true or false (got ${JSON.stringify(raw)}).`);
  return raw;
}

function parseCodemode(raw: unknown, path: string): Partial<PiCodemodeConfig> {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw invalid(path, "must be a mapping (enabled / mode / inlineBudget / models).");
  assertKnownKeys(raw, CODEMODE_KEYS, path);
  const out: Partial<PiCodemodeConfig> = {};
  const enabled = parseBool(raw.enabled, `${path}.enabled`);
  if (enabled !== undefined) out.enabled = enabled;
  if (raw.mode !== undefined && raw.mode !== null) {
    if (raw.mode !== "on" && raw.mode !== "only") throw invalid(`${path}.mode`, `must be "on" or "only" (got ${JSON.stringify(raw.mode)}).`);
    out.mode = raw.mode;
  }
  if (raw.inlineBudget !== undefined && raw.inlineBudget !== null) {
    if (typeof raw.inlineBudget !== "number" || !Number.isInteger(raw.inlineBudget) || raw.inlineBudget < 0) {
      throw invalid(`${path}.inlineBudget`, `must be a whole number ≥ 0 (got ${JSON.stringify(raw.inlineBudget)}).`);
    }
    out.inlineBudget = raw.inlineBudget;
  }
  const models = parseBool(raw.models, `${path}.models`);
  if (models !== undefined) out.models = models;
  return out;
}

function parseSettings(raw: unknown, path: string): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw invalid(path, "must be a mapping of pi settings.");
  return raw;
}

function parseFileSettings(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw invalid("pi/settings.json", "must hold a JSON object of pi settings.");
  return raw;
}

/** Refuse any setting not in {@link PI_ALLOWED_SETTINGS}. */
function assertAllowedSettings(settings: Record<string, unknown>, path: string): void {
  for (const key of Object.keys(settings)) {
    if (!Object.hasOwn(PI_ALLOWED_SETTINGS, key)) {
      throw invalid(
        `${path}.${key}`,
        `is not a pi setting Last Light passes on (allowed: ${Object.keys(PI_ALLOWED_SETTINGS).join(", ")}). ` +
          "Extensions go in pi.extensions, skills in the overlay's skills/; the model, thinking level, tools and shell are the harness's.",
      );
    }
  }
}

/** Refuse pi's `!command` interpolation anywhere in a value tree. */
function assertNoCommand(value: unknown, path: string): void {
  if (typeof value === "string") {
    if (value.trimStart().startsWith("!")) {
      throw invalid(path, "uses `!command` interpolation, which Last Light refuses: reference a secret as ${VAR} instead.");
    }
    return;
  }
  if (Array.isArray(value)) value.forEach((v, i) => assertNoCommand(v, `${path}[${i}]`));
  else if (isPlainObject(value)) for (const [k, v] of Object.entries(value)) assertNoCommand(v, `${path}.${k}`);
}

function parseNameList(raw: unknown, path: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid(path, `must be a list of names (got ${JSON.stringify(raw)}).`);
  const out: string[] = [];
  raw.forEach((n, i) => {
    if (typeof n !== "string" || !NAME_RE.test(n)) {
      throw invalid(`${path}[${i}]`, `must be a name of letters, digits, "_" or "-" (got ${JSON.stringify(n)}).`);
    }
    if (!out.includes(n)) out.push(n);
  });
  return out;
}

function parseServers(files: PiConfigFiles, mcpRaw: unknown, reserved: ReadonlySet<string>): Record<string, PiMcpServerConfig> {
  const fileServers: Record<string, unknown> = {};
  if (files.mcp !== undefined) {
    if (!isPlainObject(files.mcp)) throw invalid("pi/mcp.json", 'must hold a JSON object { "mcpServers": { … } }.');
    for (const key of Object.keys(files.mcp)) {
      if (key !== "mcpServers") throw invalid(`pi/mcp.json ${key}`, 'is not a known key (known: mcpServers).');
    }
    const s = files.mcp.mcpServers;
    if (s !== undefined && !isPlainObject(s)) throw invalid("pi/mcp.json mcpServers", "must be an object of name → server.");
    Object.assign(fileServers, s ?? {});
  }
  const yamlServers: Record<string, unknown> = {};
  if (mcpRaw !== undefined && mcpRaw !== null) {
    if (!isPlainObject(mcpRaw)) throw invalid("pi.mcp", "must be a mapping (servers).");
    assertKnownKeys(mcpRaw, new Set(["servers"]), "pi.mcp");
    const s = mcpRaw.servers;
    if (s !== undefined && s !== null && !isPlainObject(s)) throw invalid("pi.mcp.servers", "must be a mapping of name → server.");
    Object.assign(yamlServers, s ?? {});
  }
  const out: Record<string, PiMcpServerConfig> = {};
  // Two names one token env var would carry (`foo-bar` / `foo_bar`, case):
  // one server's bearer token would reach the other.
  const tokenVars = new Map<string, string>();
  // Merged by NAME, a config.yaml entry replacing the file's whole: a server
  // half from each would be a transport nobody wrote.
  for (const [name, raw] of Object.entries({ ...fileServers, ...yamlServers })) {
    const path = name in yamlServers ? `pi.mcp.servers.${name}` : `pi/mcp.json mcpServers.${name}`;
    if (!NAME_RE.test(name)) throw invalid(path, 'must be named with letters, digits, "_" or "-".');
    const tokenVar = mcpTokenEnvName(name);
    const clash = tokenVars.get(tokenVar);
    if (clash !== undefined) {
      throw invalid(path, `collides with server "${clash}": both would carry their token in ${tokenVar}. Rename one.`);
    }
    tokenVars.set(tokenVar, name);
    out[name] = parseServer(raw, path, reserved);
  }
  return out;
}

function stringMap(raw: unknown, path: string): Record<string, string> {
  if (!isPlainObject(raw)) throw invalid(path, "must be a mapping of name → string.");
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") throw invalid(`${path}.${k}`, `must be a string (got ${JSON.stringify(v)}).`);
  }
  return raw as Record<string, string>;
}

/**
 * The references in a value, in agentic-pi's grammar: `${NAME}` is a
 * variable, `$$` a literal `$`. A bare `$NAME` is listed separately — it is
 * NOT a reference (agentic-pi passes it through as text), so the parse refuses
 * it rather than let an operator who meant a secret ship the literal.
 */
function scanTemplate(value: string): { vars: string[]; bare: string[]; unclosed: boolean } {
  const vars: string[] = [];
  const bare: string[] = [];
  let unclosed = false;
  let i = 0;
  while (i < value.length) {
    const d = value.indexOf("$", i);
    if (d < 0) break;
    const next = value[d + 1];
    if (next === "$") {
      i = d + 2;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", d + 2);
      if (end < 0) {
        unclosed = true;
        break;
      }
      vars.push(value.slice(d + 2, end));
      i = end + 1;
      continue;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(value.slice(d + 1));
    if (m) bare.push(m[0]);
    i = d + 1 + (m ? m[0].length : 0);
  }
  return { vars, bare, unclosed };
}

/** Every `${VAR}` a value references (agentic-pi's grammar; `$$` is a literal `$`). */
export function templateVarRefs(value: string): string[] {
  return scanTemplate(value).vars;
}

/** Check every `${VAR}` reference in a value names an env var a turn may carry, and that no `$NAME` is bare. */
function assertVarRefs(value: string, path: string, reserved: ReadonlySet<string>): string[] {
  const { vars, bare, unclosed } = scanTemplate(value);
  if (unclosed) throw invalid(path, "has an unclosed ${: write ${NAME}, or $$ for a literal $.");
  if (bare.length > 0) {
    throw invalid(
      path,
      `uses $${bare[0]}, which is not a reference (it would reach the server as that literal text): ` +
        `write \${${bare[0]}}, or $$ for a literal $.`,
    );
  }
  for (const name of vars) {
    if (!VAR_NAME_RE.test(name)) throw invalid(path, `references \${${name}}: a variable name is UPPER_SNAKE_CASE.`);
    if (RESERVED_VAR_PREFIXES.some((p) => name.startsWith(p))) {
      throw invalid(path, `references \${${name}}: ${RESERVED_VAR_PREFIXES.join(", ")}… are the harness's own variables.`);
    }
    if (reserved.has(name)) {
      throw invalid(
        path,
        `references \${${name}}, a model or web-search credential: it would reach this MCP server and could replace ` +
          "the turn's own model credential. Give the server a key of its own.",
      );
    }
  }
  return vars;
}

/** Refuse a credential-looking value pasted in literally: config is committed, secrets live in instance/secrets/.env. */
function assertNotLiteralCredential(value: string, vars: string[], path: string): void {
  if (vars.length > 0 || value.trim() === "") return;
  throw invalid(
    path,
    "looks like a credential written into config: put the value in instance/secrets/.env and reference it as ${NAME}.",
  );
}

/** `localhost`, `127.0.0.1` (any `127.x`) and `[::1]`, as a URL's hostname spells them. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** Parse an http(s) URL, `https:` required except on a loopback host. */
function parseHttpsUrl(raw: string, path: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid(path, `is not a URL (got ${JSON.stringify(raw)}).`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw invalid(path, "must be an http(s) URL.");
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    throw invalid(path, "must be https: (plain http is accepted only for a loopback host).");
  }
  return url;
}

function parseServer(raw: unknown, path: string, reserved: ReadonlySet<string>): PiMcpServerConfig {
  if (!isPlainObject(raw)) throw invalid(path, "must be a mapping (command … for stdio, url … for http).");
  assertKnownKeys(raw, SERVER_KEYS, path);
  assertNoCommand(raw, path);
  const s = { ...raw } as PiMcpServerConfig & Record<string, unknown>;
  if (s.type === ("sse" as unknown)) {
    throw invalid(`${path}.type`, "sse is not supported: pi speaks stdio and Streamable HTTP (type: http).");
  }
  if (s.type !== undefined && s.type !== "stdio" && s.type !== "http" && s.type !== "streamable-http") {
    throw invalid(`${path}.type`, `must be stdio, http or streamable-http (got ${JSON.stringify(s.type)}).`);
  }
  const hasCommand = s.command !== undefined;
  const hasUrl = s.url !== undefined;
  if (hasCommand === hasUrl) throw invalid(path, "must set exactly one of command (stdio) or url (http).");
  if (hasCommand) {
    if (typeof s.command !== "string" || !s.command.trim()) throw invalid(`${path}.command`, "must be a non-empty string.");
    if (s.type !== undefined && s.type !== "stdio") throw invalid(`${path}.type`, "must be stdio for a server with a command.");
    for (const k of ["url", "headers", "oauth"] as const) {
      if (s[k] !== undefined) {
        throw invalid(`${path}.${k}`, k === "oauth" ? "is for http servers only: a stdio server signs in through its env." : "is for http servers only.");
      }
    }
    if (s.args !== undefined && (!Array.isArray(s.args) || s.args.some((a) => typeof a !== "string"))) {
      throw invalid(`${path}.args`, "must be a list of strings.");
    }
    if (s.cwd !== undefined && typeof s.cwd !== "string") throw invalid(`${path}.cwd`, "must be a string.");
    if (s.env !== undefined) {
      for (const [k, v] of Object.entries(stringMap(s.env, `${path}.env`))) {
        const vars = assertVarRefs(v, `${path}.env.${k}`, reserved);
        if (CREDENTIAL_ENV_RE.test(k)) assertNotLiteralCredential(v, vars, `${path}.env.${k}`);
      }
    }
  } else {
    if (typeof s.url !== "string") throw invalid(`${path}.url`, "must be a URL string.");
    const url = parseHttpsUrl(s.url, `${path}.url`);
    if (url.username || url.password) {
      throw invalid(`${path}.url`, "carries credentials (user:password@): send them as a header holding ${NAME} instead.");
    }
    for (const param of url.searchParams.keys()) {
      if (param.toLowerCase().split(/[-_.]/).some((part) => CREDENTIAL_PARAM_PARTS.has(part))) {
        throw invalid(
          `${path}.url`,
          `carries a credential-looking query parameter "${param}": send it as a header holding \${NAME} instead ` +
            "(a URL is shown in /config and logs; a header value is masked and resolved per turn).",
        );
      }
    }
    if (s.type !== undefined && s.type === "stdio") throw invalid(`${path}.type`, "must be http for a server with a url.");
    for (const k of ["command", "args", "env", "cwd"] as const) {
      if (s[k] !== undefined) throw invalid(`${path}.${k}`, "is for stdio servers only.");
    }
    if (s.headers !== undefined) {
      for (const [k, v] of Object.entries(stringMap(s.headers, `${path}.headers`))) {
        const vars = assertVarRefs(v, `${path}.headers.${k}`, reserved);
        if (CREDENTIAL_HEADER_RE.test(k)) assertNotLiteralCredential(v, vars, `${path}.headers.${k}`);
      }
    }
    if (s.oauth !== undefined && s.oauth !== null) {
      if (!isPlainObject(s.oauth)) throw invalid(`${path}.oauth`, "must be a mapping (or {} for dynamic client registration).");
      assertKnownKeys(s.oauth, OAUTH_KEYS, `${path}.oauth`);
      for (const [k, v] of Object.entries(s.oauth)) {
        if (typeof v !== "string") throw invalid(`${path}.oauth.${k}`, "must be a string.");
      }
      const oauth = s.oauth as PiMcpOAuthConfig;
      if (oauth.clientSecret !== undefined) {
        // Frozen into the run with the rest of the oauth block, so only a reference may sit here.
        const vars = assertVarRefs(oauth.clientSecret, `${path}.oauth.clientSecret`, reserved);
        if (vars.length !== 1 || oauth.clientSecret !== `\${${vars[0]}}`) {
          throw invalid(`${path}.oauth.clientSecret`, "must be exactly one ${NAME} reference: put the secret in instance/secrets/.env.");
        }
      }
      if (oauth.authServerMetadataUrl !== undefined) {
        parseHttpsUrl(oauth.authServerMetadataUrl, `${path}.oauth.authServerMetadataUrl`);
      }
      if (Object.keys(s.headers ?? {}).some((h) => h.toLowerCase() === "authorization")) {
        throw invalid(path, "sets both oauth and an Authorization header: the harness supplies the bearer token of an oauth server.");
      }
    } else if (s.oauth === null) {
      delete s.oauth;
    }
  }
  if (s.description !== undefined && typeof s.description !== "string") throw invalid(`${path}.description`, "must be a string.");
  if (s.exposure !== undefined && !EXPOSURES.has(s.exposure)) {
    throw invalid(`${path}.exposure`, `must be one of ${[...EXPOSURES].join(", ")} (got ${JSON.stringify(s.exposure)}).`);
  }
  if (s.toolExposure !== undefined) {
    if (!isPlainObject(s.toolExposure)) throw invalid(`${path}.toolExposure`, "must be a mapping of tool pattern → exposure.");
    for (const [k, v] of Object.entries(s.toolExposure)) {
      if (!EXPOSURES.has(v as PiMcpExposure)) throw invalid(`${path}.toolExposure.${k}`, `must be one of ${[...EXPOSURES].join(", ")}.`);
    }
  }
  if (s.timeout !== undefined && (typeof s.timeout !== "number" || !(s.timeout > 0))) {
    throw invalid(`${path}.timeout`, "must be a positive number of seconds.");
  }
  if (s.enabled !== undefined && typeof s.enabled !== "boolean") throw invalid(`${path}.enabled`, "must be true or false.");
  if (s.protocol !== undefined && typeof s.protocol !== "string") throw invalid(`${path}.protocol`, "must be a string.");
  return { ...s };
}

function parseWorkflow(
  raw: unknown,
  path: string,
  servers: Record<string, PiMcpServerConfig>,
  extensions: Set<string>,
): PiWorkflowConfig {
  if (!isPlainObject(raw)) throw invalid(path, "must be a mapping of pi overrides.");
  assertKnownKeys(raw, WORKFLOW_KEYS, path);
  const out: PiWorkflowConfig = {};
  if (raw.codemode !== undefined && raw.codemode !== null) out.codemode = parseCodemode(raw.codemode, `${path}.codemode`);
  const toolSearch = parseBool(raw.toolSearch, `${path}.toolSearch`);
  if (toolSearch !== undefined) out.toolSearch = toolSearch;
  if (raw.settings !== undefined && raw.settings !== null) {
    out.settings = parseSettings(raw.settings, `${path}.settings`);
    assertAllowedSettings(out.settings, `${path}.settings`);
    assertNoCommand(out.settings, `${path}.settings`);
  }
  if (raw.mcp !== undefined && raw.mcp !== null) {
    if (!isPlainObject(raw.mcp)) throw invalid(`${path}.mcp`, "must be a mapping (servers: [names]).");
    assertKnownKeys(raw.mcp, new Set(["servers"]), `${path}.mcp`);
    const names = parseNameList(raw.mcp.servers, `${path}.mcp.servers`);
    names.forEach((n, i) => {
      if (!(n in servers)) throw invalid(`${path}.mcp.servers[${i}]`, `"${n}" is not a server defined under pi.mcp.servers or pi/mcp.json.`);
    });
    out.mcp = { servers: names };
  }
  if (raw.extensions !== undefined && raw.extensions !== null) {
    const names = parseNameList(raw.extensions, `${path}.extensions`);
    names.forEach((n, i) => {
      if (!extensions.has(n)) throw invalid(`${path}.extensions[${i}]`, `"${n}" is not an extension listed in pi.extensions.`);
    });
    out.extensions = names;
  }
  return out;
}

const varRefs = templateVarRefs;

/** A server as a turn receives it: `oauth` stripped, an oauth server's bearer header a token placeholder. */
export function toRunServer(name: string, server: PiMcpServerConfig): Record<string, unknown> {
  const { oauth, ...rest } = server;
  if (oauth === undefined) return { ...rest };
  return { ...rest, headers: { ...(rest.headers ?? {}), Authorization: `Bearer \${${mcpTokenEnvName(name)}}` } };
}

/**
 * Hosts every enabled HTTP server lives on — the egress allowlist's additions,
 * installed at boot for every workflow since the docker firewall is generated
 * then. Only the servers' own URLs: an `oauth.authServerMetadataUrl` (and the
 * auth server behind it) is the HARNESS's to reach, never the sandbox's. Raw
 * hostnames; core validates them.
 */
export function piMcpHosts(pi: PiConfig): { host: string; path: string }[] {
  const out: { host: string; path: string }[] = [];
  for (const [name, s] of Object.entries(pi.mcp.servers)) {
    if (s.enabled === false || !s.url) continue;
    out.push({ host: new URL(s.url).hostname, path: `pi.mcp.servers.${name}.url` });
  }
  return out;
}

/** Every `${VAR}` any enabled server's env / headers names (for boot-time redaction and warnings). */
export function piEnvVarNames(pi: PiConfig): string[] {
  const names = new Set<string>();
  for (const s of Object.values(pi.mcp.servers)) {
    if (s.enabled === false) continue;
    for (const v of [...Object.values(s.env ?? {}), ...Object.values(s.headers ?? {}), s.oauth?.clientSecret ?? ""]) {
      for (const n of varRefs(v)) names.add(n);
    }
  }
  return [...names];
}

/**
 * A workflow's pi config: the global block with `pi.workflows.<name>` laid over
 * it. MCP servers are opt-in — the workflow gets exactly the ones its
 * `mcp.servers` lists, none by default; `extensions` REPLACES the global set;
 * every other key deep-merges. Disabled servers are left out. Returns only what is set, so a
 * deployment with no pi config resolves to an empty `run` (nothing reaches the
 * turn and existing fixtures don't change).
 */
export function resolvePiForWorkflow(pi: PiConfig, workflowName: string): ResolvedPiConfig {
  const wf = pi.workflows[workflowName] ?? {};
  const run: PiRunConfig = {};

  const settings = deepMergePi(pi.settings, wf.settings ?? {});
  if (Object.keys(settings).length > 0) run.settings = settings;

  // An explicit `enabled: false` is passed on as `{ enabled: false }` — it
  // keeps codemode out even where a trusted checkout's own settings turn it on.
  const codemode = { ...pi.codemode, ...(wf.codemode ?? {}) };
  if (codemode.enabled === true) run.codemode = codemode as PiCodemodeConfig;
  else if (codemode.enabled === false) run.codemode = { enabled: false };

  const toolSearch = wf.toolSearch ?? pi.toolSearch;
  if (toolSearch) run.toolSearch = true;

  // MCP servers are OPT-IN per workflow: a server reaches only the workflows
  // that list it in `pi.workflows.<name>.mcp.servers`. A server holds a
  // credential and can act as that account, so a default of "every
  // workflow" would hand it to steps that never asked — a pr-review of a fork
  // PR included, where a prompt injection could drive it.
  const serverNames = (wf.mcp?.servers ?? []).filter(
    (n) => pi.mcp.servers[n] && pi.mcp.servers[n]!.enabled !== false,
  );
  const envVars = new Set<string>();
  const oauthServers: string[] = [];
  const oauth: Record<string, PiMcpOAuthConfig> = {};
  const hosts = new Set<string>();
  if (serverNames.length > 0) {
    run.mcpServers = {};
    for (const name of serverNames) {
      const s = pi.mcp.servers[name]!;
      run.mcpServers[name] = toRunServer(name, s);
      for (const v of [...Object.values(s.env ?? {}), ...Object.values(s.headers ?? {})]) {
        for (const n of varRefs(v)) envVars.add(n);
      }
      if (s.oauth !== undefined) {
        oauthServers.push(name);
        oauth[name] = { ...s.oauth };
      }
      if (s.url) hosts.add(new URL(s.url).hostname);
    }
  }

  const extensions = wf.extensions ?? pi.extensions;
  if (extensions.length > 0) run.extensionPaths = [...extensions];

  return { run, envVars: [...envVars], oauthServers, oauth, hosts: [...hosts] };
}

/** Whether a resolved config gives the turn anything at all. */
export function isEmptyPiRun(resolved: ResolvedPiConfig): boolean {
  return Object.keys(resolved.run).length === 0;
}

/**
 * Whether this run's checkout may supply pi config. `repo` is the checked-out
 * repo (none = no checkout, nothing to trust); `fork` is true when the checkout
 * is a fork PR's head.
 */
export function isProjectTrusted(
  trust: PiTrustProject,
  repo: { owner: string; repo: string } | undefined,
  fork: boolean,
): boolean {
  if (!repo || fork || trust === false) return false;
  if (trust === true) return true;
  const owner = repo.owner.toLowerCase();
  const full = `${owner}/${repo.repo.toLowerCase()}`;
  return trust.some((p) => p === full || p === `${owner}/*`);
}

/**
 * Refuse a `pi.workflows.<name>` that names no registered workflow — checked
 * at boot against the catalog (core's `runBootChecks`), since the parse can't
 * know it.
 */
export function assertPiWorkflowsRegistered(pi: PiConfig, registered: readonly string[]): void {
  const known = new Set(registered);
  for (const name of Object.keys(pi.workflows)) {
    if (!known.has(name)) {
      throw new Error(
        `Invalid config: pi.workflows.${name} (config.yaml): no workflow named "${name}" is registered ` +
          `(registered: ${[...known].sort().join(", ")}).`,
      );
    }
  }
}
