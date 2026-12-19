/**
 * Keeping a SAVED admin token fresh. A server token lives 12 hours, and the
 * server re-checks the person behind it on every refresh (org membership,
 * Slack user, current password, session epoch) and refuses past a 30-day
 * session ceiling. So the CLI renews once less than half the lifetime is left,
 * and tells the user plainly when the server refuses: that means sign in again.
 *
 * Only a token saved by `lastlight login` is refreshed. A pasted
 * `LASTLIGHT_TOKEN` / `--token` is the caller's own and is never touched.
 */
import { tokenExpiry } from "./cli-config.js";

/** Renew a saved token once fewer than this many seconds remain (half the 12 h lifetime). */
export const REFRESH_WHEN_UNDER_SECONDS = 60 * 60 * 6;

/** Whether a saved token is due for a refresh. False for an unparseable one. */
export function tokenNeedsRefresh(token: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const exp = tokenExpiry(token);
  if (exp === null) return false;
  return exp - nowSeconds <= REFRESH_WHEN_UNDER_SECONDS;
}

export type RefreshOutcome =
  /** Not due yet; nothing was sent. */
  | { kind: "fresh" }
  | { kind: "refreshed"; token: string }
  /** The server said no: the session is over (or will be at `exp`). */
  | { kind: "refused"; expired: boolean; message: string }
  /** Offline, a 5xx, or an unreadable answer: keep the old token and carry on. */
  | { kind: "unavailable" };

/** Ask `url` to renew `token` if it is due. Never throws. */
export async function refreshSavedToken(opts: {
  url: string;
  token: string;
  fetch?: typeof fetch;
  nowSeconds?: number;
}): Promise<RefreshOutcome> {
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!tokenNeedsRefresh(opts.token, now)) return { kind: "fresh" };
  const doFetch = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${opts.url}/admin/api/token/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.token}` },
    });
  } catch {
    return { kind: "unavailable" };
  }
  if (res.status === 401) {
    const exp = tokenExpiry(opts.token);
    const expired = exp !== null && now >= exp;
    const relogin = `lastlight login ${opts.url}`;
    return {
      kind: "refused",
      expired,
      message: expired
        ? `Your session on ${opts.url} has ended and can't be renewed — sign in again: ${relogin}`
        : `Your session on ${opts.url} can no longer be renewed and ends ${formatIn(exp! - now)} — sign in again: ${relogin}`,
    };
  }
  if (!res.ok) return { kind: "unavailable" };
  try {
    const { token } = (await res.json()) as { token?: string };
    return token ? { kind: "refreshed", token } : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

function formatIn(seconds: number): string {
  if (seconds < 3600) return `in ${Math.max(1, Math.round(seconds / 60))} min`;
  return `in ${Math.round(seconds / 3600)} h`;
}
