/**
 * How the dashboard holds its session without a token ever riding a URL, and
 * keeps it alive. DOM-free (storage, fetch and the clock are passed in), so the
 * node-only test setup covers it.
 *
 * - Sign-in by OAuth: before redirecting, a random nonce goes into
 *   sessionStorage and onto the `authorize` URL; the callback returns
 *   `/admin/?login_code=…`, which is redeemed with that nonce at
 *   `POST /auth/exchange`. A code planted by someone else's link fails, since
 *   this tab never generated its nonce.
 * - SSE: `EventSource` cannot send a header, so each (re)connect first asks
 *   `POST /stream-ticket` for a one-time ticket and opens `?ticket=`.
 * - Refresh: a token lives 12 h; the dashboard renews it once under 6 h remain
 *   (on a timer and when the tab regains focus). A refused renewal ends the
 *   session.
 */

const BASE = "/admin/api";

/** sessionStorage key for the OAuth login nonce. */
export const LOGIN_NONCE_KEY = "lastlight-login-nonce";

/** Renew once fewer than this many seconds remain (half the 12 h token lifetime). */
export const REFRESH_WHEN_UNDER_SECONDS = 6 * 60 * 60;

/** How often the background check runs while the dashboard is open. */
export const REFRESH_CHECK_INTERVAL_MS = 10 * 60 * 1000;

export type OAuthProvider = "github" | "slack";

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** A random URL-safe nonce (22+ chars), from the platform CSPRNG. */
export function newLoginNonce(random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  const bytes = random(new Uint8Array(new ArrayBuffer(24)));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Where to send the browser to sign in with `provider`, remembering a fresh nonce in `store`. */
export function startOAuthUrl(provider: OAuthProvider, store: KeyValueStore, nonce = newLoginNonce()): string {
  store.setItem(LOGIN_NONCE_KEY, nonce);
  return `${BASE}/oauth/${provider}/authorize?nonce=${encodeURIComponent(nonce)}`;
}

/**
 * Redeem an OAuth `login_code` with the nonce this tab stored. The nonce is
 * consumed either way. Returns the token, or null when there was no nonce or
 * the server refused.
 */
export async function redeemLoginCode(
  code: string,
  store: KeyValueStore,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const nonce = store.getItem(LOGIN_NONCE_KEY);
  store.removeItem(LOGIN_NONCE_KEY);
  if (!nonce) return null;
  try {
    const res = await fetchImpl(`${BASE}/auth/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, nonce }),
    });
    if (!res.ok) return null;
    const { token } = (await res.json()) as { token?: string };
    return token ?? null;
  } catch {
    return null;
  }
}

/** A token's payload claims the dashboard reads (never verified client-side). */
export interface TokenClaims {
  exp: number;
  method?: "password" | "slack" | "github";
}

/** Decode a token's payload, or null when it is not a token. */
export function tokenClaims(token: string): TokenClaims | null {
  const [payload] = token.split(".");
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = JSON.parse(json) as { exp?: unknown; method?: unknown };
    if (typeof parsed.exp !== "number") return null;
    const method = parsed.method === "password" || parsed.method === "slack" || parsed.method === "github" ? parsed.method : undefined;
    return { exp: parsed.exp, ...(method ? { method } : {}) };
  } catch {
    return null;
  }
}

/** Whether `token` is due a renewal at `nowSeconds`. False for an unreadable one. */
export function refreshDue(token: string, nowSeconds: number): boolean {
  const claims = tokenClaims(token);
  return claims !== null && claims.exp - nowSeconds <= REFRESH_WHEN_UNDER_SECONDS;
}

export type RefreshOutcome =
  | { kind: "none" } // no token held
  | { kind: "fresh" } // not due; nothing sent
  | { kind: "refreshed"; token: string }
  /** The server said no (membership lost, ceiling, epoch): sign in again. */
  | { kind: "refused"; method?: TokenClaims["method"] }
  /** Offline or a 5xx: keep the token and try again later. */
  | { kind: "unavailable" };

export interface RefreshDeps {
  getToken: () => string | null;
  setToken: (token: string) => void;
  fetch: typeof fetch;
  nowSeconds: () => number;
}

/** Renew the held token if it is due. Never throws. */
export async function refreshSession(deps: RefreshDeps): Promise<RefreshOutcome> {
  const token = deps.getToken();
  if (!token) return { kind: "none" };
  if (!refreshDue(token, deps.nowSeconds())) return { kind: "fresh" };
  let res: Response;
  try {
    res = await deps.fetch(`${BASE}/token/refresh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    return { kind: "unavailable" };
  }
  if (res.status === 401) return { kind: "refused", method: tokenClaims(token)?.method };
  if (!res.ok) return { kind: "unavailable" };
  try {
    const { token: next } = (await res.json()) as { token?: string };
    if (!next) return { kind: "unavailable" };
    deps.setToken(next);
    return { kind: "refreshed", token: next };
  } catch {
    return { kind: "unavailable" };
  }
}

export interface KeeperDeps extends RefreshDeps {
  /** Called once when a renewal is refused; the keeper stops itself first. */
  onRefused: (method: TokenClaims["method"]) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  /** Subscribe to "the tab is visible / focused again"; returns an unsubscribe. */
  onFocus: (fn: () => void) => () => void;
}

/**
 * Keep the session renewed while the dashboard is open: check every
 * {@link REFRESH_CHECK_INTERVAL_MS} and on focus (a laptop waking up). One check
 * runs at a time. Returns a stop function.
 */
export function startSessionKeeper(deps: KeeperDeps): () => void {
  let stopped = false;
  let running = false;
  const check = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const outcome = await refreshSession(deps);
      if (outcome.kind === "refused" && !stopped) {
        stop();
        deps.onRefused(outcome.method);
      }
    } finally {
      running = false;
    }
  };
  const handle = deps.setInterval(() => void check(), REFRESH_CHECK_INTERVAL_MS);
  const offFocus = deps.onFocus(() => void check());
  const stop = () => {
    if (stopped) return;
    stopped = true;
    deps.clearInterval(handle);
    offFocus();
  };
  void check();
  return stop;
}

/**
 * The URL for an SSE stream: `path?params` plus a one-time `ticket` when a
 * session token is held (no ticket when auth is off). Never puts the token
 * in the URL. Throws when a ticket cannot be had, so the caller retries.
 */
export async function streamUrl(
  path: string,
  params: URLSearchParams,
  deps: { getToken: () => string | null; fetch: typeof fetch },
): Promise<string> {
  const qs = new URLSearchParams(params);
  const token = deps.getToken();
  if (token) {
    const res = await deps.fetch(`${BASE}/stream-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`stream ticket refused: ${res.status}`);
    const { ticket } = (await res.json()) as { ticket?: string | null };
    if (ticket) qs.set("ticket", ticket);
  }
  const query = qs.toString();
  return query ? `${path}?${query}` : path;
}

/**
 * Whether an MCP authorization URL may be opened: `https:`, or `http:` on a
 * loopback host. Anything else (`javascript:`, `data:`, plain http elsewhere)
 * is refused. Returns the parsed URL's href, or null.
 */
export function safeAuthorizationUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol === "https:") return url.href;
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.href;
  return null;
}

/**
 * Whether `raw` is a callback `lastlight login` could have sent: exactly
 * `http://127.0.0.1:<port>/callback` or `http://localhost:<port>/callback`,
 * with no credentials, query or fragment. The login handoff redirects only to
 * such a URL, so the dashboard can't be used to send a login code anywhere
 * else (another host, a path or query chosen by whoever crafted the link).
 */
export function isCliLoopbackCallback(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return (
    u.protocol === "http:" &&
    (u.hostname === "127.0.0.1" || u.hostname === "localhost") &&
    u.port !== "" &&
    u.pathname === "/callback" &&
    u.username === "" &&
    u.password === "" &&
    u.search === "" &&
    u.hash === "" &&
    // `new URL` drops an empty `?` / `#`; refuse them in the raw string too.
    !/[?#]/.test(raw)
  );
}

/** The CLI loopback callback for a login handoff: a one-time code and the CLI's state, never a token. */
export function cliCallbackUrl(callback: string, code: string, state: string): string {
  const url = new URL(callback);
  url.searchParams.set("code", code);
  url.searchParams.set("state", state);
  return url.href;
}
