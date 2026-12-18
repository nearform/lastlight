import crypto from "node:crypto";
import type { Context, Next } from "hono";
import type { TriggerActorType } from "../state/db.js";

const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

/**
 * Grace window past `exp` in which a token can still be *refreshed* (but not
 * used to authenticate a normal request). Lets an active user whose token
 * lapsed briefly slide their session forward via the refresh route instead of
 * being bounced back through a full login. Beyond this, they must re-login.
 */
export const REFRESH_GRACE_SECONDS = 60 * 60 * 24 * 7; // 7 days

export function createToken(
  secret: string,
  method?: "password" | "slack" | "github",
  login?: string,
): string {
  const payload: { exp: number; method?: string; login?: string } = {
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
  };
  if (method) payload.method = method;
  // The verified identity (issue #205) rides the token so actor-hardcoded
  // routes can attribute an action to a real person. Additive and
  // signature-compatible — existing 2-arg callers mint tokens without it.
  if (login) payload.login = login;
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sig}`;
}

/**
 * Verify the HMAC signature and return the decoded payload, or null if the
 * signature is invalid / the payload is unparseable. Does NOT check expiry —
 * that's the caller's job (strict for auth, lenient for refresh).
 */
function verifySignature(token: string, secret: string): TokenPayload | null {
  // An empty key signs nothing anyone couldn't sign; boot never resolves one,
  // and this keeps a mis-wired caller from accepting such a token.
  if (!secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts as [string, string];
  const expectedSig = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  if (
    expectedSig.length !== sig.length ||
    !crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(sig))
  ) {
    return null;
  }
  return decodeToken(token);
}

export function verifyToken(token: string, secret: string): boolean {
  const payload = verifySignature(token, secret);
  if (!payload) return false;
  return Math.floor(Date.now() / 1000) < payload.exp;
}

/**
 * Like `verifyToken`, but also accepts a token that expired within the last
 * `REFRESH_GRACE_SECONDS`. Used ONLY by the refresh route so a briefly-lapsed
 * session can be renewed. The signature must still be valid (we minted it), so
 * this can't be forged.
 */
export function verifyTokenForRefresh(token: string, secret: string): boolean {
  const payload = verifySignature(token, secret);
  if (!payload) return false;
  return Math.floor(Date.now() / 1000) < payload.exp + REFRESH_GRACE_SECONDS;
}

export interface TokenPayload {
  exp: number;
  method?: "password" | "slack" | "github";
  /** Verified identity carried across refresh (issue #205) — GitHub login, or
   *  a Slack-matched login. Absent for password / unmatched-Slack sessions. */
  login?: string;
}

/**
 * Decode a token's payload WITHOUT verifying its signature or expiry — used to
 * carry the login `method` across a refresh. Callers that need authenticity
 * must still gate on `verifyToken` (the refresh route runs behind
 * `authMiddleware`, which does exactly that). Returns null if unparseable.
 */
export function decodeToken(token: string): TokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    if (typeof payload.exp !== "number") return null;
    const method = payload.method;
    return {
      exp: payload.exp,
      method:
        method === "password" || method === "slack" || method === "github" ? method : undefined,
      login: typeof payload.login === "string" ? payload.login : undefined,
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
export function authIsEnabled(opts: {
  adminPassword?: string;
  slackOAuthClientId?: string;
  slackOAuthClientSecret?: string;
  githubOAuthClientId?: string;
  githubOAuthClientSecret?: string;
  githubAllowedOrg?: string;
}): boolean {
  const slack = Boolean(opts.slackOAuthClientId && opts.slackOAuthClientSecret);
  const github = Boolean(opts.githubOAuthClientId && opts.githubOAuthClientSecret && opts.githubAllowedOrg);
  return Boolean(opts.adminPassword) || slack || github;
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
export function resolveAuthMode(opts: Parameters<typeof authIsEnabled>[0] & { authDisabled?: boolean }): AuthMode {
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

/**
 * Gate the admin API (and `/api/*`) by the boot-resolved {@link AuthMode}.
 * Public routes always pass; their handlers know the mode (`/login` answers 503
 * under `"refuse"`, and mints an open token only under `"disabled"`).
 */
export function authMiddleware(mode: AuthMode, secret: string) {
  return async (c: Context, next: Next) => {
    if (mode === "disabled") return next();

    const path = new URL(c.req.url).pathname;
    if (isPublicAdminPath(path)) return next();

    if (mode === "refuse") return c.json({ error: NO_LOGIN_METHOD_ERROR }, 401);

    const header = c.req.header("Authorization");
    let token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    // EventSource can't set headers — allow token via query param
    if (!token) token = c.req.query("token") ?? undefined;

    if (!token || !verifyToken(token, secret)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    // Surface the verified identity to downstream routes (issue #205). The
    // single seam every actor-hardcoded route reads via {@link actorFromContext}.
    const decoded = decodeToken(token);
    c.set("actorLogin", decoded?.login);
    // How they authenticated, for the activity log's `actor_type` (issue #206).
    c.set("actorMethod", decoded?.method);
    return next();
  };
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
