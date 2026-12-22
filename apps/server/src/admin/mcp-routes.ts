import type { Context, Hono } from "hono";
import { recordActivity } from "../activity.js";
import type { StateDb } from "../state/db.js";
import {
  isMcpLoopbackPort,
  MCP_LOOPBACK_PORT_MAX,
  MCP_LOOPBACK_PORT_MIN,
  McpOAuthRequestError,
  type McpOAuthService,
} from "../engine/mcp-oauth.js";
import { recordActivityFor } from "./activity.js";
import { sessionWatchFromContext } from "./auth.js";

/**
 * The MCP connections surface (Config → Connections, `lastlight mcp …`).
 *
 * Admin (under `/admin/api`, behind the auth middleware):
 *
 * - `GET    /mcp`                       every configured server; OAuth ones with their sign-in state
 * - `POST   /mcp/:server/login`         `{ paste?: boolean, loopbackPort?: number }` → `{ signedIn: true }` or `{ signedIn: false, authorizationUrl, redirectUrl }`.
 *   The redirect: `loopbackPort` (an integer 1024–65535, else 400) → `http://127.0.0.1:<port>/callback`,
 *   the CLI's own listener; `paste` → the port-less `http://127.0.0.1/callback`; neither → the public
 *   callback. Both loopback forms complete through `/login/complete`.
 * - `POST   /mcp/:server/login/complete` `{ redirectUrl }` → `{ signedIn: true }` (the loopback / paste path)
 * - `DELETE /mcp/:server/login`         → `{ removed: boolean }`
 *
 * Public: `GET /oauth/mcp/callback` ({@link mcpCallbackHandler}), where the
 * authorization server sends the browser back. It is checked against the
 * `state` of a sign-in this process started, and answers a small HTML page.
 *
 * No answer ever carries a token, a client secret or a header value. An
 * unknown server is 404, a server that doesn't use OAuth 400.
 */

const TARGET_TYPE = "mcp-server";

function errorResponse(c: Context, err: unknown) {
  if (err instanceof McpOAuthRequestError) return c.json({ error: err.message }, err.status);
  throw err;
}

/** The admin request's own origin, the redirect base when `PUBLIC_URL` is unset. */
export function requestOrigin(c: Context): string {
  const url = new URL(c.req.url);
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(/:$/, "");
  const host = c.req.header("host") || url.host;
  return `${proto}://${host}`;
}

export function registerMcpAdminRoutes(app: Hono, db: StateDb, service: McpOAuthService | undefined): void {
  app.get("/mcp", (c) => c.json({ servers: service?.list() ?? [] }));

  app.post("/mcp/:server/login", async (c) => {
    if (!service) return c.json({ error: "MCP sign-in is not available on this instance." }, 503);
    const server = c.req.param("server");
    const body = (await c.req.json().catch(() => ({}))) as { paste?: unknown; loopbackPort?: unknown };
    const paste = body.paste === true;
    if (body.loopbackPort !== undefined && !isMcpLoopbackPort(body.loopbackPort)) {
      return c.json({ error: `loopbackPort must be an integer from ${MCP_LOOPBACK_PORT_MIN} to ${MCP_LOOPBACK_PORT_MAX}.` }, 400);
    }
    const loopbackPort = body.loopbackPort as number | undefined;
    const loopback = loopbackPort !== undefined;
    try {
      // The sign-in completes on a PUBLIC callback; bind it to this session so
      // a revoke-all (or expiry) before the browser comes back voids it.
      const watch = sessionWatchFromContext(c);
      const out = await service.startLogin(server, {
        baseUrl: requestOrigin(c),
        paste,
        ...(loopbackPort !== undefined ? { loopbackPort } : {}),
        ...(watch ? { sessionAlive: () => watch.stillValid() } : {}),
      });
      await recordActivityFor(c, db, {
        action: "mcp.login",
        targetType: TARGET_TYPE,
        targetId: server,
        detail: { paste, loopback, signedIn: out.signedIn },
      });
      return c.json(out);
    } catch (err) {
      if (err instanceof McpOAuthRequestError && err.status !== 404) {
        await recordActivityFor(c, db, {
          action: "mcp.login",
          targetType: TARGET_TYPE,
          targetId: server,
          outcome: "error",
          detail: { paste, loopback },
        });
      }
      return errorResponse(c, err);
    }
  });

  app.post("/mcp/:server/login/complete", async (c) => {
    if (!service) return c.json({ error: "MCP sign-in is not available on this instance." }, 503);
    const server = c.req.param("server");
    const body = (await c.req.json().catch(() => ({}))) as { redirectUrl?: unknown };
    if (typeof body.redirectUrl !== "string" || !body.redirectUrl.trim()) {
      return c.json({ error: "redirectUrl required" }, 400);
    }
    try {
      await service.completeFromRedirectUrl(server, body.redirectUrl.trim());
    } catch (err) {
      if (err instanceof McpOAuthRequestError && err.status !== 404) {
        await recordActivityFor(c, db, {
          action: "mcp.login.complete",
          targetType: TARGET_TYPE,
          targetId: server,
          outcome: "error",
          detail: { via: "paste" },
        });
      }
      return errorResponse(c, err);
    }
    await recordActivityFor(c, db, {
      action: "mcp.login.complete",
      targetType: TARGET_TYPE,
      targetId: server,
      detail: { via: "paste" },
    });
    return c.json({ signedIn: true });
  });

  app.delete("/mcp/:server/login", async (c) => {
    if (!service) return c.json({ error: "MCP sign-in is not available on this instance." }, 503);
    const server = c.req.param("server");
    let removed: boolean;
    try {
      removed = await service.logout(server);
    } catch (err) {
      return errorResponse(c, err);
    }
    await recordActivityFor(c, db, {
      action: "mcp.logout",
      targetType: TARGET_TYPE,
      targetId: server,
      detail: { removed },
    });
    return c.json({ removed });
  });
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function page(title: string, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}</style>` +
    `</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
}

/**
 * `GET /oauth/mcp/callback` — PUBLIC (the authorization server redirects an
 * operator's browser here, with no admin session). Only a `state` this process
 * issued, still unexpired, completes anything; the page never echoes a code or
 * a token.
 */
export function mcpCallbackHandler(db: StateDb, service: McpOAuthService | undefined) {
  return async (c: Context) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    if (!service) return c.html(page("Sign-in failed", "MCP sign-in is not available on this instance."), 404);
    const q = c.req.query();
    try {
      const { server } = await service.completeFromCallback({
        ...(q.code ? { code: q.code } : {}),
        ...(q.state ? { state: q.state } : {}),
        ...(q.iss ? { iss: q.iss } : {}),
        ...(q.error ? { error: q.error } : {}),
      });
      await recordActivity(db, {
        action: "mcp.login.complete",
        actorType: "admin",
        targetType: TARGET_TYPE,
        targetId: server,
        detail: { via: "callback" },
      });
      return c.html(page("Signed in", `Last Light is now signed in to the MCP server "${server}". You can close this tab.`));
    } catch (err) {
      if (!(err instanceof McpOAuthRequestError)) throw err;
      return c.html(page("Sign-in failed", err.message), err.status);
    }
  };
}
