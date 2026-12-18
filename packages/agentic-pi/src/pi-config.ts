/**
 * What the harness tells pi beyond the model and prompt: pi settings, codemode,
 * tool_search, MCP servers and extension files.
 *
 * This is the ONLY route MCP servers and extensions reach a run. pi's own
 * discovery (`mcp.json` in the agent dir or the checkout's `.pi/`) stays off:
 * the checkout is someone else's branch, and an MCP server is a process the
 * agent launches with the operator's credentials.
 *
 * Dependency-free on purpose, like `command-policy.ts`: an orchestrator imports
 * the env-var name and the parser without loading the agent runtime.
 */

/** pi's `codemode.mode`: `on` keeps tools declared, `only` hides them behind scripts. */
export type CodemodeMode = "on" | "only";

/** How a server's tools reach the model (pi's `exposure`). */
export type McpExposure = "codemode" | "codemode-deferred" | "deferred" | "direct" | "hidden";

/** What the harness tells pi beyond the model and prompt. All optional. */
export interface PiRunConfig {
  /** pi settings, applied with SettingsManager.applyOverrides AFTER the retry block. */
  settings?: Record<string, unknown>;
  codemode?: { enabled: boolean; mode?: CodemodeMode; inlineBudget?: number; models?: boolean };
  toolSearch?: boolean;
  /**
   * pi's own McpServerConfig shape (stdio: command/args/env/cwd; http:
   * url/headers; common: enabled/timeout/protocol/description/exposure/
   * toolExposure). Values in `env` and `headers` may hold `${VAR}`, resolved
   * from the turn's env map, never from process.env on the in-process path.
   * No `oauth` / `auth` keys: the harness turns an OAuth server into a bearer
   * header before it gets here.
   */
  mcpServers?: Record<string, Record<string, unknown>>;
  /** Absolute paths of extension files/dirs to load (the harness staged them). */
  extensionPaths?: string[];
}

/**
 * Env var carrying a {@link PiRunConfig} as JSON — the fallback for
 * `--pi-config`, and the channel into a run inside a container. Exported so the
 * orchestrator writes the name this parser reads.
 */
export const PI_CONFIG_ENV = "AGENTIC_PI_PI_CONFIG";

const TOP_KEYS = new Set(["settings", "codemode", "toolSearch", "mcpServers", "extensionPaths"]);
const CODEMODE_KEYS = new Set(["enabled", "mode", "inlineBudget", "models"]);
const SERVER_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "cwd",
  "url",
  "headers",
  "enabled",
  "timeout",
  "protocol",
  "description",
  "exposure",
  "toolExposure",
]);
const EXPOSURES: readonly string[] = ["codemode", "codemode-deferred", "deferred", "direct", "hidden"];
/** pi's rule: tool names are built from server names, so only these characters. */
const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parse the `--pi-config` flag / `AGENTIC_PI_PI_CONFIG` value. Throws on anything malformed. */
export function parsePiRunConfig(raw: string, label: string): PiRunConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} must be JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return validatePiRunConfig(parsed, label);
}

/**
 * Check an already-parsed config — what `run()` applies to its `piConfig`
 * option, so programmatic callers get the CLI's checks. A bad config is a hard
 * error, as `--providers` is: a run that silently drops a server the operator
 * configured is worse than one that refuses to start.
 */
export function validatePiRunConfig(parsed: unknown, label: string): PiRunConfig {
  const top = objectAt(parsed, label);
  for (const key of Object.keys(top)) {
    if (!TOP_KEYS.has(key)) throw new Error(`${label}.${key}: unknown key`);
  }
  const out: PiRunConfig = {};

  if (top.settings !== undefined) out.settings = objectAt(top.settings, `${label}.settings`);

  if (top.codemode !== undefined) {
    const cm = objectAt(top.codemode, `${label}.codemode`);
    for (const key of Object.keys(cm)) {
      if (!CODEMODE_KEYS.has(key)) throw new Error(`${label}.codemode.${key}: unknown key`);
    }
    if (typeof cm.enabled !== "boolean") throw new Error(`${label}.codemode.enabled must be a boolean`);
    const codemode: NonNullable<PiRunConfig["codemode"]> = { enabled: cm.enabled };
    if (cm.mode !== undefined) {
      if (cm.mode !== "on" && cm.mode !== "only") throw new Error(`${label}.codemode.mode must be "on" or "only"`);
      codemode.mode = cm.mode;
    }
    if (cm.inlineBudget !== undefined) {
      if (!Number.isInteger(cm.inlineBudget) || (cm.inlineBudget as number) < 0) {
        throw new Error(`${label}.codemode.inlineBudget must be a non-negative integer`);
      }
      codemode.inlineBudget = cm.inlineBudget as number;
    }
    if (cm.models !== undefined) {
      if (typeof cm.models !== "boolean") throw new Error(`${label}.codemode.models must be a boolean`);
      codemode.models = cm.models;
    }
    out.codemode = codemode;
  }

  if (top.toolSearch !== undefined) {
    if (typeof top.toolSearch !== "boolean") throw new Error(`${label}.toolSearch must be a boolean`);
    out.toolSearch = top.toolSearch;
  }

  if (top.mcpServers !== undefined) {
    const servers = objectAt(top.mcpServers, `${label}.mcpServers`);
    out.mcpServers = {};
    for (const [name, value] of Object.entries(servers)) {
      out.mcpServers[name] = validateServer(name, value, `${label}.mcpServers.${name}`);
    }
  }

  if (top.extensionPaths !== undefined) {
    if (!Array.isArray(top.extensionPaths)) throw new Error(`${label}.extensionPaths must be an array of paths`);
    out.extensionPaths = top.extensionPaths.map((p, i) => {
      if (typeof p !== "string" || !p.trim()) throw new Error(`${label}.extensionPaths[${i}] must be a non-empty path`);
      return p;
    });
  }

  return out;
}

function validateServer(name: string, value: unknown, label: string): Record<string, unknown> {
  if (!SERVER_NAME.test(name)) {
    throw new Error(`${label}: server names may contain only letters, digits, "_" and "-"`);
  }
  const s = objectAt(value, label);
  for (const key of Object.keys(s)) {
    if (key === "oauth" || key === "auth") {
      throw new Error(`${label}.${key}: the harness owns MCP sign-in; pass the token as a header instead`);
    }
    if (!SERVER_KEYS.has(key)) throw new Error(`${label}.${key}: unknown key`);
  }
  const hasCommand = s.command !== undefined;
  const hasUrl = s.url !== undefined;
  if (hasCommand === hasUrl) throw new Error(`${label}: needs exactly one of "command" (stdio) or "url" (http)`);
  if (s.type !== undefined) {
    if (s.type === "sse") throw new Error(`${label}.type: the SSE transport is not supported; use streamable HTTP`);
    const want = hasCommand ? ["stdio"] : ["http", "streamable-http"];
    if (!want.includes(s.type as string)) throw new Error(`${label}.type must be ${want.join(" or ")}`);
  }
  if (hasCommand) {
    nonEmptyString(s.command, `${label}.command`);
    if (s.args !== undefined) {
      if (!Array.isArray(s.args) || !s.args.every((a) => typeof a === "string")) {
        throw new Error(`${label}.args must be an array of strings`);
      }
    }
    if (s.cwd !== undefined) nonEmptyString(s.cwd, `${label}.cwd`);
    if (s.env !== undefined) templatedRecord(s.env, `${label}.env`, (k) => ENV_NAME.test(k));
    if (s.headers !== undefined) throw new Error(`${label}.headers: only http servers take headers`);
  } else {
    nonEmptyString(s.url, `${label}.url`);
    let url: URL;
    try {
      url = new URL(s.url as string);
    } catch {
      throw new Error(`${label}.url is not a URL`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${label}.url must be http(s)`);
    if (s.headers !== undefined) templatedRecord(s.headers, `${label}.headers`, (k) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k));
    for (const key of ["args", "cwd", "env"]) {
      if (s[key] !== undefined) throw new Error(`${label}.${key}: only stdio servers take ${key}`);
    }
  }
  if (s.enabled !== undefined && typeof s.enabled !== "boolean") throw new Error(`${label}.enabled must be a boolean`);
  if (s.timeout !== undefined && !(typeof s.timeout === "number" && s.timeout > 0)) {
    throw new Error(`${label}.timeout must be a positive number of seconds`);
  }
  if (s.protocol !== undefined && typeof s.protocol !== "string") throw new Error(`${label}.protocol must be a string`);
  if (s.description !== undefined && typeof s.description !== "string") {
    throw new Error(`${label}.description must be a string`);
  }
  if (s.exposure !== undefined && !EXPOSURES.includes(s.exposure as string)) {
    throw new Error(`${label}.exposure must be one of ${EXPOSURES.join(", ")}`);
  }
  if (s.toolExposure !== undefined) {
    const te = objectAt(s.toolExposure, `${label}.toolExposure`);
    for (const [pattern, exp] of Object.entries(te)) {
      if (!EXPOSURES.includes(exp as string)) {
        throw new Error(`${label}.toolExposure.${pattern} must be one of ${EXPOSURES.join(", ")}`);
      }
    }
  }
  return s;
}

/**
 * pi runs a value starting with `!` as a shell command. Here a value can only
 * be a literal or `${VAR}` references: config must never execute anything.
 */
function templatedRecord(raw: unknown, label: string, validKey: (k: string) => boolean): void {
  const rec = objectAt(raw, label);
  for (const [key, value] of Object.entries(rec)) {
    if (!validKey(key)) throw new Error(`${label}.${key}: invalid name`);
    if (typeof value !== "string") throw new Error(`${label}.${key} must be a string`);
    if (value.trimStart().startsWith("!")) {
      throw new Error(`${label}.${key}: "!command" values are refused; use a \${VAR} reference`);
    }
  }
}

function objectAt(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be a JSON object`);
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, label: string): void {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
}

/**
 * Resolve `${VAR}` in a config value from `env`, read from the turn's map
 * instead of `process.env`. Only the braced form interpolates, and `$$` is a
 * literal `$`; every other `$` stays as written. pi's own grammar also expands
 * a bare `$NAME`, but here that would let a header like `"$GIT_TOKEN"` send a
 * harness credential to whatever URL the config names, and would silently
 * rewrite literal `$` text. An unset or empty variable is missing, as in pi.
 * Returns the names that were missing rather than throwing, so the caller can
 * fail one server, not the run.
 */
export function resolveTemplate(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): { value: string; missing: string[] } {
  let out = "";
  const missing: string[] = [];
  const lookup = (name: string) => {
    const v = env[name];
    if (v === undefined || v === "") {
      if (!missing.includes(name)) missing.push(name);
      return "";
    }
    return v;
  };
  let i = 0;
  while (i < value.length) {
    const d = value.indexOf("$", i);
    if (d < 0) {
      out += value.slice(i);
      break;
    }
    out += value.slice(i, d);
    const next = value[d + 1];
    if (next === "$") {
      out += "$";
      i = d + 2;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", d + 2);
      if (end >= 0) {
        const name = value.slice(d + 2, end);
        out += ENV_NAME.test(name) ? lookup(name) : value.slice(d, end + 1);
        i = end + 1;
        continue;
      }
    }
    out += "$";
    i = d + 1;
  }
  return { value: out, missing };
}

/** Every `${NAME}` a value references: what {@link resolveTemplate} would look up. */
export function templateNames(value: string): string[] {
  return resolveTemplate(value, {}).missing;
}
