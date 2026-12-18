import type { PiMcpOAuthConfig } from "lastlight-shared/pi-config";

/**
 * THE seam between an agent turn and MCP OAuth.
 *
 * A turn never signs in: the harness owns login, the token store and refresh
 * (the MCP OAuth module, `mcp-oauth.ts`, installs a provider here at boot). Per
 * turn the orchestrator asks the installed provider for a current access token
 * for each OAuth server the workflow uses (`pi-turn.ts` → `preparePiTurn`), and
 * hands it to the turn as `LASTLIGHT_MCP_TOKEN_<NAME>` on the credential
 * channel. A refresh token never enters a sandbox.
 *
 * Default: no provider. Then — and whenever a provider returns no token or
 * throws — the server is LEFT OUT of the turn and a warning is recorded on the
 * turn's execution (`extensionStatus.mcp.servers[]`, `state: "skipped"`). A
 * turn without one of its MCP servers is degraded, not failed.
 */

/** What the provider needs to find (or refresh) a server's token. */
export interface McpOAuthServer {
  /** The server's URL: with its name, the token store's key. */
  url: string;
  /** The server's harness-side OAuth client settings (`clientSecret` is a `${VAR}` reference). */
  oauth: PiMcpOAuthConfig;
}

/**
 * Resolve a current access token for `server`, refreshing it when it expires
 * within `minValiditySeconds` (the turn's timeout plus a margin). Registers the
 * token with the redactor. Returns undefined when the server is not signed in.
 */
export type McpTokenProvider = (
  server: string,
  cfg: McpOAuthServer,
  opts: { minValiditySeconds: number },
) => Promise<string | undefined>;

let provider: McpTokenProvider | undefined;

/** Install the provider (the OAuth module, at boot), or `undefined` to remove it. */
export function setMcpTokenProvider(fn: McpTokenProvider | undefined): void {
  provider = fn;
}

/** The installed provider, if any. */
export function getMcpTokenProvider(): McpTokenProvider | undefined {
  return provider;
}
