/**
 * Login policy: Slack sign-in needs an allowed workspace (or an explicit `*`),
 * password login backs off
 * after repeated failures, and the public health route names no path.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminRoutes, type AdminConfig } from "#src/admin/routes.js";
import { createToken, decodeToken, tokenKeys, verifyToken } from "#src/admin/auth.js";
import { recheckIdentity } from "#src/admin/session-recheck.js";
import { PASSWORD_BACKOFF, PasswordLoginBackoff } from "#src/admin/password-backoff.js";
import type { StateDb } from "#src/state/db.js";
import type { SessionReader } from "#src/admin/sessions.js";
import { noopLogger } from "lastlight-workflow-engine";

const { errorSpy, warnSpy } = vi.hoisted(() => ({ errorSpy: vi.fn(), warnSpy: vi.fn() }));
// The default backoff logs through this mock too.
vi.mock("#src/logging/logger.js", () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: errorSpy, fatal: vi.fn(), child: () => l };
  return { logger: () => l };
});

vi.mock("arctic", () => {
  class Slack {
    createAuthorizationURL() {
      return new URL("https://slack.com/openid/connect/authorize?mocked=1");
    }
  }
  class GitHub {
    createAuthorizationURL() {
      return new URL("https://github.com/login/oauth/authorize?mocked=1");
    }
  }
  return { Slack, GitHub };
});

const SECRET = "0123456789abcdef-test";
const sessions = {} as unknown as SessionReader;
const SLACK = {
  slackOAuthClientId: "C123",
  slackOAuthClientSecret: "secret",
  slackOAuthRedirectUri: "http://localhost/callback",
};

function routes(db: StateDb, over: Partial<AdminConfig> = {}) {
  return createAdminRoutes(db, sessions, sessions, {
    stateDir: "/srv/lastlight/state",
    sessionsDir: "/srv/lastlight/state/sessions",
    adminPassword: "",
    adminSecret: SECRET,
    ...over,
  });
}

function fakeDb(): StateDb {
  return {
    activity: { record: async () => {} },
    users: { upsertSlackUser: vi.fn(async () => ({ id: "u", isBlocked: false, emailIsPlaceholder: false })) },
  } as unknown as StateDb;
}

/** Route the Slack token exchange and the userInfo call. */
function slackFetch(userInfo: Record<string, unknown>) {
  return vi.fn(async (url: string | URL | Request) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const body = u.includes("openid.connect.token") ? { ok: true, access_token: "xoxp_test" } : userInfo;
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

async function slackCallback(app: ReturnType<typeof createAdminRoutes>, userInfo: Record<string, unknown>) {
  const original = global.fetch;
  global.fetch = slackFetch(userInfo);
  try {
    return await app.fetch(
      new Request("http://localhost/oauth/slack/callback?code=abc&state=s1", {
        headers: { Cookie: "slack_oauth_state=s1; lastlight_login_nonce=dashboard-nonce-0123456789" },
      }),
    );
  } finally {
    global.fetch = original;
  }
}

/** Redeem the callback's `login_code` with the dashboard's nonce, as the dashboard does. */
async function tokenFrom(app: ReturnType<typeof createAdminRoutes>, res: Response): Promise<string> {
  const code = new URL(res.headers.get("location")!, "http://localhost").searchParams.get("login_code");
  const exchanged = await app.fetch(
    new Request("http://localhost/auth/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, nonce: "dashboard-nonce-0123456789" }),
    }),
  );
  return ((await exchanged.json()) as { token: string }).token;
}

beforeEach(() => {
  errorSpy.mockClear();
  warnSpy.mockClear();
});

describe("Slack sign-in needs an allowed workspace", () => {
  it("is disabled with only a client id and secret, and says so at boot", async () => {
    const app = routes(fakeDb(), SLACK);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const body = (await (await app.fetch(new Request("http://localhost/auth-required"))).json()) as { slackOAuth: boolean };
    expect(body.slackOAuth).toBe(false);
    expect((await app.fetch(new Request("http://localhost/oauth/slack/authorize"))).status).toBe(404);
    expect((await slackCallback(app, { "https://slack.com/team_id": "T1" })).status).toBe(404);
  });

  it("is enabled with an explicit `*`, accepting any workspace", async () => {
    const app = routes(fakeDb(), { ...SLACK, slackAllowedWorkspace: "*" });
    expect(errorSpy).not.toHaveBeenCalled();
    expect((await app.fetch(new Request("http://localhost/oauth/slack/authorize?nonce=dashboard-nonce-0123456789"))).status).toBe(302);
    const res = await slackCallback(app, { "https://slack.com/team_id": "TANY", "https://slack.com/user_id": "U1" });
    expect(res.status).toBe(302);
    expect(decodeToken(await tokenFrom(app, res))?.method).toBe("slack");
  });

  it("rejects a callback whose team_id is not the allowed workspace", async () => {
    const app = routes(fakeDb(), { ...SLACK, slackAllowedWorkspace: "T00001" });
    const res = await slackCallback(app, { "https://slack.com/team_id": "T99999", "https://slack.com/user_id": "U1" });
    expect(res.status).toBe(403);
    // A response with no team at all is refused too.
    expect((await slackCallback(app, { "https://slack.com/user_id": "U1" })).status).toBe(403);
  });

  it("a Slack token stops verifying once Slack sign-in is no longer enabled", () => {
    const enabled = tokenKeys({ secret: SECRET, adminPassword: "a-long-enough-password", ...SLACK, slackAllowedWorkspace: "T1" });
    const token = createToken(enabled, "slack", undefined, { slackUserId: "U1", slackTeamId: "T1" });
    expect(verifyToken(token, enabled)).not.toBeNull();
    const withoutWorkspace = tokenKeys({ secret: SECRET, adminPassword: "a-long-enough-password", ...SLACK, epoch: enabled.epoch });
    expect(withoutWorkspace.methods.has("slack")).toBe(false);
    expect(verifyToken(token, withoutWorkspace)).toBeNull();
  });

  it("refresh accepts any workspace under `*` and refuses when none is allowed", async () => {
    const payload = { method: "slack" as const, slackUserId: "U1", slackTeamId: "T1", exp: 0 };
    const slackApi = { slackBotToken: "xoxb-1", fetch: (async () => new Response(JSON.stringify({ ok: true, user: { team_id: "T1" } }))) as typeof fetch };
    expect((await recheckIdentity(payload, { slackAllowedWorkspace: "*", ...slackApi })).ok).toBe(true);
    expect((await recheckIdentity(payload, slackApi)).ok).toBe(false);
  });
});

describe("password login backoff", () => {
  const clock = () => {
    let t = 1_000_000;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  };

  it("engages after 5 failures within 60 s, doubles per further failure, and caps at 60 s", () => {
    const c = clock();
    const warn = vi.fn();
    const b = new PasswordLoginBackoff({ now: c.now, log: { ...noopLogger, warn } });
    for (let i = 0; i < PASSWORD_BACKOFF.threshold - 1; i++) b.recordFailure();
    expect(b.retryAfterSeconds()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    b.recordFailure();
    expect(warn).toHaveBeenCalledTimes(1);
    const seen = [b.retryAfterSeconds()];
    for (let i = 0; i < 6; i++) {
      c.advance(seen[seen.length - 1]! * 1000);
      expect(b.retryAfterSeconds()).toBe(0);
      b.recordFailure();
      seen.push(b.retryAfterSeconds());
    }
    expect(seen).toEqual([15, 30, 60, 60, 60, 60, 60]);
  });

  it("does not engage on failures spread wider than the window", () => {
    const c = clock();
    const b = new PasswordLoginBackoff({ now: c.now });
    for (let i = 0; i < 10; i++) {
      b.recordFailure();
      c.advance(20_001);
    }
    expect(b.retryAfterSeconds()).toBe(0);
  });

  it("a success resets it", () => {
    const c = clock();
    const b = new PasswordLoginBackoff({ now: c.now });
    for (let i = 0; i < 5; i++) b.recordFailure();
    c.advance(60_000);
    b.recordSuccess();
    b.recordFailure();
    expect(b.retryAfterSeconds()).toBe(0);
  });

  it("the route answers 429 with Retry-After and leaves OAuth and refresh alone", async () => {
    const c = clock();
    const backoff = new PasswordLoginBackoff({ now: c.now });
    const password = "correct-horse-battery";
    const keys = tokenKeys({ secret: SECRET, adminPassword: password, ...SLACK, slackAllowedWorkspace: "*", githubOAuthClientId: "g", githubOAuthClientSecret: "s", githubAllowedOrg: "*" });
    const app = routes(fakeDb(), {
      adminPassword: password,
      ...SLACK,
      slackAllowedWorkspace: "*",
      githubOAuthClientId: "g",
      githubOAuthClientSecret: "s",
      githubAllowedOrg: "*",
      tokenKeys: keys,
      passwordBackoff: backoff,
    });
    const login = (pw: string) =>
      app.fetch(new Request("http://localhost/login", { method: "POST", body: JSON.stringify({ password: pw }) }));

    for (let i = 0; i < 5; i++) expect((await login("wrong")).status).toBe(401);
    const blocked = await login(password);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe("15");

    expect((await app.fetch(new Request("http://localhost/oauth/slack/authorize?nonce=dashboard-nonce-0123456789"))).status).toBe(302);
    expect((await app.fetch(new Request("http://localhost/oauth/github/authorize?nonce=dashboard-nonce-0123456789"))).status).toBe(302);
    const githubToken = createToken(keys, "github", "octocat");
    const refreshed = await app.fetch(
      new Request("http://localhost/token/refresh", { method: "POST", headers: { Authorization: `Bearer ${githubToken}` } }),
    );
    expect(refreshed.status).toBe(200);

    c.advance(15_000);
    expect((await login(password)).status).toBe(200);
    expect((await login("wrong")).status).toBe(401);
  });
});

describe("GET /health", () => {
  it("answers liveness without any filesystem path", async () => {
    const res = await routes(fakeDb(), { authDisabled: true }).fetch(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});
