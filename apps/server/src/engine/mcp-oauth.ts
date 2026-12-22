import {
  completeMcpSignIn,
  discoverOAuthServerInfo,
  OAuthError,
  OAuthIssuerMismatchError,
  refreshAuthorization,
  responseFromRedirectUrl,
  selectResource,
  startMcpSignIn,
  type McpAuthorizationResponse,
  type McpOAuthServerStore,
  type McpOAuthState,
  type McpSignInOptions,
  type McpSignInRedirect,
  type OAuthClientInformationMixed,
  type OAuthTokens,
} from "@earendil-works/pi-mcp/oauth";
import type { PiMcpOAuthConfig, PiMcpServerConfig } from "lastlight-shared/pi-config";
import { logger } from "../logging/logger.js";
import { redactSecrets, registerSecret } from "../security/secret-redaction.js";
import { McpAuthStore, mcpAuthKey, mcpOAuthFingerprint } from "./mcp-auth-store.js";
import type { McpOAuthServer, McpTokenProvider } from "./mcp-token-provider.js";

/**
 * MCP OAuth, harness-side: sign-in, the token store, refresh.
 *
 * The harness owns every step. An operator signs a server in once (dashboard
 * Config → Connections, or `lastlight mcp login <server>`), through the admin
 * API. The browser comes back either to the PUBLIC `GET /oauth/mcp/callback`,
 * which completes the sign-in, or (the CLI's default) to a loopback listener
 * the CLI runs, `http://127.0.0.1:<port>/callback`, and the CLI posts the URL
 * it caught to `/login/complete`. Tokens live in `$STATE_DIR/mcp-auth.json`
 * ({@link McpAuthStore}). Per turn, {@link McpOAuthService.accessToken} — the
 * provider installed at boot with `setMcpTokenProvider` — returns a current
 * access token, refreshing it first when it would expire inside the turn. A
 * turn receives only that access token (as a bearer header); the refresh token
 * and the client secret never leave this process.
 *
 * Built on pi-mcp's public `@earendil-works/pi-mcp/oauth` API:
 * `startMcpSignIn` / `completeMcpSignIn` split the sign-in across the two
 * requests, and `refreshAuthorization` is the refresh. pi-mcp's state store is
 * adapted onto ours per server, with an in-process lock as its refresh lock
 * (one harness process owns the store).
 *
 * The sign-in identity is the identity every run of every workflow that lists
 * the server acts as — so sign in with a service account, not a person.
 */

const log = logger("mcp-oauth");

/** The public route the authorization server redirects the browser to. */
export const MCP_CALLBACK_PATH = "/oauth/mcp/callback";

/**
 * The redirect URI of a PASTE sign-in (`lastlight mcp login --paste`), for an
 * authorization server that only accepts loopback redirect URIs. Nothing
 * listens there: the browser lands on an error page, and the operator copies
 * its address bar back to the CLI.
 */
export const MCP_LOOPBACK_REDIRECT = "http://127.0.0.1/callback";

/** The lowest and highest port a LOOPBACK sign-in may name (no privileged ports). */
export const MCP_LOOPBACK_PORT_MIN = 1024;
export const MCP_LOOPBACK_PORT_MAX = 65535;

/** Whether `port` is a port a loopback sign-in may name: an integer in 1024–65535. */
export function isMcpLoopbackPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= MCP_LOOPBACK_PORT_MIN && port <= MCP_LOOPBACK_PORT_MAX;
}

/**
 * The redirect URI of a LOOPBACK sign-in (`lastlight mcp login`, the CLI's
 * default): `http://127.0.0.1:<port>/callback`, where the CLI listens on an
 * ephemeral port of its own machine and catches the browser's redirect itself
 * (RFC 8252 §7.3, the native-client norm, and the only kind of redirect some
 * authorization servers accept in dynamic client registration). The CLI then
 * posts the URL it caught to `/login/complete`, as the paste path does.
 */
export function mcpLoopbackRedirect(port: number): string {
  if (!isMcpLoopbackPort(port)) {
    throw new McpOAuthRequestError(400, `loopbackPort must be an integer from ${MCP_LOOPBACK_PORT_MIN} to ${MCP_LOOPBACK_PORT_MAX}.`);
  }
  return `http://127.0.0.1:${port}/callback`;
}

/** The OAuth `client_name` a dynamic client registration uses unless `oauth.clientName` names another. */
export const MCP_CLIENT_NAME = "Last Light";

/** How long a started sign-in may wait for its browser step. */
const PENDING_TTL_MS = 10 * 60 * 1000;

/** Each refresh request's time limit. */
const REFRESH_TIMEOUT_MS = 30_000;

/** Each revocation request's time limit (logout waits for it). */
const REVOKE_TIMEOUT_MS = 10_000;

/** Hosts a revocation endpoint may use plain http on (pi-mcp's rule for its token endpoint). */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** A request the routes answer with `status` and `message` (never a secret). */
export class McpOAuthRequestError extends Error {
  constructor(
    readonly status: 400 | 404 | 502,
    message: string,
  ) {
    super(message);
    this.name = "McpOAuthRequestError";
  }
}

/** One configured MCP server, as `GET /admin/api/mcp` lists it. Never a secret value. */
export interface McpServerStatus {
  name: string;
  transport: "stdio" | "http";
  /** The server's URL (http only). */
  url?: string;
  /** `oauth`: the harness signs in; `env`: static `${VAR}` headers / env; `none`: neither. */
  auth: "oauth" | "env" | "none";
  enabled: boolean;
  /** OAuth only: whether tokens are stored. */
  signedIn?: boolean;
  /** OAuth only: when the stored access token expires (ISO), if the server said. */
  expiresAt?: string;
  /** OAuth only: whether a refresh token is stored, so an expired access token renews itself. */
  refreshable?: boolean;
  /** OAuth only: a sign-in was started and its browser step hasn't come back yet. */
  signInPending?: boolean;
  /** OAuth only: the last sign-in or refresh failure, since it last succeeded. */
  lastError?: string;
}

/** What `POST /admin/api/mcp/:server/login` answers. */
export type McpLoginStart =
  | { signedIn: true }
  | { signedIn: false; authorizationUrl: string; redirectUrl: string };

/** The query of the authorization server's redirect to the callback. */
export interface McpCallbackQuery {
  code?: string;
  state?: string;
  iss?: string;
  error?: string;
}

interface PendingSignIn {
  server: string;
  url: string;
  /** The redirect URI the sign-in started with (pass the same to the second half). */
  redirectUrl: string;
  authorization: McpSignInRedirect;
  expiresAt: number;
  /** The server's sign-out generation when this sign-in started; a logout since then voids it. */
  generation: number;
  /** The oauth block's fingerprint when this sign-in started; a change since then voids it. */
  fingerprint: string | undefined;
  /**
   * Whether the admin session that started this sign-in still holds. Checked
   * when it completes, so a sign-in started by a session since revoked (or
   * expired) cannot finish on the public callback. Absent with auth disabled.
   */
  sessionAlive?: () => boolean;
}

export interface McpOAuthServiceOptions {
  store: McpAuthStore;
  /** The LIVE configured servers (`getPiConfig().mcp.servers`). */
  servers: () => Record<string, PiMcpServerConfig>;
  /** The deployment's public base URL (`PUBLIC_URL`); unset ⇒ the admin request's own origin. */
  publicUrl?: string;
  /** The host env `oauth.clientSecret` `${VAR}`s resolve from. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** fetch for discovery + refresh (tests). Default the global. */
  fetch?: typeof globalThis.fetch;
  pendingTtlMs?: number;
}

const VAR_REF_RE = /\$\{([^}]*)\}/g;

export class McpOAuthService {
  private readonly store: McpAuthStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly pendingTtlMs: number;
  private readonly pending = new Map<string, PendingSignIn>();
  private readonly lastErrors = new Map<string, string>();
  private readonly locks = new Map<string, Promise<void>>();

  constructor(private readonly opts: McpOAuthServiceOptions) {
    this.store = opts.store;
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
    this.pendingTtlMs = opts.pendingTtlMs ?? PENDING_TTL_MS;
    this.pruneStaleGrants();
  }

  /**
   * Delete each OAuth server's grants made under another URL or oauth block
   * than the configured one (run when the config loads). A server no longer
   * configured keeps its entry: logout or re-adding it decides.
   */
  pruneStaleGrants(): void {
    for (const [name, s] of Object.entries(this.opts.servers())) {
      if (!s.url || !s.oauth) continue;
      try {
        const removed = this.store.pruneServer(name, mcpAuthKey(name, s.url, mcpOAuthFingerprint(s.oauth)));
        if (removed > 0) log.info("removed MCP grants made under an older server configuration", { server: name, removed });
      } catch (err) {
        log.warn("could not remove stale MCP grants", { server: name, err });
      }
    }
  }

  /** Whether any enabled server uses OAuth (the token provider is installed only then). */
  hasOAuthServers(): boolean {
    return Object.values(this.opts.servers()).some((s) => s.enabled !== false && s.url && s.oauth);
  }

  /** The {@link McpTokenProvider} to install with `setMcpTokenProvider`. */
  readonly tokenProvider: McpTokenProvider = (server, cfg, opts) => this.accessToken(server, cfg, opts);

  /** Every configured server and, for OAuth ones, its sign-in state. */
  list(): McpServerStatus[] {
    this.sweepPending();
    const pendingFor = new Set([...this.pending.values()].map((p) => p.server));
    return Object.entries(this.opts.servers())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, s]) => {
        const transport = s.url ? "http" : "stdio";
        const oauth = Boolean(s.url && s.oauth);
        const hasEnv = Object.keys(s.headers ?? {}).length > 0 || Object.keys(s.env ?? {}).length > 0;
        const out: McpServerStatus = {
          name,
          transport,
          ...(s.url ? { url: s.url } : {}),
          auth: oauth ? "oauth" : hasEnv ? "env" : "none",
          enabled: s.enabled !== false,
        };
        if (!oauth) return out;
        const state = this.store.get(name, s.url!, mcpOAuthFingerprint(s.oauth));
        out.signedIn = Boolean(state?.tokens?.access_token);
        out.refreshable = Boolean(state?.tokens?.refresh_token);
        if (state?.tokens && state.tokensExpireAt !== undefined) out.expiresAt = new Date(state.tokensExpireAt).toISOString();
        out.signInPending = pendingFor.has(name);
        const lastError = this.lastErrors.get(name);
        if (lastError) out.lastError = lastError;
        return out;
      });
  }

  /**
   * A current access token for `server`, refreshed first (under the server's
   * lock, so concurrent turns refresh once) when it expires within
   * `minValiditySeconds`. Registered with the redactor. Undefined when the
   * server is not signed in; throws — with no secret in the message — when a
   * needed refresh fails.
   */
  async accessToken(name: string, cfg: McpOAuthServer, opts: { minValiditySeconds: number }): Promise<string | undefined> {
    // A token with no known expiry (the sign-in answer had no `expires_in`)
    // is refreshed once when it can be — the refresh gives it one (see
    // refresh()) — rather than trusted forever and left to fail when it does
    // expire. With no refresh token there is nothing better to do than use it.
    const fresh = (s: McpOAuthState | undefined): boolean =>
      Boolean(s?.tokens?.access_token) &&
      (s!.tokensExpireAt === undefined
        ? !s!.tokens!.refresh_token
        : s!.tokensExpireAt - this.now() > requiredValidityMs(s!, opts.minValiditySeconds));

    const fp = mcpOAuthFingerprint(cfg.oauth);
    // Only the live block's grant: a caller holding an older url or block (a
    // run frozen before the operator changed it) gets no token and no refresh.
    const live = this.opts.servers()[name];
    if (!live || live.enabled === false || live.url !== cfg.url || mcpOAuthFingerprint(live.oauth) !== fp) return undefined;
    let state = this.store.get(name, cfg.url, fp);
    if (!state?.tokens?.access_token) return undefined;
    if (!fresh(state)) {
      state = await this.withLock(mcpAuthKey(name, cfg.url), async () => {
        // Another turn may have refreshed while this one waited for the lock.
        const current = this.store.get(name, cfg.url, fp);
        if (!current?.tokens?.access_token) return undefined;
        if (fresh(current)) return current;
        return this.refresh(name, cfg.url, cfg.oauth, current);
      });
      if (!state?.tokens?.access_token) return undefined;
      if (!fresh(state)) {
        log.warn("MCP access token is valid for less than the turn may run", { server: name });
      } else if (state.tokensExpireAt !== undefined && state.tokensExpireAt - this.now() < opts.minValiditySeconds * 1000) {
        log.debug("MCP access token lives shorter than the turn may run; a long turn may outlast it", { server: name });
      }
    }
    const token = state.tokens!.access_token;
    registerSecret(token);
    return token;
  }

  /**
   * Bumped by every logout. A sign-in records it when it starts and must still
   * see it when it completes: a callback that arrives while a logout is under
   * way (or queued behind one) cannot sign the server back in.
   */
  private readonly generations = new Map<string, number>();

  /**
   * Start a sign-in. A stored refresh token is tried first (no browser); else
   * the answer carries the authorization URL to open. The redirect URI is the
   * public callback by default; `loopbackPort` makes it
   * `http://127.0.0.1:<port>/callback` ({@link mcpLoopbackRedirect}, the CLI's
   * own listener) and `paste` the port-less {@link MCP_LOOPBACK_REDIRECT}.
   * Both loopback forms complete through {@link completeFromRedirectUrl},
   * which checks the URL against this sign-in's redirect URI, port included.
   * A stored client registered for another redirect URI is dropped (with its
   * tokens) and a new one registered: pi-mcp's `startMcpSignIn` keeps a
   * registered client only while its `redirect_uris` list the one asked for.
   * Runs under the server's lock, so its writes (a refreshed
   * grant, the new sign-in's `oauthState` / `codeVerifier`) never interleave
   * with a turn's refresh.
   */
  async startLogin(
    name: string,
    o: { baseUrl: string; paste?: boolean; loopbackPort?: number; sessionAlive?: () => boolean },
  ): Promise<McpLoginStart> {
    const { url, oauth } = this.oauthServer(name);
    this.sweepPending();
    const base = (this.opts.publicUrl || o.baseUrl).replace(/\/+$/, "");
    const redirectUrl =
      o.loopbackPort !== undefined
        ? mcpLoopbackRedirect(o.loopbackPort)
        : o.paste
          ? MCP_LOOPBACK_REDIRECT
          : `${base}${MCP_CALLBACK_PATH}`;
    let start;
    try {
      // The pending sign-in is recorded INSIDE the lock, as logout clears
      // pending sign-ins inside it: whichever runs second wins, so a logout
      // that arrives while this sign-in is starting leaves nothing that can
      // complete and sign the server back in.
      start = await this.withLock(mcpAuthKey(name, url), async () => {
        const s = await startMcpSignIn(this.signInOptions(name, url, oauth, redirectUrl));
        if (s.kind === "redirect") {
          // The store's pending state now belongs to this sign-in; an older
          // one for the same server can no longer complete.
          for (const [state, p] of this.pending) if (p.server === name) this.pending.delete(state);
          this.pending.set(s.state, {
            server: name,
            url,
            redirectUrl,
            authorization: s,
            expiresAt: this.now() + this.pendingTtlMs,
            generation: this.generations.get(name) ?? 0,
            fingerprint: mcpOAuthFingerprint(oauth),
            ...(o.sessionAlive ? { sessionAlive: o.sessionAlive } : {}),
          });
        }
        return s;
      });
    } catch (err) {
      throw this.failure(name, "sign-in could not start", err);
    }
    if (start.kind === "authorized") {
      this.lastErrors.delete(name);
      return { signedIn: true };
    }
    return { signedIn: false, authorizationUrl: start.authorizationUrl, redirectUrl: start.redirectUrl };
  }

  /** The public callback: complete the sign-in its `state` names. Returns the server. */
  async completeFromCallback(q: McpCallbackQuery): Promise<{ server: string }> {
    this.sweepPending();
    const pending = q.state ? this.pending.get(q.state) : undefined;
    if (!pending) throw new McpOAuthRequestError(400, "Unknown or expired sign-in. Start it again.");
    this.pending.delete(q.state!);
    if (q.error) {
      const why = `authorization was refused (${q.error.slice(0, 80)})`;
      this.lastErrors.set(pending.server, why);
      throw new McpOAuthRequestError(400, `The authorization server ${why}.`);
    }
    if (!q.code) throw new McpOAuthRequestError(400, "The redirect carries no authorization code.");
    await this.finish(pending, { code: q.code, state: q.state!, ...(q.iss ? { iss: q.iss } : {}) });
    return { server: pending.server };
  }

  /**
   * The loopback / paste path: complete `name`'s sign-in from the redirect URL
   * the browser landed on (caught by the CLI's loopback listener, or pasted).
   */
  async completeFromRedirectUrl(name: string, input: string): Promise<void> {
    this.oauthServer(name);
    this.sweepPending();
    let state: string | null;
    try {
      state = new URL(input).searchParams.get("state");
    } catch {
      throw new McpOAuthRequestError(400, "redirectUrl is not a URL.");
    }
    const pending = state ? this.pending.get(state) : undefined;
    if (!pending || pending.server !== name) {
      throw new McpOAuthRequestError(400, `No sign-in to "${name}" is waiting for that redirect. Start it again.`);
    }
    // Once a redirect for this sign-in is presented, the sign-in is spent —
    // completed or refused — as on the public callback.
    this.pending.delete(state!);
    let response: McpAuthorizationResponse;
    try {
      response = responseFromRedirectUrl(input, pending.authorization);
    } catch (err) {
      const why = `the sign-in was not completed (${safeMessage(err)})`;
      this.lastErrors.set(name, why);
      throw new McpOAuthRequestError(400, `That redirect URL does not complete the sign-in (${safeMessage(err)}).`);
    }
    await this.finish(pending, response);
  }

  /**
   * Forget `name`'s tokens and client registration. Returns whether anything
   * was stored. Waits for the server's lock, so a refresh already in flight
   * finishes first and cannot write the tokens back afterwards.
   *
   * The stored refresh and access tokens are then revoked at the
   * authorization server (RFC 7009) when its metadata names a
   * `revocation_endpoint`: an access token a turn already received stops
   * working there, not only here. Best effort — a failed revocation is logged
   * and the local sign-out stands.
   */
  async logout(name: string): Promise<boolean> {
    const { url, oauth } = this.oauthServer(name);
    let revocable: McpOAuthState | undefined;
    const removed = await this.withLock(mcpAuthKey(name, url), async () => {
      // Inside the lock: a sign-in starting concurrently records its pending
      // state under the same lock, so it is either cleared here or started
      // after this logout — never left to complete it.
      for (const [state, p] of this.pending) if (p.server === name) this.pending.delete(state);
      this.generations.set(name, (this.generations.get(name) ?? 0) + 1);
      this.lastErrors.delete(name);
      revocable = this.store.get(name, url, mcpOAuthFingerprint(oauth));
      return this.store.delete(name, url);
    });
    // After the local delete, so a slow or failing authorization server can
    // never leave the tokens usable here.
    if (revocable?.tokens) await this.revokeTokens(name, url, oauth, revocable);
    return removed;
  }

  /**
   * Revoke `state`'s refresh token, then its access token, at the
   * authorization server's `revocation_endpoint`. Skipped when the metadata
   * names none. Never throws; never logs a token.
   */
  private async revokeTokens(name: string, url: string, oauth: PiMcpOAuthConfig, state: McpOAuthState): Promise<void> {
    const fetchFn = this.opts.fetch ?? globalThis.fetch;
    let endpoint: URL;
    let headers: Headers;
    let clientParams: URLSearchParams;
    try {
      const metadata =
        state.discovery?.authorizationServerMetadata ??
        (
          await discoverOAuthServerInfo(url, {
            ...(oauth.authServerMetadataUrl ? { authorizationServerMetadataUrl: new URL(oauth.authServerMetadataUrl) } : {}),
            ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
            signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
          })
        ).authorizationServerMetadata;
      const raw = (metadata as Record<string, unknown> | undefined)?.revocation_endpoint;
      if (typeof raw !== "string" || raw === "") return;
      endpoint = new URL(raw);
      if (endpoint.protocol !== "https:" && !LOOPBACK_HOSTS.has(endpoint.hostname)) {
        log.warn("MCP token revocation skipped: the revocation endpoint is not https", { server: name });
        return;
      }
      const clientSecret = this.clientSecret(name, oauth);
      const client: OAuthClientInformationMixed | undefined = oauth.clientId
        ? { client_id: oauth.clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) }
        : state.clientInformation;
      headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
      clientParams = new URLSearchParams();
      if (client?.client_secret) {
        // As pi-mcp authenticates the token endpoint, so a server that accepts one accepts the other.
        headers.set("Authorization", `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`);
      } else if (client) {
        clientParams.set("client_id", client.client_id);
      }
    } catch (err) {
      log.warn("MCP token revocation skipped", { server: name, reason: describeError(err) });
      return;
    }
    const tokens: Array<[string | undefined, "refresh_token" | "access_token"]> = [
      [state.tokens?.refresh_token, "refresh_token"],
      [state.tokens?.access_token, "access_token"],
    ];
    for (const [token, hint] of tokens) {
      if (!token) continue;
      try {
        const body = new URLSearchParams(clientParams);
        body.set("token", token);
        body.set("token_type_hint", hint);
        const res = await fetchFn(endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS) });
        await res.body?.cancel();
        if (!res.ok) log.warn("MCP token revocation was refused", { server: name, tokenType: hint, status: res.status });
      } catch (err) {
        log.warn("MCP token revocation failed", { server: name, tokenType: hint, reason: describeError(err) });
      }
    }
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /** The OAuth server `name`: 404 when unknown, 400 when it isn't an OAuth server. */
  private oauthServer(name: string): { url: string; oauth: PiMcpOAuthConfig } {
    const servers = this.opts.servers();
    const server = Object.hasOwn(servers, name) ? servers[name] : undefined;
    if (!server) throw new McpOAuthRequestError(404, `No MCP server named "${name}" is configured.`);
    if (!server.url || !server.oauth) {
      throw new McpOAuthRequestError(400, `MCP server "${name}" does not use OAuth (pi.mcp.servers.${name}.oauth is unset).`);
    }
    return { url: server.url, oauth: server.oauth };
  }

  private async finish(pending: PendingSignIn, response: McpAuthorizationResponse): Promise<void> {
    // The server's config may have changed since the sign-in started.
    let current: { url: string; oauth: PiMcpOAuthConfig };
    try {
      current = this.oauthServer(pending.server);
    } catch (err) {
      throw err instanceof McpOAuthRequestError ? new McpOAuthRequestError(400, err.message) : err;
    }
    if (current.url !== pending.url) {
      throw new McpOAuthRequestError(400, `MCP server "${pending.server}" moved to another URL since the sign-in started. Start it again.`);
    }
    if (mcpOAuthFingerprint(current.oauth) !== pending.fingerprint) {
      throw new McpOAuthRequestError(400, `MCP server "${pending.server}" changed its oauth settings since the sign-in started. Start it again.`);
    }
    if (pending.sessionAlive && !pending.sessionAlive()) {
      log.warn("MCP sign-in refused: the session that started it has ended", { server: pending.server });
      throw new McpOAuthRequestError(400, "The dashboard session that started this sign-in has ended. Sign in to the dashboard and start it again.");
    }
    try {
      // Under the server's lock: the new grant is saved after any refresh of
      // the old one has written, never before it (the refresh would overwrite it).
      await this.withLock(mcpAuthKey(pending.server, current.url), () => {
        // Checked under the lock logout takes: a logout since this sign-in
        // started wins, even one the callback was queued behind.
        if ((this.generations.get(pending.server) ?? 0) !== pending.generation) {
          throw new McpOAuthRequestError(400, `MCP server "${pending.server}" was signed out since this sign-in started. Start it again.`);
        }
        return completeMcpSignIn({
          ...this.signInOptions(pending.server, current.url, current.oauth, pending.redirectUrl),
          authorization: pending.authorization,
          response,
        });
      });
    } catch (err) {
      if (err instanceof McpOAuthRequestError) throw err;
      throw this.failure(pending.server, "sign-in failed", err);
    }
    this.lastErrors.delete(pending.server);
    const state = this.store.get(pending.server, current.url, pending.fingerprint);
    if (state?.tokens?.access_token) registerSecret(state.tokens.access_token);
    log.info("MCP server signed in", { server: pending.server });
  }

  private signInOptions(name: string, url: string, oauth: PiMcpOAuthConfig, redirectUrl: string): McpSignInOptions {
    const clientSecret = this.clientSecret(name, oauth);
    return {
      serverUrl: url,
      store: this.serverStore(name, url, mcpOAuthFingerprint(oauth)),
      clientName: MCP_CLIENT_NAME,
      redirectUrl,
      settings: {
        ...(oauth.clientId ? { clientId: oauth.clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
        ...(oauth.scope ? { scope: oauth.scope } : {}),
        ...(oauth.clientName ? { clientName: oauth.clientName } : {}),
        ...(oauth.authServerMetadataUrl ? { authServerMetadataUrl: new URL(oauth.authServerMetadataUrl) } : {}),
      },
    };
  }

  /**
   * pi-mcp's per-server state store, over ours. Only a sign-in uses it, and a
   * sign-in holds the server's lock for its whole run, so that lock is already
   * pi-mcp's refresh lock: `withRefreshLock` runs `fn` directly (taking the
   * non-reentrant lock again would deadlock).
   */
  private serverStore(name: string, url: string, fingerprint: string | undefined): McpOAuthServerStore {
    return {
      load: () => this.store.get(name, url, fingerprint),
      save: (state) => this.store.put(name, url, state, fingerprint),
      withRefreshLock: (fn) => fn(),
    };
  }

  /** `oauth.clientSecret`, its `${VAR}`s resolved from the host env. Registered with the redactor. */
  private clientSecret(name: string, oauth: PiMcpOAuthConfig): string | undefined {
    if (oauth.clientSecret === undefined) return undefined;
    const missing: string[] = [];
    const value = oauth.clientSecret.replace(VAR_REF_RE, (_, v: string) => {
      const resolved = this.env[v];
      if (!resolved) missing.push(v);
      return resolved ?? "";
    });
    if (missing.length > 0) {
      throw new McpOAuthRequestError(
        400,
        `pi.mcp.servers.${name}.oauth.clientSecret references ${missing.map((m) => `\${${m}}`).join(", ")}, which the harness env does not set.`,
      );
    }
    registerSecret(value, { pinned: true });
    return value;
  }

  /**
   * Refresh `state`'s tokens and persist them. Call under the server's lock.
   * The write merges into the store as it is AFTER the round trip, and only
   * while the store still holds the refresh token this refresh spent: if the
   * grant changed meanwhile (signed out, signed in again, restored by hand),
   * that newer state stands and is returned instead.
   */
  private async refresh(name: string, url: string, oauth: PiMcpOAuthConfig, state: McpOAuthState): Promise<McpOAuthState | undefined> {
    const refreshToken = state.tokens?.refresh_token;
    if (!refreshToken) {
      const why = "the access token expired and no refresh token is stored; sign in again";
      this.lastErrors.set(name, why);
      throw new Error(`MCP server "${name}": ${why}`);
    }
    registerSecret(refreshToken);
    const fetchFn = this.opts.fetch;
    try {
      const clientSecret = this.clientSecret(name, oauth);
      const discovery = state.discovery?.authorizationServerUrl
        ? state.discovery
        : await discoverOAuthServerInfo(url, {
            ...(oauth.authServerMetadataUrl ? { authorizationServerMetadataUrl: new URL(oauth.authServerMetadataUrl) } : {}),
            ...(fetchFn ? { fetch: fetchFn } : {}),
            signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
          });
      const client: OAuthClientInformationMixed | undefined = oauth.clientId
        ? { client_id: oauth.clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) }
        : state.clientInformation;
      if (!client) throw new Error("no registered OAuth client is stored; sign in again");
      const resource = selectResource(url, discovery.resourceMetadata);
      const tokens = await refreshAuthorization(discovery.authorizationServerUrl, {
        ...(discovery.authorizationServerMetadata ? { metadata: discovery.authorizationServerMetadata } : {}),
        clientInformation: client,
        ...(resource ? { resource } : {}),
        refreshToken,
        ...(fetchFn ? { fetch: fetchFn } : {}),
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
      const merged: OAuthTokens = { ...tokens };
      // A refresh may answer without a new refresh token (OAuth allows it):
      // the one just used stays valid. pi-mcp's refreshAuthorization already
      // carries it over; kept here too so a dependency change can't sign the
      // server out at the next expiry.
      if (!merged.refresh_token) merged.refresh_token = refreshToken;
      // `expires_in` is optional in OAuth. Without one the token still
      // expires — just unannounced — so assume the previous token's lifetime,
      // else an hour, and refresh on that schedule rather than never.
      if (merged.expires_in === undefined) merged.expires_in = state.tokens?.expires_in ?? ASSUMED_TOKEN_LIFETIME_SECONDS;
      // A refresh keeps the granted scope; a response naming none means that one.
      if (merged.scope === undefined && state.tokens?.scope !== undefined) merged.scope = state.tokens.scope;
      const fp = mcpOAuthFingerprint(oauth);
      const latest = this.store.get(name, url, fp);
      if (latest?.tokens?.refresh_token !== refreshToken) {
        log.info("MCP sign-in changed during a token refresh; keeping the newer state", { server: name });
        return latest;
      }
      const next: McpOAuthState = { ...latest, tokens: merged };
      next.tokensExpireAt = this.now() + merged.expires_in! * 1000;
      this.store.put(name, url, next, fp);
      registerSecret(merged.access_token);
      if (merged.refresh_token) registerSecret(merged.refresh_token);
      this.lastErrors.delete(name);
      log.info("MCP access token refreshed", { server: name });
      return next;
    } catch (err) {
      if (err instanceof OAuthError && err.code === "invalid_grant") {
        // The grant is gone (revoked, or the refresh token expired): the stored
        // tokens are dead, so the server reads as signed out.
        const fp = mcpOAuthFingerprint(oauth);
        const latest = this.store.get(name, url, fp);
        if (latest?.tokens?.refresh_token === refreshToken) {
          const cleared: McpOAuthState = { ...latest };
          delete cleared.tokens;
          delete cleared.tokensExpireAt;
          this.store.put(name, url, cleared, fp);
        }
      }
      const why = `token refresh failed: ${describeError(err)}`;
      this.lastErrors.set(name, why);
      log.warn("MCP token refresh failed", { server: name, reason: why });
      throw new Error(`MCP server "${name}": ${why}`);
    }
  }

  /** Record a sign-in failure and turn it into a route answer. */
  private failure(name: string, what: string, err: unknown): McpOAuthRequestError {
    if (err instanceof McpOAuthRequestError) return err;
    const why = `${what}: ${describeError(err)}`;
    this.lastErrors.set(name, why);
    log.warn("MCP sign-in failed", { server: name, reason: why });
    return new McpOAuthRequestError(502, why);
  }

  private sweepPending(): void {
    const now = this.now();
    for (const [state, p] of this.pending) if (p.expiresAt <= now) this.pending.delete(state);
  }

  /** Run `fn` alone for `key` in this process. */
  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
}

/** The lifetime assumed for an access token whose grant named none (`expires_in` is optional in OAuth). */
const ASSUMED_TOKEN_LIFETIME_SECONDS = 3600;

/**
 * How long (ms) an access token must still be valid to be used without a
 * refresh: `minValiditySeconds` (the turn's timeout plus a margin), capped at
 * half the token's own lifetime when that is shorter. Uncapped, a token that
 * lives 10 minutes against a ~35-minute turn budget is refreshed on every
 * turn, and every turn queued on the lock refreshes it again.
 */
export function requiredValidityMs(state: McpOAuthState, minValiditySeconds: number): number {
  const want = minValiditySeconds * 1000;
  const lifetimeSeconds = state.tokens?.expires_in;
  if (typeof lifetimeSeconds !== "number" || !(lifetimeSeconds > 0)) return want;
  return Math.min(want, (lifetimeSeconds * 1000) / 2);
}

/** A failure, as words safe to show and store: the OAuth error code, never a response body or token. */
function describeError(err: unknown): string {
  if (err instanceof OAuthError) return `the authorization server answered ${err.code}`;
  if (err instanceof OAuthIssuerMismatchError) return "the authorization server's issuer does not match its metadata";
  return safeMessage(err);
}

/** An error message, redacted and bounded. */
function safeMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return redactSecrets(msg).slice(0, 200);
}
