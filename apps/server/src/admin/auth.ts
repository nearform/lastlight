import crypto from "node:crypto";
import type { Context, Next } from "hono";
import type { TriggerActorType } from "../state/db.js";
import type { OneTimeCodes } from "./one-time-codes.js";

/** How a session signed in. A token carries it; it must be enabled NOW to count. */
export type LoginMethod = "password" | "slack" | "github";

/** A token's lifetime. Short, so a refresh (which re-checks the identity) is frequent. */
export const TOKEN_TTL_SECONDS = 60 * 60 * 12; // 12 hours

/**
 * Grace window past `exp` in which a token can still be *refreshed* (but not
 * used to authenticate a normal request). Lets an active user whose token
 * lapsed briefly slide their session forward via the refresh route instead of
 * being bounced back through a full login. Beyond this, they must re-login.
 * It never reaches past {@link SESSION_MAX_AGE_SECONDS}.
 */
export const REFRESH_GRACE_SECONDS = 60 * 60 * 24 * 7; // 7 days

/**
 * The absolute ceiling on a session: `sessionStart` is set at sign-in and
 * carried unchanged across refreshes, and no token — fresh or refreshed —
 * outlives it. Past it the user signs in again.
 */
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

/** Clock skew tolerated on a token's `sessionStart`. */
const CLOCK_SKEW_SECONDS = 60;

/**
 * The "revoke all sessions" switch: an opaque value every token carries. A
 * token whose epoch differs from {@link SessionEpoch.current} is dead. The
 * production store (`openSessionEpoch`, `admin-secret.ts`) keeps it in
 * `$STATE_DIR/session-epoch`; {@link memorySessionEpoch} serves tests.
 */
export interface SessionEpoch {
  current(): string;
  /** Replace the epoch, signing every session out. Returns the new value. */
  bump(): string;
  /**
   * Call `listener` after every {@link bump} (the new value is already
   * current). Open streams use it to end at once on revoke-all. Returns the
   * unsubscribe.
   */
  onBump(listener: () => void): () => void;
}

/** Listeners for {@link SessionEpoch.onBump}; shared by both epoch stores. */
export function epochBumpListeners(): { add(listener: () => void): () => void; notify(): void } {
  const listeners = new Set<() => void>();
  return {
    add: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      for (const l of [...listeners]) {
        try {
          l();
        } catch {
          /* one listener's failure must not stop the others */
        }
      }
    },
  };
}

/** An in-memory {@link SessionEpoch}: deterministic start, so tests can mint against it. */
export function memorySessionEpoch(initial = "0"): SessionEpoch {
  let value = initial;
  const bumps = epochBumpListeners();
  return {
    current: () => value,
    bump: () => {
      value = crypto.randomBytes(16).toString("hex");
      bumps.notify();
      return value;
    },
    onBump: bumps.add,
  };
}

/**
 * Thrown by {@link createToken} when the session being renewed carries an
 * epoch other than the current one: a revoke-all landed while the refresh was
 * re-checking the identity, so the session is dead and is not renewed.
 */
export class StaleSessionEpochError extends Error {
  constructor() {
    super("the session was revoked while it was being renewed");
    this.name = "StaleSessionEpochError";
  }
}

/**
 * Everything a token is signed and checked against, resolved once at boot and
 * shared by the admin API and `/api/*`. A token is valid only while all of it
 * still agrees with the token: the key (`ADMIN_SECRET`, plus the current
 * `ADMIN_PASSWORD` for password sessions), the login method still enabled, the
 * auth mode, and the session epoch.
 */
export interface TokenKeys {
  secret: string;
  mode: AuthMode;
  /** The login methods configured now. Empty unless mode is "on". */
  methods: ReadonlySet<LoginMethod>;
  adminPassword?: string;
  epoch: SessionEpoch;
}

/** The login settings {@link authIsEnabled} and {@link resolveAuthMode} read. */
export interface LoginMethodOptions {
  adminPassword?: string;
  slackOAuthClientId?: string;
  slackOAuthClientSecret?: string;
  /** The Slack workspace (team id or domain) allowed to sign in, or `*` for any. */
  slackAllowedWorkspace?: string;
  githubOAuthClientId?: string;
  githubOAuthClientSecret?: string;
  githubAllowedOrg?: string;
}

/** The login methods configured — the same gates as {@link authIsEnabled}. */
export function enabledLoginMethods(opts: LoginMethodOptions): Set<LoginMethod> {
  const methods = new Set<LoginMethod>();
  if (opts.adminPassword) methods.add("password");
  if (slackLoginEnabled(opts)) methods.add("slack");
  if (opts.githubOAuthClientId && opts.githubOAuthClientSecret && opts.githubAllowedOrg) methods.add("github");
  return methods;
}

/**
 * Whether Slack sign-in is enabled: the client id and secret AND an allowed
 * workspace, which may be an explicit `*`. Like GitHub without an allowed org,
 * Slack without one stays off rather than admitting every workspace.
 */
export function slackLoginEnabled(opts: LoginMethodOptions): boolean {
  return Boolean(opts.slackOAuthClientId && opts.slackOAuthClientSecret && opts.slackAllowedWorkspace?.trim());
}

/**
 * Whether a Slack identity signed in through the allowed workspace. `allowed`
 * is a team id, a team domain, or `*` (any workspace); unset allows none.
 */
export function slackWorkspaceAllowed(allowed: string | undefined, teamId?: string, teamDomain?: string): boolean {
  const want = allowed?.trim();
  if (!want) return false;
  if (want === "*") return true;
  return (Boolean(teamId) && teamId === want) || (Boolean(teamDomain) && teamDomain === want);
}

/** Build the {@link TokenKeys} for a boot. `epoch` defaults to an in-memory one (tests). */
export function tokenKeys(
  opts: LoginMethodOptions & { secret: string; authDisabled?: boolean; epoch?: SessionEpoch },
): TokenKeys {
  return {
    secret: opts.secret,
    mode: resolveAuthMode(opts),
    methods: enabledLoginMethods(opts),
    adminPassword: opts.adminPassword || undefined,
    epoch: opts.epoch ?? memorySessionEpoch(),
  };
}

/**
 * The HMAC key a token of `method` is signed with, or null when none can be.
 * Password sessions are bound to a hash of the current password, so changing
 * `ADMIN_PASSWORD` ends them; every key derives from `ADMIN_SECRET`, so
 * rotating it ends everything.
 */
function signingKey(keys: TokenKeys, method: LoginMethod | undefined): Buffer | null {
  // An empty key signs nothing anyone couldn't sign; boot never resolves one,
  // and this keeps a mis-wired caller from accepting such a token.
  if (!keys.secret) return null;
  if (method === "password") {
    if (!keys.adminPassword) return null;
    const pwHash = crypto.createHash("sha256").update(keys.adminPassword).digest("hex");
    return crypto.createHmac("sha256", keys.secret).update(`pw:${pwHash}`).digest();
  }
  return crypto.createHmac("sha256", keys.secret).update("session:v2").digest();
}

/** What a Slack session carries so a refresh can re-check the user (see `session-recheck.ts`). */
export interface SlackIdentity {
  slackUserId?: string;
  slackTeamId?: string;
  slackTeamDomain?: string;
}

/**
 * Mint a token. `sessionStart` defaults to now (a sign-in); a refresh passes
 * the old token's so the 30-day ceiling holds. `exp` never passes the ceiling.
 * A refresh also passes the renewed token's epoch as `expectEpoch`: the new
 * token is stamped with the current epoch, so a mismatch (a revoke-all landed
 * meanwhile) throws {@link StaleSessionEpochError} instead of minting.
 */
export function createToken(
  keys: TokenKeys,
  method?: LoginMethod,
  login?: string,
  extra: { sessionStart?: number; expectEpoch?: string } & SlackIdentity = {},
): string {
  const key = signingKey(keys, method);
  if (!key) throw new Error(`cannot sign a ${method ?? "method-less"} token: no signing key`);
  if ("expectEpoch" in extra && extra.expectEpoch !== keys.epoch.current()) throw new StaleSessionEpochError();
  const now = Math.floor(Date.now() / 1000);
  const sessionStart = extra.sessionStart ?? now;
  const payload: TokenPayload = {
    exp: Math.min(now + TOKEN_TTL_SECONDS, sessionStart + SESSION_MAX_AGE_SECONDS),
    sessionStart,
    epoch: keys.epoch.current(),
  };
  if (method) payload.method = method;
  // The verified identity (issue #205) rides the token so actor-hardcoded
  // routes can attribute an action to a real person.
  if (login) payload.login = login;
  if (extra.slackUserId) payload.slackUserId = extra.slackUserId;
  if (extra.slackTeamId) payload.slackTeamId = extra.slackTeamId;
  if (extra.slackTeamDomain) payload.slackTeamDomain = extra.slackTeamDomain;
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", key).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sig}`;
}

/**
 * Verify the HMAC signature (with the key the payload's method selects) and
 * return the decoded payload, or null. Does NOT check expiry or claims.
 */
function verifySignature(token: string, keys: TokenKeys): TokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts as [string, string];
  const payload = decodeToken(token);
  if (!payload) return null;
  const key = signingKey(keys, payload.method);
  if (!key) return null;
  const expectedSig = crypto.createHmac("sha256", key).update(payloadB64).digest("base64url");
  if (
    expectedSig.length !== sig.length ||
    !crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(sig))
  ) {
    return null;
  }
  return payload;
}

/**
 * The checks every use of a token makes beyond its signature and `exp`: the
 * method is enabled now (a method-less token only in "disabled" mode), the
 * epoch is current, and the session is inside its 30-day ceiling.
 */
function claimsHold(payload: TokenPayload, keys: TokenKeys, now: number): boolean {
  if (keys.mode === "refuse") return false;
  if (payload.method === undefined) {
    if (keys.mode !== "disabled") return false;
  } else if (keys.mode !== "on" || !keys.methods.has(payload.method)) {
    return false;
  }
  if (payload.epoch !== keys.epoch.current()) return false;
  if (typeof payload.sessionStart !== "number") return false;
  if (payload.sessionStart > now + CLOCK_SKEW_SECONDS) return false;
  if (now - payload.sessionStart > SESSION_MAX_AGE_SECONDS) return false;
  return true;
}

/** The verified payload of a token good for a request now, or null. */
export function verifyToken(token: string, keys: TokenKeys): TokenPayload | null {
  const payload = verifySignature(token, keys);
  if (!payload) return null;
  const now = Math.floor(Date.now() / 1000);
  if (!claimsHold(payload, keys, now) || now >= payload.exp) return null;
  return payload;
}

/**
 * Like `verifyToken`, but also accepts a token that expired within the last
 * `REFRESH_GRACE_SECONDS` (never past the session ceiling). Used ONLY by the
 * refresh route, which re-checks the identity before minting. The signature
 * must still be valid (we minted it), so this can't be forged.
 */
export function verifyTokenForRefresh(token: string, keys: TokenKeys): TokenPayload | null {
  const payload = verifySignature(token, keys);
  if (!payload) return null;
  const now = Math.floor(Date.now() / 1000);
  if (!claimsHold(payload, keys, now) || now >= payload.exp + REFRESH_GRACE_SECONDS) return null;
  return payload;
}

export interface TokenPayload extends SlackIdentity {
  exp: number;
  /** When the session signed in (unix seconds); unchanged across refreshes. */
  sessionStart?: number;
  /** The session epoch at sign-in; see {@link SessionEpoch}. */
  epoch?: string;
  method?: LoginMethod;
  /** Verified identity carried across refresh (issue #205) — GitHub login, or
   *  a Slack-matched login. Absent for password / unmatched-Slack sessions. */
  login?: string;
}

/**
 * Decode a token's payload WITHOUT verifying its signature or expiry. Callers
 * that need authenticity use `verifyToken` / `verifyTokenForRefresh`, which
 * return the verified payload. Returns null if unparseable.
 */
export function decodeToken(token: string): TokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    if (typeof payload.exp !== "number") return null;
    const method = payload.method;
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    return {
      exp: payload.exp,
      sessionStart: typeof payload.sessionStart === "number" ? payload.sessionStart : undefined,
      epoch: str(payload.epoch),
      method:
        method === "password" || method === "slack" || method === "github" ? method : undefined,
      login: str(payload.login),
      slackUserId: str(payload.slackUserId),
      slackTeamId: str(payload.slackTeamId),
      slackTeamDomain: str(payload.slackTeamDomain),
    };
  } catch {
    return null;
  }
}

/**
 * Whether any login method is configured — an admin password OR a working OAuth
 * provider. The single source of truth for "is auth on", shared by the admin
 * dashboard and the `/api/*` trigger routes so they can't drift. The GitHub
 * gate, like the OAuth route, also requires an allowed-org to be set.
 */
export function authIsEnabled(opts: LoginMethodOptions): boolean {
  return enabledLoginMethods(opts).size > 0;
}

/**
 * How the admin API and `/api/*` gate a request, resolved ONCE at boot:
 *
 * - `"on"` — a login method is configured; every non-public route needs a token.
 * - `"disabled"` — no login method, and the operator opted into an open API with
 *   `LASTLIGHT_AUTH_DISABLED=true` (local development only).
 * - `"refuse"` — no login method and no opt-in: fail closed. The public routes
 *   still answer (so the dashboard can explain itself); everything else is 401.
 */
export type AuthMode = "on" | "disabled" | "refuse";

/** The error every refused request carries — names the settings that fix it. */
export const NO_LOGIN_METHOD_ERROR =
  "no login method configured — set ADMIN_PASSWORD or OAuth, or LASTLIGHT_AUTH_DISABLED=true";

/** Whether the env opts into an open API (`LASTLIGHT_AUTH_DISABLED=true`). */
export function authDisabledFromEnv(env: NodeJS.ProcessEnv): boolean {
  const v = env.LASTLIGHT_AUTH_DISABLED?.trim().toLowerCase();
  return v === "true" || v === "1";
}

/**
 * The one resolution of {@link AuthMode}. A configured login method always
 * wins: the opt-out can open an instance that has no way to log in, never one
 * that does.
 */
export function resolveAuthMode(opts: LoginMethodOptions & { authDisabled?: boolean }): AuthMode {
  if (authIsEnabled(opts)) return "on";
  return opts.authDisabled ? "disabled" : "refuse";
}

/**
 * The routes that answer without a token — EXACT full paths, never suffixes: a
 * suffix match also opens every route whose last segment is caller-controlled
 * (`…/:doc` named `auth-required`). Each appears mounted (`/admin/api/…`) and
 * bare (the sub-app on its own, as the route tests build it). The liveness
 * check is the mounted form only, as before.
 */
const PUBLIC_ROUTE_SUFFIXES = [
  "/token/refresh",
  "/auth-required",
  "/oauth/slack/authorize",
  "/oauth/slack/callback",
  "/oauth/github/authorize",
  "/oauth/github/callback",
  "/auth/exchange",
] as const;
export const PUBLIC_ADMIN_PATHS: ReadonlySet<string> = new Set([
  "/admin/api/health",
  ...PUBLIC_ROUTE_SUFFIXES,
  ...PUBLIC_ROUTE_SUFFIXES.map((p) => `/admin/api${p}`),
]);

/**
 * `/login` is matched as the password-login route itself (at the API root,
 * mounted or not), never as a suffix: `/admin/api/mcp/<server>/login` — an
 * admin-only MCP sign-in — ends in `/login` too.
 */
const LOGIN_PATH_RE = /^(\/admin\/api)?\/login$/;

/** Whether `path` (a URL pathname) is a route that answers without a token. */
export function isPublicAdminPath(path: string): boolean {
  return LOGIN_PATH_RE.test(path) || PUBLIC_ADMIN_PATHS.has(path);
}

/** Whether `path` is an SSE stream route, the only kind a `?ticket=` opens. */
export function isStreamPath(path: string): boolean {
  return path.endsWith("/stream");
}

/**
 * Gate the admin API (and `/api/*`) by the boot-resolved {@link AuthMode}
 * (`keys.mode`). Public routes always pass; their handlers know the mode
 * (`/login` answers 503 under `"refuse"`, and mints an open token only under
 * `"disabled"`).
 */
export function authMiddleware(keys: TokenKeys, opts: { streamTickets?: OneTimeCodes<string> } = {}) {
  const mode = keys.mode;
  return async (c: Context, next: Next) => {
    if (mode === "disabled") return next();

    const path = new URL(c.req.url).pathname;
    if (isPublicAdminPath(path)) return next();

    if (mode === "refuse") return c.json({ error: NO_LOGIN_METHOD_ERROR }, 401);

    const header = c.req.header("Authorization");
    let token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    // EventSource can't set headers. A session token never rides a URL (it
    // would land in proxy logs); a stream GET carries a one-time `?ticket=`
    // from `POST /stream-ticket` instead, which names the session token it was
    // issued for. The token is then verified as usual, so a ticket is worth
    // nothing once its session is revoked.
    if (!token && opts.streamTickets && c.req.method === "GET" && isStreamPath(path)) {
      token = opts.streamTickets.take(c.req.query("ticket"));
    }

    const payload = token ? verifyToken(token, keys) : null;
    if (!payload) {
      return c.json({ error: "unauthorized" }, 401);
    }
    // Surface the verified identity to downstream routes (issue #205). The
    // single seam every actor-hardcoded route reads via {@link actorFromContext}.
    c.set("actorLogin", payload.login);
    // How a long-lived request (an SSE stream, a pending MCP sign-in) asks
    // whether the session that opened it still holds — see `sessionWatchFromContext`.
    const verified = token!;
    const watch: SessionWatch = {
      stillValid: () => verifyToken(verified, keys) !== null,
      onRevoke: (listener) => keys.epoch.onBump(listener),
    };
    c.set("sessionWatch", watch);
    // How they authenticated, for the activity log's `actor_type` (issue #206).
    c.set("actorMethod", payload.method);
    return next();
  };
}

/**
 * The session behind a request, for work that outlives the request's own auth
 * check: `stillValid()` re-verifies the token that opened it (signature, method,
 * epoch, `exp`, the 30-day ceiling), and `onRevoke` fires on every revoke-all.
 */
export interface SessionWatch {
  stillValid(): boolean;
  onRevoke(listener: () => void): () => void;
}

/** The {@link SessionWatch} `authMiddleware` set, or undefined (auth disabled, or a public route). */
export function sessionWatchFromContext(c: Context): SessionWatch | undefined {
  return c.get("sessionWatch") as SessionWatch | undefined;
}

/**
 * The authenticated actor's GitHub login for the current request, or undefined
 * when auth is disabled / the session carries no login (password or
 * unmatched-Slack). `authMiddleware` sets `actorLogin` after verifying the
 * token; this is the single read seam every actor-hardcoded admin route uses to
 * attribute an action (retry / cancel / approve / CLI build) to a real person,
 * falling back to `cli`/`admin` when it returns undefined (issue #205).
 */
export function actorFromContext(c: Context): string | undefined {
  return c.get("actorLogin") as string | undefined;
}

/**
 * How the current actor authenticated, as a {@link TriggerActorType} — the
 * activity log's `actor_type` (issue #206).
 *
 * A `password` session maps to `admin`, not to a person: it carries no verified
 * login, which is exactly why {@link actorFromContext} returns undefined
 * alongside it. Undefined here means auth is disabled entirely.
 */
export function actorTypeFromContext(c: Context): TriggerActorType | undefined {
  const method = c.get("actorMethod") as TokenPayload["method"] | undefined;
  if (method === "github") return "github";
  if (method === "slack") return "slack";
  if (method === "password") return "admin";
  return undefined;
}
