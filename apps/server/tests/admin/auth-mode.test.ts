/**
 * The admin API's auth gate across the three boot-resolved modes, the exact
 * public-route set, and the request-body ceilings.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHmac } from "node:crypto";
import { createAdminRoutes, ARTIFACT_MAX_BODY_BYTES, ADMIN_API_MAX_BODY_BYTES, type AdminConfig } from "#src/admin/routes.js";
import {
  authMiddleware,
  createToken,
  NO_LOGIN_METHOD_ERROR,
  PUBLIC_ADMIN_PATHS,
  resolveAuthMode,
  tokenKeys,
  type AuthMode,
} from "#src/admin/auth.js";
import type { StateDb } from "#src/state/db.js";
import type { SessionReader } from "#src/admin/sessions.js";

const SECRET = "0123456789abcdef-test";
const sessions = {} as unknown as SessionReader;

/** The admin sub-app mounted where production mounts it. */
function mounted(over: Partial<AdminConfig> = {}, db: StateDb = {} as unknown as StateDb): Hono {
  const app = new Hono();
  app.route(
    "/admin/api",
    createAdminRoutes(db, sessions, sessions, {
      stateDir: "/tmp",
      sessionsDir: "/tmp/sessions",
      adminPassword: "",
      adminSecret: SECRET,
      ...over,
    }),
  );
  return app;
}

const req = (app: Hono, method: string, path: string, init: RequestInit = {}) =>
  app.fetch(new Request(`http://localhost${path}`, { method, ...init }));

describe("resolveAuthMode", () => {
  it.each([
    [{ adminPassword: "pw" }, "on"],
    [{ adminPassword: "pw", authDisabled: true }, "on"],
    [{ slackOAuthClientId: "c", slackOAuthClientSecret: "s", slackAllowedWorkspace: "*" }, "on"],
    [{ slackOAuthClientId: "c", slackOAuthClientSecret: "s" }, "refuse"],
    [{ githubOAuthClientId: "c", githubOAuthClientSecret: "s", githubAllowedOrg: "acme" }, "on"],
    [{ githubOAuthClientId: "c", githubOAuthClientSecret: "s" }, "refuse"],
    [{}, "refuse"],
    [{ authDisabled: false }, "refuse"],
    [{ authDisabled: true }, "disabled"],
  ] as const)("%j → %s", (opts, mode) => {
    expect(resolveAuthMode(opts)).toBe(mode);
  });
});

/** Keys whose resolved mode is `mode`, with password login when "on". */
const keysFor = (mode: AuthMode, secret = SECRET) =>
  tokenKeys({
    secret,
    adminPassword: mode === "on" ? "pw" : undefined,
    authDisabled: mode === "disabled",
  });

describe("authMiddleware", () => {
  const app = (mode: AuthMode) => {
    const a = new Hono();
    a.use("/api/*", authMiddleware(keysFor(mode)));
    a.post("/api/run", (c) => c.json({ ok: true }));
    return a;
  };

  it("on: a valid token passes, none or a forged one is 401", async () => {
    const a = app("on");
    expect((await req(a, "POST", "/api/run")).status).toBe(401);
    const forged = createToken(keysFor("on", "some-other-secret-value"), "password");
    expect((await req(a, "POST", "/api/run", { headers: { authorization: `Bearer ${forged}` } })).status).toBe(401);
    const good = createToken(keysFor("on"), "password");
    expect((await req(a, "POST", "/api/run", { headers: { authorization: `Bearer ${good}` } })).status).toBe(200);
  });

  it("refuse: even a validly signed token is 401, naming what to configure", async () => {
    const a = app("refuse");
    const res = await req(a, "POST", "/api/run", { headers: { authorization: `Bearer ${createToken(keysFor("disabled"))}` } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: NO_LOGIN_METHOD_ERROR });
  });

  it("disabled: open", async () => {
    expect((await req(app("disabled"), "POST", "/api/run")).status).toBe(200);
  });

  it("never checks a token against an empty key", async () => {
    const a = new Hono();
    const emptyKeys = { ...keysFor("on"), secret: "" };
    a.use("/*", authMiddleware(emptyKeys));
    a.get("/x", (c) => c.text("ok"));
    // Nothing can be signed with an empty key, so hand-sign one the old way.
    const payloadB64 = Buffer.from(JSON.stringify({ exp: 9e9, method: "password", sessionStart: 1, epoch: "0" })).toString("base64url");
    const emptyKeyToken = `${payloadB64}.${createHmac("sha256", "").update(payloadB64).digest("base64url")}`;
    expect(() => createToken(emptyKeys, "password")).toThrow();
    expect((await req(a, "GET", "/x", { headers: { authorization: `Bearer ${emptyKeyToken}` } })).status).toBe(401);
  });
});

describe("admin routes by mode", () => {
  it("refuse: public routes answer, /login and /token/refresh 503, the rest 401", async () => {
    const a = mounted();
    expect((await req(a, "GET", "/admin/api/health")).status).toBe(200);

    const probe = await req(a, "GET", "/admin/api/auth-required");
    expect(probe.status).toBe(200);
    expect(await probe.json()).toMatchObject({ required: true, mode: "refuse", error: NO_LOGIN_METHOD_ERROR });

    const login = await req(a, "POST", "/admin/api/login", { body: "{}" });
    expect(login.status).toBe(503);
    expect(await login.json()).toEqual({ error: NO_LOGIN_METHOD_ERROR });
    expect((await req(a, "POST", "/admin/api/token/refresh")).status).toBe(503);

    const config = await req(a, "GET", "/admin/api/config");
    expect(config.status).toBe(401);
    expect(await config.json()).toEqual({ error: NO_LOGIN_METHOD_ERROR });
  });

  it("disabled: /login mints an open-access token and the API is open", async () => {
    const a = mounted({ authDisabled: true });
    const login = await req(a, "POST", "/admin/api/login", { body: "{}" });
    expect(login.status).toBe(200);
    expect(await login.json()).toMatchObject({ authDisabled: true, token: expect.any(String) });
    expect((await req(a, "GET", "/admin/api/config")).status).toBe(200);
    expect(await (await req(a, "GET", "/admin/api/auth-required")).json()).toMatchObject({ required: false, mode: "disabled" });
  });

  it("on (OAuth only): /login never mints a token without a password", async () => {
    const a = mounted({ slackOAuthClientId: "c", slackOAuthClientSecret: "s", slackAllowedWorkspace: "*", authDisabled: true });
    const login = await req(a, "POST", "/admin/api/login", { body: "{}" });
    expect(login.status).toBe(400);
    expect((await req(a, "GET", "/admin/api/config")).status).toBe(401);
  });
});

describe("public routes are exact paths (route walk)", () => {
  /** The single-segment names any free parameter could be set to. */
  const SEGMENTS = ["login", "health", "auth-required", "refresh", "token", "authorize", "callback", "oauth", "slack", "github"];
  /** Multi-segment public suffixes, substituted into a route's trailing params. */
  const SUFFIXES = [...PUBLIC_ADMIN_PATHS].filter((p) => !p.startsWith("/admin/api")).map((p) => p.slice(1).split("/"));

  /** Every concrete path a parameterised route can be given that might collide with a public one. */
  function candidates(path: string): string[] {
    const segs = path.split("/");
    const params = segs.map((s, i) => (s.startsWith(":") || s === "*" ? i : -1)).filter((i) => i >= 0);
    if (params.length === 0) return [];
    const fill = (s: string) => (s.startsWith(":") || s === "*" ? "x" : s);
    const out = new Set<string>();
    for (const i of params) {
      for (const v of SEGMENTS) out.add(segs.map((s, j) => (j === i ? v : fill(s))).join("/"));
    }
    // A run of trailing params can spell a whole multi-segment suffix.
    let trailing = 0;
    while (trailing < segs.length && params.includes(segs.length - 1 - trailing)) trailing++;
    for (const suffix of SUFFIXES) {
      if (suffix.length > trailing) continue;
      const head = segs.slice(0, segs.length - suffix.length).map(fill);
      out.add([...head, ...suffix].join("/"));
    }
    return [...out];
  }

  it("no parameterised route answers without a token under any public name", async () => {
    const app = mounted({ adminPassword: "pw" });
    const routes = app.routes.filter((r) => r.method !== "ALL" && r.path.startsWith("/admin/api/") && /[:*]/.test(r.path));
    expect(routes.length).toBeGreaterThan(20);

    const leaks: string[] = [];
    for (const route of routes) {
      for (const path of candidates(route.path)) {
        const res = await req(app, route.method, path, route.method === "GET" || route.method === "HEAD" ? {} : { body: "{}" });
        if (res.status !== 401) leaks.push(`${route.method} ${path} (${route.path}) → ${res.status}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it("the artifact write under an exempt-looking doc name needs a token", async () => {
    const app = mounted({ adminPassword: "pw" });
    for (const path of [
      "/admin/api/artifacts/a/b/token/refresh",
      "/admin/api/artifacts/a/b/issue-7/auth-required",
      "/admin/api/artifacts/a/oauth/github/callback",
      "/admin/api/artifacts/a/b/issue-7/login",
    ]) {
      expect((await req(app, "PUT", path, { body: "x" })).status, path).toBe(401);
    }
  });
});

describe("request body ceilings", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ll-body-limit-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const authed = { authorization: `Bearer ${createToken(keysFor("on"), "password")}` };

  it("an artifact PUT over the artifact limit is 413", async () => {
    const app = mounted({ adminPassword: "pw", buildAssetsDir: dir });
    const res = await req(app, "PUT", "/admin/api/artifacts/acme/widget/issue-1/notes.md", {
      headers: authed,
      body: "x".repeat(ARTIFACT_MAX_BODY_BYTES + 1),
    });
    expect(res.status).toBe(413);
  });

  it("any admin request over the API ceiling is 413", async () => {
    const app = mounted({ adminPassword: "pw" });
    const res = await req(app, "POST", "/admin/api/route-test", {
      headers: { ...authed, "content-type": "application/json" },
      body: "x".repeat(ADMIN_API_MAX_BODY_BYTES + 1),
    });
    expect(res.status).toBe(413);
  });
});
