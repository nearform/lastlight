/**
 * The MCP connections routes (src/admin/mcp-routes.ts): the admin API behind
 * Config → Connections and `lastlight mcp`, and the PUBLIC OAuth callback.
 * Auth, 404 / 400, the activity log, the callback's state check — and no
 * response ever carrying a token.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});
vi.mock("#src/admin/docker.js", () => ({
  listRunningContainers: vi.fn(async () => []),
  killContainer: vi.fn(async () => {}),
  getContainerStats: vi.fn(async () => []),
  getHostStats: vi.fn(async () => null),
}));

import type { PiMcpServerConfig } from "lastlight-shared/pi-config";
import { createAdminRoutes, type AdminConfig } from "#src/admin/routes.js";
import { mcpCallbackHandler } from "#src/admin/mcp-routes.js";
import { createToken } from "#src/admin/auth.js";
import type { SessionSource } from "#src/admin/sessions.js";
import type { StateDb } from "#src/state/db.js";
import { McpAuthStore } from "#src/engine/mcp-auth-store.js";
import { MCP_CALLBACK_PATH, McpOAuthService } from "#src/engine/mcp-oauth.js";
import { resetSecretsForTest } from "#src/security/secret-redaction.js";
import { makeTestDb } from "../helpers/state-db.js";
import { startFakeMcp, type FakeMcp } from "../e2e/fake-mcp.js";

const SECRET = "test-secret";
const TOKEN = createToken(SECRET, "github", "octocat");

const emptySessions = {
  listSessionIds: () => [],
  exists: () => false,
  getSessionMeta: async () => null,
  read: async () => [],
  getFilePath: () => null,
  normalizeRawLine: () => [],
} as unknown as SessionSource;

let db: StateDb;
let dir: string;
let fake: FakeMcp;
let app: Hono;
let bodies: string[];

beforeEach(async () => {
  db = await makeTestDb();
  dir = mkdtempSync(join(tmpdir(), "mcp-routes-"));
  fake = await startFakeMcp({ name: "tracker", oauth: true });
  const servers: Record<string, PiMcpServerConfig> = {
    tracker: { url: fake.url, oauth: {} },
    docs: { url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } },
  };
  const service = new McpOAuthService({ store: McpAuthStore.inStateDir(dir), servers: () => servers });
  app = new Hono();
  app.get(MCP_CALLBACK_PATH, mcpCallbackHandler(db, service));
  app.route(
    "/admin/api",
    createAdminRoutes(db, emptySessions, emptySessions, {
      stateDir: dir,
      sessionsDir: join(dir, "sessions"),
      adminSecret: SECRET,
      adminPassword: "hunter2",
      mcpOAuth: service,
    } as AdminConfig),
  );
  bodies = [];
});

afterEach(async () => {
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
  resetSecretsForTest();
});

async function send(method: string, path: string, opts: { token?: string | null; body?: unknown } = {}) {
  const headers: Record<string, string> = { host: "lastlight.test" };
  const token = opts.token === undefined ? TOKEN : opts.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await app.fetch(
    new Request(`http://lastlight.test${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }),
  );
  const text = await res.text();
  bodies.push(text);
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* html */
  }
  return { status: res.status, body, text };
}

async function authorize(url: string): Promise<URL> {
  const res = await fetch(url, { redirect: "manual" });
  return new URL(res.headers.get("location")!);
}

const actions = async () =>
  (await db.activity.list()).activity.map((a) => [a.action, a.targetId, a.outcome, a.actorLogin]).reverse();

describe("MCP admin routes", () => {
  it("require an admin session", async () => {
    expect((await send("GET", "/admin/api/mcp", { token: null })).status).toBe(401);
    expect((await send("POST", "/admin/api/mcp/tracker/login", { token: null, body: {} })).status).toBe(401);
    expect((await send("DELETE", "/admin/api/mcp/tracker/login", { token: null })).status).toBe(401);
  });

  it("GET /mcp lists every server with its kind and sign-in state", async () => {
    const res = await send("GET", "/admin/api/mcp");
    expect(res.status).toBe(200);
    expect(res.body.servers).toEqual([
      { name: "docs", transport: "http", url: "https://docs.example.com/mcp", auth: "env", enabled: true },
      { name: "tracker", transport: "http", url: fake.url, auth: "oauth", enabled: true, signedIn: false, refreshable: false, signInPending: false },
    ]);
  });

  it("404s an unknown server and 400s one that doesn't use OAuth, logging only the latter", async () => {
    expect((await send("POST", "/admin/api/mcp/nope/login", { body: {} })).status).toBe(404);
    expect((await send("POST", "/admin/api/mcp/docs/login", { body: {} })).status).toBe(400);
    expect((await send("DELETE", "/admin/api/mcp/nope/login")).status).toBe(404);
    expect((await send("DELETE", "/admin/api/mcp/docs/login")).status).toBe(400);
    expect((await send("POST", "/admin/api/mcp/nope/login/complete", { body: { redirectUrl: "http://x/?state=s" } })).status).toBe(404);
    expect(await actions()).toEqual([["mcp.login", "docs", "error", "octocat"]]);
  });

  it("signs in through the public callback, redirecting to the request's origin, and logs each step", async () => {
    const start = await send("POST", "/admin/api/mcp/tracker/login", { body: {} });
    expect(start.status).toBe(200);
    expect(start.body.signedIn).toBe(false);
    expect(start.body.redirectUrl).toBe(`http://lastlight.test${MCP_CALLBACK_PATH}`);
    const back = await authorize(start.body.authorizationUrl);

    const forged = await send("GET", `${MCP_CALLBACK_PATH}?code=x&state=forged`, { token: null });
    expect(forged.status).toBe(400);
    expect(forged.text).toMatch(/Unknown or expired sign-in/);

    const cb = await send("GET", `${back.pathname}${back.search}`, { token: null });
    expect(cb.status).toBe(200);
    expect(cb.text).toMatch(/signed in to the MCP server &quot;tracker&quot;/);
    expect(cb.text).not.toContain(back.searchParams.get("code")!);

    const list = await send("GET", "/admin/api/mcp");
    expect(list.body.servers.find((s: { name: string }) => s.name === "tracker")).toMatchObject({ signedIn: true, refreshable: true });

    const out = await send("DELETE", "/admin/api/mcp/tracker/login");
    expect(out.body).toEqual({ removed: true });
    expect(await actions()).toEqual([
      ["mcp.login", "tracker", "ok", "octocat"],
      ["mcp.login.complete", "tracker", "ok", undefined],
      ["mcp.logout", "tracker", "ok", "octocat"],
    ]);
    for (const t of fake.accessTokens) for (const b of bodies) expect(b).not.toContain(t);
  });

  it("completes a paste sign-in from the pasted redirect URL", async () => {
    const start = await send("POST", "/admin/api/mcp/tracker/login", { body: { paste: true } });
    expect(start.body.redirectUrl).toBe("http://127.0.0.1/callback");
    const back = await authorize(start.body.authorizationUrl);
    expect((await send("POST", "/admin/api/mcp/tracker/login/complete", { body: {} })).status).toBe(400);
    const done = await send("POST", "/admin/api/mcp/tracker/login/complete", { body: { redirectUrl: back.href } });
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ signedIn: true });
    expect((await actions()).map((a) => a[0])).toEqual(["mcp.login", "mcp.login.complete"]);
    for (const t of fake.accessTokens) for (const b of bodies) expect(b).not.toContain(t);
  });

  it("without the service, lists nothing and refuses sign-in", async () => {
    const bare = createAdminRoutes(db, emptySessions, emptySessions, {
      stateDir: dir,
      sessionsDir: dir,
      adminSecret: SECRET,
      adminPassword: "hunter2",
    } as AdminConfig);
    const get = await bare.fetch(new Request("http://x/mcp", { headers: { Authorization: `Bearer ${TOKEN}` } }));
    expect(await get.json()).toEqual({ servers: [] });
    const post = await bare.fetch(new Request("http://x/mcp/tracker/login", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } }));
    expect(post.status).toBe(503);
  });
});
