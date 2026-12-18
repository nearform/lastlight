import {
  isEmptyPiRun,
  mcpTokenEnvName,
  resolvePiForWorkflow,
  type PiConfig,
  type PiMcpOAuthConfig,
  type PiRunConfig,
} from "lastlight-shared/pi-config";
import type { ExtensionStatusMap } from "lastlight-workflow-engine";
import { registerSecret, redactSecrets } from "../../security/secret-redaction.js";
import type { McpTokenProvider } from "../mcp-token-provider.js";

/**
 * The pi configuration of one agent turn: what dispatch froze, made concrete.
 *
 * Dispatch freezes the workflow's {@link FrozenPiConfig} into the run's vars
 * (harness-owned `piConfig`); each turn {@link preparePiTurn} resolves the
 * `${VAR}` values from the harness env, asks the OAuth seam for each OAuth
 * server's token, stages the extensions, and returns the three things the
 * orchestrator delivers:
 *
 * - `run` — the PiRunConfig, NO secrets (containers: `AGENTIC_PI_PI_CONFIG`;
 *   in-process: `RunAgentOpts.piConfig`);
 * - `env` — the secret values (containers: `credentialEnv`; in-process:
 *   `RunAgentOpts.piEnv`), every one registered with the redactor;
 * - `extensionPaths` — sandbox-visible staged paths (containers: `--extension`;
 *   in-process: `run.extensionPaths`).
 */

/**
 * The env var a container's agentic-pi reads its PiRunConfig JSON from
 * (agentic-pi's CLI contract; `--pi-config <json>` wins over it). Spelled here
 * until agentic-pi exports the constant, as `COMMAND_POLICY_ENV` is.
 */
export const PI_CONFIG_ENV = "AGENTIC_PI_PI_CONFIG";

/** What dispatch freezes: {@link resolvePiForWorkflow}'s answer less the hosts (installed at boot). */
export interface FrozenPiConfig {
  /** `extensionPaths` holds extension NAMES. */
  run: PiRunConfig;
  envVars: string[];
  oauthServers: string[];
}

/** The workflow's frozen pi config, or undefined when it gives a turn nothing (no var is written). */
export function frozenPiConfigFor(pi: PiConfig, workflowName: string): FrozenPiConfig | undefined {
  const resolved = resolvePiForWorkflow(pi, workflowName);
  if (isEmptyPiRun(resolved)) return undefined;
  return { run: resolved.run, envVars: resolved.envVars, oauthServers: resolved.oauthServers };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Read a frozen config back off a run's vars / ExecutorConfig. Malformed ⇒ undefined (no pi config). */
export function readFrozenPiConfig(raw: unknown): FrozenPiConfig | undefined {
  if (!isPlainObject(raw) || !isPlainObject(raw.run)) return undefined;
  if (!isStringArray(raw.envVars) || !isStringArray(raw.oauthServers)) return undefined;
  return { run: raw.run as PiRunConfig, envVars: raw.envVars, oauthServers: raw.oauthServers };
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
  /** The LIVE oauth block of a server (the frozen run config has it stripped). */
  oauthConfigFor: (server: string) => PiMcpOAuthConfig | undefined;
  /** Seconds a token must stay valid for: the turn's timeout plus a margin. */
  minValiditySeconds: number;
  /** Host path of extension `name` in the overlay, or undefined. */
  extensionFile: (name: string) => string | undefined;
  /** Stage the host paths for this turn; returns sandbox-visible paths. */
  stageExtensions: (hostPaths: string[]) => string[] | undefined;
}

/** Resolve one turn's pi config. Never throws for a missing token or file: it drops and reports. */
export async function preparePiTurn(frozen: FrozenPiConfig, deps: PreparePiTurnDeps): Promise<PiTurn> {
  const { extensionPaths: extensionNames, ...rest } = frozen.run;
  const run: PiRunConfig = { ...rest };
  const env: Record<string, string> = {};
  const dropped: PiTurnDrop[] = [];

  // Static `${VAR}` secrets. An unset one is left unresolved: agentic-pi marks
  // that server failed, and the run goes on.
  for (const name of frozen.envVars) {
    const value = deps.env[name];
    if (typeof value === "string" && value.length > 0) {
      registerSecret(value, { pinned: true });
      env[name] = value;
    }
  }

  // OAuth servers: a current access token each, or the server is left out.
  if (frozen.oauthServers.length > 0 && run.mcpServers) {
    const servers = { ...run.mcpServers };
    for (const name of frozen.oauthServers) {
      const server = servers[name];
      if (!server) continue;
      const url = typeof server.url === "string" ? server.url : "";
      let token: string | undefined;
      let reason = "oauth: not signed in";
      if (!deps.tokenProvider) {
        reason = "oauth: no MCP sign-in provider is installed";
      } else {
        try {
          token = await deps.tokenProvider(name, { url, oauth: deps.oauthConfigFor(name) ?? {} }, {
            minValiditySeconds: deps.minValiditySeconds,
          });
        } catch (err) {
          reason = `oauth: ${redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200)}`;
        }
      }
      if (token) {
        registerSecret(token);
        env[mcpTokenEnvName(name)] = token;
      } else {
        delete servers[name];
        dropped.push({ kind: "mcp", name, reason });
      }
    }
    if (Object.keys(servers).length > 0) run.mcpServers = servers;
    else delete run.mcpServers;
  }

  // Extensions: the overlay's file for each name, staged into the workspace.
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
