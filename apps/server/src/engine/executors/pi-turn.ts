import {
  isEmptyPiRun,
  mcpTokenEnvName,
  resolvePiForWorkflow,
  templateVarRefs,
  type PiConfig,
  type PiMcpOAuthConfig,
  type PiMcpServerConfig,
  type PiRunConfig,
} from "lastlight-shared/pi-config";
import type { ExtensionStatusMap } from "lastlight-workflow-engine";
import { registerSecret, redactSecrets } from "../../security/secret-redaction.js";
import type { McpTokenProvider } from "../mcp-token-provider.js";
import { mcpOAuthFingerprint } from "../mcp-auth-store.js";

/**
 * The pi configuration of one agent turn: what dispatch froze, made concrete.
 *
 * Dispatch freezes the workflow's {@link FrozenPiConfig} into the run's vars
 * (harness-owned `piConfig`); each turn {@link preparePiTurn} resolves the
 * `${VAR}` values from the harness env, asks the OAuth seam for each OAuth
 * server's token (with the url + oauth block frozen at dispatch), stages the
 * extensions, and returns the three things the orchestrator delivers:
 *
 * - `run` — the PiRunConfig, NO secrets (containers: `AGENTIC_PI_PI_CONFIG`;
 *   in-process: `RunAgentOpts.piConfig`);
 * - `env` — the secret values (containers: `RunAgentOpts.piSecrets`, the
 *   first line of the agent's stdin; in-process:
 *   `RunAgentOpts.piEnv`), every one registered with the redactor;
 * - `extensionPaths` — sandbox-visible staged paths (containers: `--extension`;
 *   in-process: `run.extensionPaths`, the overlay's own files — never a copy in
 *   the checkout, since the harness process loads them).
 */

/**
 * The env var a container's agentic-pi reads its PiRunConfig JSON from
 * (agentic-pi's CLI contract; `--pi-config <json>` wins over it).
 */
export { PI_CONFIG_ENV } from "agentic-pi/dist/pi-config.js";

/** What dispatch freezes: {@link resolvePiForWorkflow}'s answer less the hosts (installed at boot). */
export interface FrozenPiConfig {
  /** `extensionPaths` holds extension NAMES. */
  run: PiRunConfig;
  envVars: string[];
  oauthServers: string[];
  /**
   * Each OAuth server's client settings as dispatch saw them (no secret —
   * `clientSecret` is a `${VAR}`). Absent on a run frozen before this was
   * recorded: the live block is used then, once its url still matches.
   */
  oauth?: Record<string, PiMcpOAuthConfig>;
}

/** The workflow's frozen pi config, or undefined when it gives a turn nothing (no var is written). */
export function frozenPiConfigFor(pi: PiConfig, workflowName: string): FrozenPiConfig | undefined {
  const resolved = resolvePiForWorkflow(pi, workflowName);
  if (isEmptyPiRun(resolved)) return undefined;
  return {
    run: resolved.run,
    envVars: resolved.envVars,
    oauthServers: resolved.oauthServers,
    ...(resolved.oauthServers.length > 0 ? { oauth: resolved.oauth } : {}),
  };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Read a frozen config back off a run's vars / ExecutorConfig. Malformed ⇒ undefined (no pi config). */
export function readFrozenPiConfig(raw: unknown): FrozenPiConfig | undefined {
  if (!isPlainObject(raw) || !isPlainObject(raw.run)) return undefined;
  if (!isStringArray(raw.envVars) || !isStringArray(raw.oauthServers)) return undefined;
  if (raw.oauth !== undefined && !isPlainObject(raw.oauth)) return undefined;
  return {
    run: raw.run as PiRunConfig,
    envVars: raw.envVars,
    oauthServers: raw.oauthServers,
    ...(raw.oauth !== undefined ? { oauth: raw.oauth as Record<string, PiMcpOAuthConfig> } : {}),
  };
}

/** A server or extension the harness left out of the turn, and why. */
export interface PiTurnDrop {
  kind: "mcp" | "extension";
  name: string;
  reason: string;
}

export interface PiTurn {
  /** No secrets. `extensionPaths` unset — see {@link PiTurn.extensionPaths}. */
  run: PiRunConfig;
  /** Secret values: `${VAR}`s and `LASTLIGHT_MCP_TOKEN_<NAME>`s. */
  env: Record<string, string>;
  /** Sandbox-visible paths of the staged extensions. */
  extensionPaths: string[];
  dropped: PiTurnDrop[];
}

export interface PreparePiTurnDeps {
  /** The harness env `${VAR}`s resolve from (process.env). */
  env: NodeJS.ProcessEnv;
  /** The installed OAuth token provider (`getMcpTokenProvider()`); none ⇒ every OAuth server dropped. */
  tokenProvider: McpTokenProvider | undefined;
  /**
   * The server of that name in the LIVE config. An OAuth server is signed in
   * with its FROZEN url + oauth block, but only while the live config still
   * has an OAuth server of that name at that url — one the operator removed or
   * repointed since dispatch is left out, so a parked run can't keep using a
   * sign-in the operator withdrew.
   */
  liveServer: (server: string) => PiMcpServerConfig | undefined;
  /** Seconds a token must stay valid for: the turn's timeout plus a margin. */
  minValiditySeconds: number;
  /** Host path of extension `name` in the overlay, or undefined. */
  extensionFile: (name: string) => string | undefined;
  /** Stage the host paths for this turn; returns sandbox-visible paths. */
  stageExtensions: (hostPaths: string[]) => string[] | undefined;
}

/**
 * A value no credential channel can carry: docker `exec -e` / smol
 * `--secret-env` refuse it (`credentialSpawnEnv` throws), which would fail
 * every turn rather than the one server that names it.
 */
const UNCARRIABLE_RE = /[\n\r\0]/;

/** The `${VAR}`s a run server's env / headers name. */
function serverVarRefs(server: Record<string, unknown>): string[] {
  const values = [server.env, server.headers].flatMap((m) =>
    isPlainObject(m) ? Object.values(m).filter((v): v is string => typeof v === "string") : [],
  );
  return values.flatMap(templateVarRefs);
}

/** Resolve one turn's pi config. Never throws for a missing token or file: it drops and reports. */
export async function preparePiTurn(frozen: FrozenPiConfig, deps: PreparePiTurnDeps): Promise<PiTurn> {
  const { extensionPaths: extensionNames, ...rest } = frozen.run;
  const run: PiRunConfig = { ...rest };
  const env: Record<string, string> = {};
  const dropped: PiTurnDrop[] = [];
  const servers: Record<string, Record<string, unknown>> = { ...(run.mcpServers ?? {}) };
  const drop = (name: string, reason: string) => {
    if (!(name in servers)) return;
    delete servers[name];
    dropped.push({ kind: "mcp", name, reason });
  };

  // Static `${VAR}` secrets. An unset one is left unresolved: agentic-pi marks
  // that server failed, and the run goes on. One holding a newline, CR or NUL
  // is never handed over, and every server naming it is left out.
  for (const name of frozen.envVars) {
    const value = deps.env[name];
    if (typeof value !== "string" || value.length === 0) continue;
    registerSecret(value, { pinned: true });
    if (UNCARRIABLE_RE.test(value)) {
      for (const [server, cfg] of Object.entries(servers)) {
        if (serverVarRefs(cfg).includes(name)) {
          drop(server, `env: \${${name}} holds a newline, carriage return or NUL, which no credential channel carries`);
        }
      }
      continue;
    }
    env[name] = value;
  }

  // OAuth servers: a current access token each, or the server is left out.
  for (const name of frozen.oauthServers) {
    const server = servers[name];
    if (!server) continue;
    const url = typeof server.url === "string" ? server.url : "";
    const live = deps.liveServer(name);
    if (!live || live.enabled === false || live.oauth === undefined || live.url !== url) {
      drop(name, "oauth: the server is no longer configured with this url; the run keeps no sign-in the operator withdrew");
      continue;
    }
    const oauth = frozen.oauth?.[name] ?? live.oauth;
    // A grant is keyed on the block's scope / client / metadata URL; a run
    // frozen under another block than the live one keeps none of it (the
    // operator's change withdrew that grant, and its refresh token with it).
    if (mcpOAuthFingerprint(oauth) !== mcpOAuthFingerprint(live.oauth)) {
      drop(name, "oauth: the server's oauth settings changed since dispatch; the run keeps no sign-in the operator withdrew");
      continue;
    }
    let token: string | undefined;
    let reason = "oauth: not signed in";
    if (!deps.tokenProvider) {
      reason = "oauth: no MCP sign-in provider is installed";
    } else {
      try {
        token = await deps.tokenProvider(name, { url, oauth }, { minValiditySeconds: deps.minValiditySeconds });
      } catch (err) {
        reason = `oauth: ${redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200)}`;
      }
    }
    if (token && UNCARRIABLE_RE.test(token)) {
      registerSecret(token);
      token = undefined;
      reason = "oauth: the access token holds a newline, carriage return or NUL, which no credential channel carries";
    }
    if (token) {
      registerSecret(token);
      env[mcpTokenEnvName(name)] = token;
    } else {
      drop(name, reason);
    }
  }
  if (Object.keys(servers).length > 0) run.mcpServers = servers;
  else delete run.mcpServers;

  // Extensions: the overlay's file for each name, staged per backend.
  const hostPaths: string[] = [];
  for (const name of extensionNames ?? []) {
    const file = deps.extensionFile(name);
    if (file) hostPaths.push(file);
    else dropped.push({ kind: "extension", name, reason: "no such extension in the overlay's pi/extensions" });
  }
  const extensionPaths = hostPaths.length > 0 ? (deps.stageExtensions(hostPaths) ?? []) : [];

  return { run, env, extensionPaths, dropped };
}

/** Whether a turn's run config gives agentic-pi anything. */
export function hasPiRun(run: PiRunConfig): boolean {
  return Object.keys(run).length > 0;
}

/**
 * The servers the harness dropped, folded into the turn's `mcp` extension
 * status, so the execution row says which servers the turn had and which it
 * didn't, and why. Creates the entry when agentic-pi reported none (every
 * server dropped).
 */
export function withDroppedServers(
  extensions: ExtensionStatusMap | undefined,
  dropped: readonly PiTurnDrop[],
): ExtensionStatusMap | undefined {
  const mcpDrops = dropped.filter((d) => d.kind === "mcp");
  if (mcpDrops.length === 0) return extensions;
  const out: ExtensionStatusMap = { ...(extensions ?? {}) };
  const current = out.mcp ?? { status: "skipped", reason: "oauth-unavailable" };
  out.mcp = {
    ...current,
    servers: [
      ...(current.servers ?? []),
      ...mcpDrops.map((d) => ({ name: d.name, state: "skipped", tools: 0, error: d.reason })),
    ],
  };
  return out;
}
