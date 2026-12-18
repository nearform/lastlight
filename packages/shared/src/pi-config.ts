/**
 * The operator's `pi:` block: configuration of the pi coding agent that runs
 * every agent turn.
 *
 * ```yaml
 * pi:
 *   trustProject: false            # the checkout's own .pi/ (below)
 *   codemode: { enabled: false, mode: on, inlineBudget: 0, models: true }
 *   toolSearch: false
 *   settings: {}                   # any pi setting, passed through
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
 * the credential channel. pi's `!command` interpolation is refused.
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

/** `false`, `true`, or the repos (`owner/repo`, or `owner/*`) whose checkouts are trusted. */
export type PiTrustProject = boolean | string[];

export type PiCodemodeMode = "on" | "only";

export interface PiCodemodeConfig {
  enabled: boolean;
  mode?: PiCodemodeMode;
  inlineBudget?: number;
  models?: boolean;
}

export type PiMcpExposure = "codemode" | "deferred" | "direct" | "hidden";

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

/** A `pi.workflows.<name>` override. `mcp.servers` / `extensions` are SUBSETS by name that replace the global sets. */
export interface PiWorkflowConfig {
  codemode?: Partial<PiCodemodeConfig>;
  toolSearch?: boolean;
  settings?: Record<string, unknown>;
  mcp?: { servers: string[] };
  extensions?: string[];
}

export interface PiConfig {
  trustProject: PiTrustProject;
  codemode: PiCodemodeConfig;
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
  /** Hosts the run's HTTP servers (and their OAuth metadata) live on. Not validated here. */
  hosts: string[];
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

const REPO_PATTERN_RE = /^[A-Za-z0-9_.-]+\/(?:\*|[A-Za-z0-9_.-]+)$/;
const NAME_RE = /^[A-Za-z0-9_-]+$/;
const VAR_REF_RE = /\$\{([^}]*)\}/g;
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
const EXPOSURES = new Set<PiMcpExposure>(["codemode", "deferred", "direct", "hidden"]);

export function defaultPiConfig(): PiConfig {
  return {
    trustProject: false,
    codemode: { enabled: false },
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
export function parsePiConfig(raw: unknown, files: PiConfigFiles = {}): PiConfig {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    throw new Error(`Invalid config: pi must be a mapping (got ${JSON.stringify(raw)}).`);
  }
  const block = (raw ?? {}) as Record<string, unknown>;
  assertKnownKeys(block, PI_KEYS, "pi");

  const settingsBase = parseFileSettings(files.settings);
  const settingsOver = parseSettings(block.settings, "pi.settings");
  const settings = deepMergePi(settingsBase, settingsOver);
  assertNoCommand(settings, "pi.settings");

  const servers = parseServers(files, block.mcp);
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
    codemode: { enabled: false, ...parseCodemode(block.codemode, "pi.codemode") },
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

function parseServers(files: PiConfigFiles, mcpRaw: unknown): Record<string, PiMcpServerConfig> {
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
  // Merged by NAME, a config.yaml entry replacing the file's whole: a server
  // half from each would be a transport nobody wrote.
  for (const [name, raw] of Object.entries({ ...fileServers, ...yamlServers })) {
    const path = name in yamlServers ? `pi.mcp.servers.${name}` : `pi/mcp.json mcpServers.${name}`;
    if (!NAME_RE.test(name)) throw invalid(path, 'must be named with letters, digits, "_" or "-".');
    out[name] = parseServer(raw, path);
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

/** Check every `${VAR}` reference in a value names an env var a turn may carry. */
function assertVarRefs(value: string, path: string): void {
  for (const m of value.matchAll(VAR_REF_RE)) {
    const name = m[1] ?? "";
    if (!VAR_NAME_RE.test(name)) throw invalid(path, `references \${${name}}: a variable name is UPPER_SNAKE_CASE.`);
    if (RESERVED_VAR_PREFIXES.some((p) => name.startsWith(p))) {
      throw invalid(path, `references \${${name}}: ${RESERVED_VAR_PREFIXES.join(", ")}… are the harness's own variables.`);
    }
  }
}

function parseServer(raw: unknown, path: string): PiMcpServerConfig {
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
      for (const [k, v] of Object.entries(stringMap(s.env, `${path}.env`))) assertVarRefs(v, `${path}.env.${k}`);
    }
  } else {
    if (typeof s.url !== "string") throw invalid(`${path}.url`, "must be a URL string.");
    let url: URL;
    try {
      url = new URL(s.url);
    } catch {
      throw invalid(`${path}.url`, `is not a URL (got ${JSON.stringify(s.url)}).`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw invalid(`${path}.url`, "must be an http(s) URL.");
    if (s.type !== undefined && s.type === "stdio") throw invalid(`${path}.type`, "must be http for a server with a url.");
    for (const k of ["command", "args", "env", "cwd"] as const) {
      if (s[k] !== undefined) throw invalid(`${path}.${k}`, "is for stdio servers only.");
    }
    if (s.headers !== undefined) {
      for (const [k, v] of Object.entries(stringMap(s.headers, `${path}.headers`))) assertVarRefs(v, `${path}.headers.${k}`);
    }
    if (s.oauth !== undefined && s.oauth !== null) {
      if (!isPlainObject(s.oauth)) throw invalid(`${path}.oauth`, "must be a mapping (or {} for dynamic client registration).");
      assertKnownKeys(s.oauth, OAUTH_KEYS, `${path}.oauth`);
      for (const [k, v] of Object.entries(s.oauth)) {
        if (typeof v !== "string") throw invalid(`${path}.oauth.${k}`, "must be a string.");
      }
      const oauth = s.oauth as PiMcpOAuthConfig;
      if (oauth.clientSecret !== undefined) assertVarRefs(oauth.clientSecret, `${path}.oauth.clientSecret`);
      if (oauth.authServerMetadataUrl !== undefined) {
        try {
          new URL(oauth.authServerMetadataUrl);
        } catch {
          throw invalid(`${path}.oauth.authServerMetadataUrl`, "is not a URL.");
        }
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

/** Every `${VAR}` named in a value. */
function varRefs(value: string): string[] {
  return [...value.matchAll(VAR_REF_RE)].map((m) => m[1] ?? "");
}

/** A server as a turn receives it: `oauth` stripped, an oauth server's bearer header a token placeholder. */
export function toRunServer(name: string, server: PiMcpServerConfig): Record<string, unknown> {
  const { oauth, ...rest } = server;
  if (oauth === undefined) return { ...rest };
  return { ...rest, headers: { ...(rest.headers ?? {}), Authorization: `Bearer \${${mcpTokenEnvName(name)}}` } };
}

/**
 * Hosts every enabled HTTP server (and its OAuth metadata) lives on — the
 * egress allowlist's additions, installed at boot for every workflow since the
 * docker firewall is generated then. Raw hostnames; core validates them.
 */
export function piMcpHosts(pi: PiConfig): { host: string; path: string }[] {
  const out: { host: string; path: string }[] = [];
  for (const [name, s] of Object.entries(pi.mcp.servers)) {
    if (s.enabled === false || !s.url) continue;
    out.push({ host: new URL(s.url).hostname, path: `pi.mcp.servers.${name}.url` });
    if (s.oauth?.authServerMetadataUrl) {
      out.push({ host: new URL(s.oauth.authServerMetadataUrl).hostname, path: `pi.mcp.servers.${name}.oauth.authServerMetadataUrl` });
    }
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
 * it — `mcp.servers` and `extensions` REPLACE the global sets, every other key
 * deep-merges. Disabled servers are left out. Returns only what is set, so a
 * deployment with no pi config resolves to an empty `run` (nothing reaches the
 * turn and existing fixtures don't change).
 */
export function resolvePiForWorkflow(pi: PiConfig, workflowName: string): ResolvedPiConfig {
  const wf = pi.workflows[workflowName] ?? {};
  const run: PiRunConfig = {};

  const settings = deepMergePi(pi.settings, wf.settings ?? {});
  if (Object.keys(settings).length > 0) run.settings = settings;

  const codemode = { ...pi.codemode, ...(wf.codemode ?? {}) } as PiCodemodeConfig;
  if (codemode.enabled) run.codemode = codemode;

  const toolSearch = wf.toolSearch ?? pi.toolSearch;
  if (toolSearch) run.toolSearch = true;

  const serverNames = (wf.mcp?.servers ?? Object.keys(pi.mcp.servers)).filter(
    (n) => pi.mcp.servers[n] && pi.mcp.servers[n]!.enabled !== false,
  );
  const envVars = new Set<string>();
  const oauthServers: string[] = [];
  const hosts = new Set<string>();
  if (serverNames.length > 0) {
    run.mcpServers = {};
    for (const name of serverNames) {
      const s = pi.mcp.servers[name]!;
      run.mcpServers[name] = toRunServer(name, s);
      for (const v of [...Object.values(s.env ?? {}), ...Object.values(s.headers ?? {})]) {
        for (const n of varRefs(v)) envVars.add(n);
      }
      if (s.oauth !== undefined) oauthServers.push(name);
      if (s.url) hosts.add(new URL(s.url).hostname);
      if (s.oauth?.authServerMetadataUrl) hosts.add(new URL(s.oauth.authServerMetadataUrl).hostname);
    }
  }

  const extensions = wf.extensions ?? pi.extensions;
  if (extensions.length > 0) run.extensionPaths = [...extensions];

  return { run, envVars: [...envVars], oauthServers, hosts: [...hosts] };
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
