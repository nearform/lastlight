/**
 * Token refresh re-checks the identity behind a session, and "revoke all
 * sessions" bumps the epoch every token carries.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { noopLogger } from "lastlight-workflow-engine";
import { createAdminRoutes, type AdminConfig } from "#src/admin/routes.js";
import { createToken, decodeToken, tokenKeys, type TokenKeys, type TokenPayload } from "#src/admin/auth.js";
import { openSessionEpoch, SESSION_EPOCH_FILE } from "#src/admin/admin-secret.js";
import { recheckIdentity } from "#src/admin/session-recheck.js";
import type { StateDb } from "#src/state/db.js";
import type { SessionReader } from "#src/admin/sessions.js";
import type { GitHubClient } from "#src/engine/github/github.js";

const SECRET = "0123456789abcdef-test";
const sessions = {} as unknown as SessionReader;
const db = { activity: { record: async () => {} } } as unknown as StateDb;

const LOGIN = {
  adminPassword: "pw",
  githubOAuthClientId: "g",
  githubOAuthClientSecret: "s",
  githubAllowedOrg: "acme",
  slackOAuthClientId: "c",
  slackOAuthClientSecret: "s",
  slackAllowedWorkspace: "T1",
};

function mounted(keys: TokenKeys, over: Partial<AdminConfig> = {}): Hono {
  const app = new Hono();
  app.route(
    "/admin/api",
    createAdminRoutes(db, sessions, sessions, {
      stateDir: "/tmp",
      sessionsDir: "/tmp/sessions",
      adminSecret: SECRET,
      tokenKeys: keys,
      ...LOGIN,
      ...over,
    }),
  );
  return app;
}

const refresh = (app: Hono, token: string) =>
  app.fetch(new Request("http://localhost/admin/api/token/refresh", { method: "POST", headers: { authorization: `Bearer ${token}` } }));

const github = (isOrgMember: (org: string, login: string) => Promise<boolean>) =>
  ({ isOrgMember }) as unknown as GitHubClient;

describe("POST /token/refresh", () => {
  it("re-issues a GitHub session while the user is still an org member, keeping its session start", async () => {
    const keys = tokenKeys({ secret: SECRET, ...LOGIN });
    const asked: string[] = [];
    const app = mounted(keys, { github: github(async (org, login) => (asked.push(`${org}/${login}`), true)) });
    const old = createToken(keys, "github", "octocat");
    const res = await refresh(app, old);
    expect(res.status).toBe(200);
    const fresh = decodeToken(((await res.json()) as { token: string }).token)!;
    expect(fresh).toMatchObject({ method: "github", login: "octocat", sessionStart: decodeToken(old)!.sessionStart });
    expect(asked).toEqual(["acme/octocat"]);
  });

  it.each([
    ["not a member", async () => false],
    ["the membership check errors", async () => {
      throw new Error("403 Resource not accessible by integration");
    }],
  ])("refuses a GitHub session when %s", async (_name, check) => {
    const keys = tokenKeys({ secret: SECRET, ...LOGIN });
    const app = mounted(keys, { github: github(check) });
    const res = await refresh(app, createToken(keys, "github", "octocat"));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ reloginRequired: true });
  });

  it("refuses a GitHub session when there is no App client to ask", async () => {
    const keys = tokenKeys({ secret: SECRET, ...LOGIN });
    expect((await refresh(mounted(keys), createToken(keys, "github", "octocat"))).status).toBe(401);
  });

  it("refuses a session revoked while its identity re-check was in flight", async () => {
    const keys = tokenKeys({ secret: SECRET, ...LOGIN });
    // The membership check is the await a revoke-all can land in.
    const app = mounted(keys, { github: github(async () => (keys.epoch.bump(), true)) });
    const res = await refresh(app, createToken(keys, "github", "octocat"));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ reloginRequired: true });
  });

  it("refuses a Slack session when no bot token can re-check the user", async () => {
    const keys = tokenKeys({ secret: SECRET, ...LOGIN });
    const token = createToken(keys, "slack", undefined, { slackUserId: "U1", slackTeamId: "T1" });
    const res = await refresh(mounted(keys), token);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ reloginRequired: true });
  });

  it("refuses a token minted before the epoch was bumped", async () => {
    const keys = tokenKeys({ secret: SECRET, ...LOGIN });
    const app = mounted(keys);
    const token = createToken(keys, "password");
    expect((await refresh(app, token)).status).toBe(200);
    keys.epoch.bump();
    expect((await refresh(app, token)).status).toBe(401);
  });
});

describe("POST /auth/revoke-all", () => {
  it("signs every session out, the caller's included", async () => {
    const keys = tokenKeys({ secret: SECRET, ...LOGIN });
    const app = mounted(keys);
    const mine = createToken(keys, "password");
    const other = createToken(keys, "slack");
    const get = (t: string) =>
      app.fetch(new Request("http://localhost/admin/api/config", { headers: { authorization: `Bearer ${t}` } }));
    expect((await get(other)).status).toBe(200);

    const unauthed = await app.fetch(new Request("http://localhost/admin/api/auth/revoke-all", { method: "POST" }));
    expect(unauthed.status).toBe(401);

    const res = await app.fetch(
      new Request("http://localhost/admin/api/auth/revoke-all", { method: "POST", headers: { authorization: `Bearer ${mine}` } }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ revoked: true });
    expect((await get(mine)).status).toBe(401);
    expect((await get(other)).status).toBe(401);
    expect((await get(createToken(keys, "password"))).status).toBe(200);
  });
});

describe("openSessionEpoch", () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "session-epoch-"));
  });
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

  it("creates the epoch at mode 0600, keeps it across boots, and a bump persists", () => {
    const path = join(stateDir, SESSION_EPOCH_FILE);
    const first = openSessionEpoch({ stateDir, log: noopLogger });
    const value = first.current();
    expect(value).toMatch(/^[0-9a-f]{32}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(openSessionEpoch({ stateDir, log: noopLogger }).current()).toBe(value);

    const bumped = first.bump();
    expect(bumped).not.toBe(value);
    expect(first.current()).toBe(bumped);
    expect(readFileSync(path, "utf8").trim()).toBe(bumped);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(stateDir)).toEqual([SESSION_EPOCH_FILE]);
    expect(openSessionEpoch({ stateDir, log: noopLogger }).current()).toBe(bumped);
  });
});

describe("recheckIdentity — Slack", () => {
  const slack: TokenPayload = { exp: 0, method: "slack", slackUserId: "U1", slackTeamId: "T1", slackTeamDomain: "acme" };
  const users = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

  it.each([
    ["an active user in the team", users({ ok: true, user: { team_id: "T1" } }), true],
    ["a deleted user", users({ ok: true, user: { team_id: "T1", deleted: true } }), false],
    ["a user in another team", users({ ok: true, user: { team_id: "T2" } }), false],
    ["user_not_found", users({ ok: false, error: "user_not_found" }), false],
    ["an HTTP error", users({}, 500), false],
    ["a network error", (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch, false],
  ])("%s → ok=%s", async (_name, fetchImpl, ok) => {
    const result = await recheckIdentity(slack, { slackBotToken: "xoxb-1", slackAllowedWorkspace: "T1", fetch: fetchImpl });
    expect(result.ok).toBe(ok);
  });

  it("refuses a session from a workspace no longer allowed, before asking Slack", async () => {
    const result = await recheckIdentity(slack, { slackBotToken: "xoxb-1", slackAllowedWorkspace: "T9", fetch: users({}, 500) });
    expect(result).toEqual({ ok: false, reason: "workspace_not_allowed" });
  });

  it("without a bot token, refuses: the user cannot be re-checked", async () => {
    expect(await recheckIdentity(slack, { slackAllowedWorkspace: "acme" })).toEqual({ ok: false, reason: "slack_recheck_unavailable" });
  });
});
