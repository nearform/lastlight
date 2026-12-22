import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { markRunLive } from "#src/workflows/live-runs.js";
import { NO_ENGINE_ERROR } from "#src/workflows/durable/engine-less-runs.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createAdminRoutes, safeArtifactFilename, type AdminConfig } from "#src/admin/routes.js";
import { mountAdmin, ADMIN_SECURITY_HEADERS, PUBLIC_ARTIFACT_MAX_BYTES, PUBLIC_ARTIFACT_STREAM_DEADLINE_MS } from "#src/admin/index.js";
import { testToken, GITHUB_OAUTH_TEST_CONFIG } from "../helpers/admin-token.js";
import { JiraHealth } from "#src/engine/jira/health.js";
import { BuildAssetStore } from "#src/state/build-assets.js";
import { artifactSig, artifactUrlKey } from "#src/admin/artifact-url.js";
import { registerRunEngine, resetRunEnginesForTest, type StateDb } from "#src/state/db.js";
import type { SessionReader } from "#src/admin/sessions.js";
import { makeTestDb } from "../helpers/state-db.js";
import {
  setRuntimeConfig,
  resetRuntimeConfigForTests,
  type LastLightConfig,
} from "#src/config/config.js";
import { RunId } from "#src/sandbox/k8s/run-id.js";
import { setStoredRepoApproval } from "#src/managed-repos.js";
import type { GitHubClient } from "#src/engine/github/github.js";

// The dashboard bundle (dashboard/dist) is not built for unit tests, so the
// static handler stands in: the SPA-fallback registrations (which pass `path`)
// answer with an HTML shell, the asset handler falls through.
vi.mock("@hono/node-server/serve-static", () => ({
  serveStatic: (opts: { path?: string }) =>
    async (c: import("hono").Context, next: () => Promise<void>) =>
      opts.path ? c.html("<!doctype html><html><body>dashboard</body></html>") : next(),
}));

// Mock docker so tests don't need a running daemon
vi.mock("#src/admin/docker.js", () => ({
  listRunningContainers: vi.fn(async () => []),
  killContainer: vi.fn(async () => {}),
  getContainerStats: vi.fn(async () => []),
  getHostStats: vi.fn(async () => null),
}));

/**
 * `ReclaimResult.census` — what the reclaim OBSERVED, as opposed to what it
 * removed. The cancel route never reads it, so a zeroed one keeps the mocks
 * shaped like the real return type without inventing numbers.
 */
const { EMPTY_CENSUS } = vi.hoisted(() => ({
  EMPTY_CENSUS: { pvcsFound: 0, pvcsLive: 0, pvcsStale: 0, pvcsCurrent: 0, deletedStale: 0, deletedOverCap: 0, deletedFailed: 0 },
}));

// Mock the k8s client + reclaim modules so the cancel-route tests never touch
// a real cluster: `makeK8sApis` would throw off-cluster (no kubeconfig)
// before the route even reaches `reclaimSandbox`.
vi.mock("#src/sandbox/k8s/client.js", () => ({
  makeK8sApis: vi.fn(() => ({}) as unknown),
}));
vi.mock("#src/sandbox/k8s/reclaim.js", () => ({
  reclaimSandbox: vi.fn(async () => ({ podsDeleted: 0, pvcsDeleted: 0, census: EMPTY_CENSUS })),
}));

// The cancel route's workspace reap (src/sandbox/reap.js) — and now several
// admin-route diagnostics (OAuth config/callback failures, cancel/retry/resume
// failures) — log via the pino LoggerPort instead of console. Mock the logger
// module so the suite's stderr stays free of real pino JSON, and expose
// error/warn as named hoisted spies so the OAuth tests below can assert a
// failure was logged (previously done via `vi.spyOn(console, ...)`).
const { errorSpy, warnSpy } = vi.hoisted(() => ({ errorSpy: vi.fn(), warnSpy: vi.fn() }));
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: errorSpy,
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

// Pin the cron definitions the /crons routes resolve against, so the trigger
// tests don't depend on the bundled crons/*.yaml fixture set. Other
// loader exports (getWorkflow, listAgentWorkflows, …) pass through unchanged.
vi.mock("#src/workflows/loader.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#src/workflows/loader.js")>();
  return {
    ...actual,
    getCrons: vi.fn(() => [
      { name: "test-cron", workflow: "repo-health", schedule: "0 9 * * 1", context: { foo: "bar" } },
    ]),
  };
});

// Mock arctic so we control OAuth flow without hitting Slack or GitHub
vi.mock("arctic", () => {
  class Slack {
    createAuthorizationURL(_state: string, _scopes: string[]) {
      return new URL("https://slack.com/openid/connect/authorize?mocked=1");
    }
    async validateAuthorizationCode(_code: string) {
      return { accessToken: () => "mock-slack-access-token" };
    }
  }
  class GitHub {
    createAuthorizationURL(_state: string, _scopes: string[]) {
      return new URL("https://github.com/login/oauth/authorize?mocked=1");
    }
    async validateAuthorizationCode(_code: string) {
      return { accessToken: () => "mock-github-access-token" };
    }
  }
  return { Slack, GitHub };
});

// Minimal mocks
const mockDb = {
  executions: {
    executionStats: vi.fn(() => ({ total: 0, running: 0, success: 0, failed: 0 })),
    dailyStats: vi.fn(() => []),
    hourlyStats: vi.fn(() => []),
    allExecutions: vi.fn(() => []),
    runningExecutions: vi.fn(() => []),
  },
  runs: {
    list: vi.fn(() => ({ runs: [], total: 0 })),
    distinctNames: vi.fn(() => []),
    distinctRepos: vi.fn(() => []),
    getRun: vi.fn(() => null),
  },
  approvals: {
    listPending: vi.fn(() => []),
    listByArtifact: vi.fn(() => []),
  },
  users: {
    findByLogin: vi.fn(() => null),
    findByEmail: vi.fn(() => null),
    findBySlackUserId: vi.fn(() => null),
    getOrCreateUserByGithub: vi.fn(),
    upsertSlackUser: vi.fn(),
  },
} as unknown as StateDb;

const mockSessions = {
  listSessions: vi.fn(async () => []),
  getSessionMeta: vi.fn(async () => null),
  exists: vi.fn(() => false),
  read: vi.fn(async () => []),
  getFilePath: vi.fn(() => null),
  normalizeRawLine: vi.fn((raw: Record<string, unknown>) => [raw]),
} as unknown as SessionReader;

function makeConfig(overrides: Partial<AdminConfig> = {}): AdminConfig {
  return {
    stateDir: "/tmp",
    sessionsDir: "/tmp/sessions",
    adminPassword: "test-password",
    adminSecret: "test-secret",
    authDisabled: true,
    ...overrides,
  };
}

/** The dashboard's login nonce, and the cookie OAuth `authorize` sets from it. */
const NONCE = "dashboard-nonce-0123456789";
const NONCE_COOKIE = `lastlight_login_nonce=${NONCE}`;

/** Redeem the `login_code` an OAuth callback redirected with, as the dashboard does. */
async function exchangeLoginCode(app: ReturnType<typeof createAdminRoutes>, location: string, nonce: string): Promise<string> {
  const code = new URL(location, "http://localhost").searchParams.get("login_code");
  const res = await app.fetch(
    new Request("http://localhost/auth/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, nonce }),
    }),
  );
  if (res.status !== 200) throw new Error(`exchange failed: ${res.status}`);
  return ((await res.json()) as { token: string }).token;
}

async function request(app: ReturnType<typeof createAdminRoutes>, path: string, opts: RequestInit = {}) {
  const req = new Request(`http://localhost${path}`, opts);
  return app.fetch(req);
}

describe("GET /auth-required", () => {
  it("returns slackOAuth: false when not configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig());
    const res = await request(app, "/auth-required");
    const body = await res.json() as { required: boolean; slackOAuth: boolean };
    expect(res.status).toBe(200);
    expect(body.slackOAuth).toBe(false);
    expect(body.required).toBe(true);
  });

  it("returns slackOAuth: true when client ID and secret are configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      slackOAuthClientId: "C123",
      slackOAuthClientSecret: "secret",
      slackAllowedWorkspace: "*",
    }));
    const res = await request(app, "/auth-required");
    const body = await res.json() as { required: boolean; slackOAuth: boolean };
    expect(res.status).toBe(200);
    expect(body.slackOAuth).toBe(true);
  });

  it("returns slackOAuth: false when only clientId is set (secret missing)", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      slackOAuthClientId: "C123",
    }));
    const res = await request(app, "/auth-required");
    const body = await res.json() as { slackOAuth: boolean };
    expect(body.slackOAuth).toBe(false);
  });
});

describe("GET /oauth/slack/authorize", () => {
  it("returns 404 when Slack OAuth not configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig());
    const res = await request(app, `/oauth/slack/authorize?nonce=${NONCE}`);
    expect(res.status).toBe(404);
  });

  it("redirects to Slack when configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      slackOAuthClientId: "C123",
      slackOAuthClientSecret: "secret",
      slackAllowedWorkspace: "*",
      slackOAuthRedirectUri: "http://localhost/callback",
    }));
    const res = await request(app, `/oauth/slack/authorize?nonce=${NONCE}`);
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("slack.com");
  });
});

describe("GET /oauth/slack/callback", () => {
  it("returns 404 when Slack OAuth not configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig());
    const res = await request(app, "/oauth/slack/callback?code=abc&state=xyz");
    expect(res.status).toBe(404);
  });

  it("returns 400 when state is missing or mismatched", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      slackOAuthClientId: "C123",
      slackOAuthClientSecret: "secret",
      slackAllowedWorkspace: "*",
      slackOAuthRedirectUri: "http://localhost/callback",
    }));
    // No cookie set → state mismatch
    const res = await request(app, "/oauth/slack/callback?code=abc&state=bad-state");
    expect(res.status).toBe(400);
  });

  it("returns 403 when workspace does not match", async () => {
    // Mock fetch to return a different team
    const originalFetch = global.fetch;
    global.fetch = mockSlackFetch({
      sub: "U99999",
      "https://slack.com/team_id": "T99999",
      "https://slack.com/team_domain": "other-team",
    });

    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      slackOAuthClientId: "C123",
      slackOAuthClientSecret: "secret",
      slackOAuthRedirectUri: "http://localhost/callback",
      slackAllowedWorkspace: "T00001",
    }));

    // Simulate request with matching state cookie
    const state = "teststate123";
    const req = new Request(`http://localhost/oauth/slack/callback?code=abc&state=${state}`, {
      headers: { Cookie: `slack_oauth_state=${state}; ${NONCE_COOKIE}` },
    });
    const res = await app.fetch(req);
    expect(res.status).toBe(403);

    global.fetch = originalFetch;
  });

  it("redirects with token when workspace matches by team_id", async () => {
    const originalFetch = global.fetch;
    global.fetch = mockSlackFetch({
      sub: "U00001",
      "https://slack.com/team_id": "T00001",
      "https://slack.com/team_domain": "my-team",
    });

    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      slackOAuthClientId: "C123",
      slackOAuthClientSecret: "secret",
      slackOAuthRedirectUri: "http://localhost/callback",
      slackAllowedWorkspace: "T00001",
    }));

    const state = "teststate456";
    const req = new Request(`http://localhost/oauth/slack/callback?code=abc&state=${state}`, {
      headers: { Cookie: `slack_oauth_state=${state}; ${NONCE_COOKIE}` },
    });
    const res = await app.fetch(req);
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("/admin/?login_code=");

    global.fetch = originalFetch;
  });

  it("redirects with token for any workspace when the allowed workspace is \"*\"", async () => {
    const originalFetch = global.fetch;
    global.fetch = mockSlackFetch({
      sub: "UANY",
      "https://slack.com/team_id": "TANY",
      "https://slack.com/team_domain": "any-team",
    });

    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      slackOAuthClientId: "C123",
      slackOAuthClientSecret: "secret",
      slackAllowedWorkspace: "*",
      slackOAuthRedirectUri: "http://localhost/callback",
    }));

    const state = "teststate789";
    const req = new Request(`http://localhost/oauth/slack/callback?code=abc&state=${state}`, {
      headers: { Cookie: `slack_oauth_state=${state}; ${NONCE_COOKIE}` },
    });
    const res = await app.fetch(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/admin/?login_code=");

    global.fetch = originalFetch;
  });
});

describe("GET /auth-required (GitHub OAuth)", () => {
  it("returns githubOAuth: false when not configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig());
    const res = await request(app, "/auth-required");
    const body = await res.json() as { required: boolean; slackOAuth: boolean; githubOAuth: boolean };
    expect(res.status).toBe(200);
    expect(body.githubOAuth).toBe(false);
  });

  it("returns githubOAuth: true when client ID, secret, and allowed org are configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubAllowedOrg: "acme",
    }));
    const res = await request(app, "/auth-required");
    const body = await res.json() as { githubOAuth: boolean };
    expect(res.status).toBe(200);
    expect(body.githubOAuth).toBe(true);
  });

  it("returns githubOAuth: true when allowed org is \"*\" (allow any user)", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubAllowedOrg: "*",
    }));
    const res = await request(app, "/auth-required");
    const body = await res.json() as { githubOAuth: boolean };
    expect(body.githubOAuth).toBe(true);
  });

  it("returns githubOAuth: false when only clientId is set (secret missing)", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
    }));
    const res = await request(app, "/auth-required");
    const body = await res.json() as { githubOAuth: boolean };
    expect(body.githubOAuth).toBe(false);
  });

  it("returns githubOAuth: false when id+secret set but allowed org is missing", async () => {
    errorSpy.mockClear();
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
    }));
    const res = await request(app, "/auth-required");
    const body = await res.json() as { githubOAuth: boolean };
    expect(body.githubOAuth).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
  });
});

describe("GET /oauth/github/authorize", () => {
  it("returns 404 when GitHub OAuth not configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig());
    const res = await request(app, `/oauth/github/authorize?nonce=${NONCE}`);
    expect(res.status).toBe(404);
  });

  it("returns 404 when id+secret set but allowed org is missing", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
    }));
    const res = await request(app, `/oauth/github/authorize?nonce=${NONCE}`);
    expect(res.status).toBe(404);
  });

  it("redirects to GitHub when configured with an allowed org", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "acme",
    }));
    const res = await request(app, `/oauth/github/authorize?nonce=${NONCE}`);
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("github.com");
  });

  it("sets github_oauth_state cookie when configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "acme",
    }));
    const res = await request(app, `/oauth/github/authorize?nonce=${NONCE}`);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("github_oauth_state=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
  });
});

/** Helper: mock global.fetch routing the token exchange, /user and /orgs/... to different responses */
function mockGithubFetch({ userLogin, orgStatus }: { userLogin: string; orgStatus?: number }) {
  return vi.fn(async (url: string | URL | Request) => {
    const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    // The confidential-client token exchange (exchangeOAuth2Code) POSTs here.
    if (urlStr.includes("login/oauth/access_token")) {
      return new Response(
        JSON.stringify({ access_token: "gho_test_token" }),
        { headers: { "Content-Type": "application/json" } },
      );
    }
    if (urlStr.includes("/orgs/")) {
      return new Response(null, { status: orgStatus ?? 204 });
    }
    // Default: /user
    return new Response(
      JSON.stringify({ login: userLogin }),
      { headers: { "Content-Type": "application/json" } },
    );
  });
}

/** Helper: mock global.fetch routing the Slack token exchange vs the userInfo endpoint. */
function mockSlackFetch(userInfo: Record<string, unknown>) {
  return vi.fn(async (url: string | URL | Request) => {
    const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    // The confidential-client token exchange (exchangeOAuth2Code) POSTs here.
    if (urlStr.includes("openid.connect.token")) {
      return new Response(
        JSON.stringify({ ok: true, access_token: "xoxp_test_token" }),
        { headers: { "Content-Type": "application/json" } },
      );
    }
    // openid.connect.userInfo
    return new Response(JSON.stringify(userInfo), { headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

describe("GET /oauth/github/callback", () => {
  it("returns 404 when GitHub OAuth not configured", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig());
    const res = await request(app, "/oauth/github/callback?code=abc&state=xyz");
    expect(res.status).toBe(404);
  });

  it("returns 400 when state is missing or mismatched", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "acme",
    }));
    // No cookie set → state mismatch
    const res = await request(app, "/oauth/github/callback?code=abc&state=bad-state");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/?error=oauth_state");
  });

  it("redirects to /admin/?error=oauth_code when code is missing", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubAllowedOrg: "acme",
    }));
    const state = "teststate000";
    const req = new Request(`http://localhost/oauth/github/callback?state=${state}`, {
      headers: { Cookie: `github_oauth_state=${state}; ${NONCE_COOKIE}` },
    });
    const res = await app.fetch(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/?error=oauth_code");
  });

  it("redirects with token and skips org fetch when allowlist is \"*\"", async () => {
    const originalFetch = global.fetch;
    const fetchMock = mockGithubFetch({ userLogin: "alice" });
    global.fetch = fetchMock;

    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "*",
    }));

    const state = "teststate111";
    const req = new Request(`http://localhost/oauth/github/callback?code=abc&state=${state}`, {
      headers: { Cookie: `github_oauth_state=${state}; ${NONCE_COOKIE}` },
    });
    const res = await app.fetch(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/admin/?login_code=");
    // Must not have called the /orgs/ membership endpoint under "*"
    const calls = fetchMock.mock.calls.map((c) => {
      const u = c[0];
      return typeof u === "string" ? u : u instanceof URL ? u.href : u.url;
    });
    expect(calls.some((u) => u.includes("/orgs/"))).toBe(false);

    global.fetch = originalFetch;
  });

  it("redirects with token when org membership returns 204", async () => {
    const originalFetch = global.fetch;
    global.fetch = mockGithubFetch({ userLogin: "alice", orgStatus: 204 });

    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "acme",
    }));

    const state = "teststate222";
    const req = new Request(`http://localhost/oauth/github/callback?code=abc&state=${state}`, {
      headers: { Cookie: `github_oauth_state=${state}; ${NONCE_COOKIE}` },
    });
    const res = await app.fetch(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/admin/?login_code=");

    global.fetch = originalFetch;
  });

  it("redirects to /admin/?error=github_org when membership returns 404 (not a member)", async () => {
    const originalFetch = global.fetch;
    warnSpy.mockClear();
    global.fetch = mockGithubFetch({ userLogin: "alice", orgStatus: 404 });

    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "acme",
    }));

    const state = "teststate333";
    const req = new Request(`http://localhost/oauth/github/callback?code=abc&state=${state}`, {
      headers: { Cookie: `github_oauth_state=${state}; ${NONCE_COOKIE}` },
    });
    const res = await app.fetch(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/?error=github_org");
    expect(warnSpy).toHaveBeenCalled();

    global.fetch = originalFetch;
  });

  it("redirects to /admin/?error=github_org when membership returns 302 (insufficient visibility)", async () => {
    const originalFetch = global.fetch;
    warnSpy.mockClear();
    global.fetch = mockGithubFetch({ userLogin: "alice", orgStatus: 302 });

    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "acme",
    }));

    const state = "teststate444";
    const req = new Request(`http://localhost/oauth/github/callback?code=abc&state=${state}`, {
      headers: { Cookie: `github_oauth_state=${state}; ${NONCE_COOKIE}` },
    });
    const res = await app.fetch(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/?error=github_org");
    expect(warnSpy).toHaveBeenCalled();

    global.fetch = originalFetch;
  });
});

// Identity capture on login (issue #205). Uses a real in-memory StateDb so the
// created `users` row can be asserted, and decodes the minted token to prove
// the verified login rides it + survives refresh.
describe("OAuth identity capture (issue #205)", () => {
  /** GitHub fetch mock that returns a full /user profile + /user/emails list. */
  function mockGithubFetchFull(opts: {
    id: number;
    login: string;
    name?: string | null;
    email?: string | null;
    avatarUrl?: string | null;
    primaryEmail?: string;
    orgStatus?: number;
  }) {
    return vi.fn(async (url: string | URL | Request) => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (urlStr.includes("login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "gho_test" }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (urlStr.includes("/user/emails")) {
        return new Response(
          JSON.stringify([
            { email: "unverified@example.com", primary: false, verified: false },
            { email: opts.primaryEmail ?? "primary@example.com", primary: true, verified: true },
          ]),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (urlStr.includes("/orgs/")) {
        return new Response(null, { status: opts.orgStatus ?? 204 });
      }
      // /user
      return new Response(
        JSON.stringify({
          id: opts.id,
          login: opts.login,
          name: opts.name ?? null,
          email: opts.email ?? null,
          avatar_url: opts.avatarUrl ?? null,
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
  }

  async function tokenFromRedirect(app: ReturnType<typeof createAdminRoutes>, location: string): Promise<string> {
    return exchangeLoginCode(app, location, NONCE);
  }

  let realDb: StateDb;
  beforeEach(async () => {
    realDb = await makeTestDb();
  });

  it("GitHub login creates a users row + carries the login in the token", async () => {
    const originalFetch = global.fetch;
    global.fetch = mockGithubFetchFull({
      id: 4242,
      login: "octocat",
      name: "The Octocat",
      avatarUrl: "https://avatars/oct.png",
    });
    const { decodeToken } = await import("#src/admin/auth.js");

    const app = createAdminRoutes(realDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "acme",
    }));

    const state = "s-gh-1";
    const res = await app.fetch(
      new Request(`http://localhost/oauth/github/callback?code=abc&state=${state}`, {
        headers: { Cookie: `github_oauth_state=${state}; ${NONCE_COOKIE}` },
      }),
    );
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("/admin/?login_code=");

    // A users row was created with the profile fields + the /user/emails fallback.
    const user = await realDb.users.findByGithubId(4242);
    expect(user?.login).toBe("octocat");
    expect(user?.name).toBe("The Octocat");
    expect(user?.avatarUrl).toBe("https://avatars/oct.png");
    expect(user?.email).toBe("primary@example.com"); // primary+verified from /user/emails

    // The token carries the verified login.
    expect(decodeToken(await tokenFromRedirect(app, location))?.login).toBe("octocat");

    global.fetch = originalFetch;
  });

  it("persists identity even under githubAllowAnyUser (no org gate)", async () => {
    const originalFetch = global.fetch;
    global.fetch = mockGithubFetchFull({ id: 7, login: "anyuser", email: "any@example.com" });

    const app = createAdminRoutes(realDb, mockSessions, mockSessions, makeConfig({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "*",
    }));

    const state = "s-gh-2";
    const res = await app.fetch(
      new Request(`http://localhost/oauth/github/callback?code=abc&state=${state}`, {
        headers: { Cookie: `github_oauth_state=${state}; ${NONCE_COOKIE}` },
      }),
    );
    expect(res.status).toBe(302);
    expect((await realDb.users.findByGithubId(7))?.login).toBe("anyuser");
    expect((await realDb.users.findByGithubId(7))?.email).toBe("any@example.com"); // from /user, no fallback

    global.fetch = originalFetch;
  });

  it("Slack login whose email matches a GitHub row stays a separate identity", async () => {
    // Seed a GitHub identity first.
    await realDb.users.getOrCreateUserByGithub({ githubId: 99, login: "dev", email: "dev@corp.com" });

    const originalFetch = global.fetch;
    global.fetch = mockSlackFetch({
      sub: "U777",
      name: "Dev Eloper",
      email: "dev@corp.com",
      "https://slack.com/team_id": "TANY",
      "https://slack.com/user_id": "U777",
    });
    const { decodeToken } = await import("#src/admin/auth.js");

    const app = createAdminRoutes(realDb, mockSessions, mockSessions, makeConfig({
      slackOAuthClientId: "C123",
      slackOAuthClientSecret: "secret",
      slackAllowedWorkspace: "*",
      slackOAuthRedirectUri: "http://localhost/callback",
    }));

    const state = "s-slack-1";
    const res = await app.fetch(
      new Request(`http://localhost/oauth/slack/callback?code=abc&state=${state}`, {
        headers: { Cookie: `slack_oauth_state=${state}; ${NONCE_COOKIE}` },
      }),
    );
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";

    // A Slack-only row; the GitHub row is untouched and the token has no login.
    const slackRow = await realDb.users.findBySlackUserId("U777");
    expect(slackRow?.login).toBeUndefined();
    expect((await realDb.users.findByGithubId(99))?.slackUserId).toBeUndefined();
    expect(decodeToken(await tokenFromRedirect(app, location))?.login).toBeUndefined();

    global.fetch = originalFetch;
  });
});

describe("POST /login (password)", () => {
  it("still works with correct password", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      adminPassword: "correct",
    }));
    const res = await request(app, "/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "correct" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { token: string };
    expect(typeof body.token).toBe("string");
  });

  it("rejects wrong password", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({
      adminPassword: "correct",
    }));
    const res = await request(app, "/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong" }),
    });
    expect(res.status).toBe(401);
  });
});

describe("GET /workflow-runs/:id — actor enrichment (issue #205)", () => {
  function makeDetailDb(opts: {
    triggeredBy?: string;
    user?: { login?: string; name?: string | null; avatarUrl?: string | null } | null;
    /** `null`: a legacy row with no actor type. Default `github` when there is a triggeredBy. */
    actorType?: string | null;
  }): StateDb {
    const findByLogin = vi.fn(() => opts.user ?? null);
    return {
      ...((mockDb as unknown) as Record<string, unknown>),
      runs: {
        ...((mockDb as unknown as { runs: Record<string, unknown> }).runs),
        getRun: vi.fn(() => ({
          id: "r1",
          workflowName: "pr-review",
          triggerId: "t1",
          currentPhase: "review",
          phaseHistory: [],
          status: "succeeded",
          triggeredBy: opts.triggeredBy,
          triggerActorType:
            opts.actorType === null ? undefined : (opts.actorType ?? (opts.triggeredBy ? "github" : undefined)),
          startedAt: "",
          updatedAt: "",
        })),
      },
      users: {
        ...((mockDb as unknown as { users: Record<string, unknown> }).users),
        findByLogin,
      },
    } as unknown as StateDb;
  }

  it("returns triggeredByUser: null when the actor has no users row", async () => {
    const db = makeDetailDb({ triggeredBy: "octocat", user: null });
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/r1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { workflowRun: { triggeredBy?: string }; triggeredByUser: unknown };
    expect(body.workflowRun.triggeredBy).toBe("octocat");
    expect(body.triggeredByUser).toBeNull();
  });

  it("returns the matched users identity (login/name/avatarUrl) when findByLogin hits", async () => {
    const db = makeDetailDb({
      triggeredBy: "octocat",
      user: { login: "octocat", name: "The Octocat", avatarUrl: "https://a.png" },
    });
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/r1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      triggeredByUser: { login: string; name: string; avatarUrl: string } | null;
    };
    expect(body.triggeredByUser).toEqual({
      login: "octocat",
      name: "The Octocat",
      avatarUrl: "https://a.png",
    });
  });

  it("resolves a GitHub identity only for a GitHub (or legacy untyped) actor, never a Slack or Jira handle", async () => {
    const user = { login: "octocat", name: "The Octocat", avatarUrl: "https://a.png" };
    for (const [actorType, resolved] of [["slack", false], ["jira", false], ["cron", false], [null, true]] as const) {
      const db = makeDetailDb({ triggeredBy: "octocat", user, actorType });
      const findByLogin = (db as unknown as { users: { findByLogin: ReturnType<typeof vi.fn> } }).users.findByLogin;
      const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
      const body = (await (await request(app, "/workflow-runs/r1")).json()) as { triggeredByUser: unknown };
      expect(body.triggeredByUser, String(actorType)).toEqual(resolved ? user : null);
      expect(findByLogin.mock.calls.length > 0, String(actorType)).toBe(resolved);
    }
  });

  it("skips the users lookup and returns null when the run has no triggeredBy", async () => {
    const db = makeDetailDb({ triggeredBy: undefined });
    const findByLogin = (db as unknown as { users: { findByLogin: ReturnType<typeof vi.fn> } }).users
      .findByLogin;
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/r1");
    const body = (await res.json()) as { triggeredByUser: unknown };
    expect(body.triggeredByUser).toBeNull();
    expect(findByLogin).not.toHaveBeenCalled();
  });
});

describe("POST /workflow-runs/:id/cancel", () => {
  // Helper to make a cancel-test db that returns a single run and
  // records calls to the mutating methods we care about.
  function makeCancelDb(opts: {
    run: {
      id: string;
      status: "running" | "paused" | "succeeded" | "failed" | "cancelled";
      triggerId: string;
      taskId?: string;
    };
    runningExecutions?: Array<{ id: string; workflowRunId?: string; triggerId: string }>;
  }) {
    const finishes: Array<{ id: string; error?: string }> = [];
    const cancels: string[] = [];
    const db = {
      ...((mockDb as unknown) as Record<string, unknown>),
      runs: {
        ...((mockDb as unknown as { runs: Record<string, unknown> }).runs),
        getRun: vi.fn(() => opts.run.status === "cancelled" ? null : {
          id: opts.run.id,
          workflowName: "pr-review",
          triggerId: opts.run.triggerId,
          currentPhase: "review",
          phaseHistory: [],
          status: opts.run.status,
          context: opts.run.taskId ? { taskId: opts.run.taskId } : {},
          startedAt: "",
          updatedAt: "",
        }),
        cancelRun: vi.fn((id: string) => { cancels.push(id); }),
      },
      executions: {
        ...((mockDb as unknown as { executions: Record<string, unknown> }).executions),
        runningExecutions: vi.fn(() => opts.runningExecutions ?? []),
        recordFinish: vi.fn((id: string, res: { error?: string }) => { finishes.push({ id, error: res.error }); }),
      },
    } as unknown as StateDb;
    return { db, finishes, cancels };
  }

  it("returns 404 when run not found", async () => {
    const db = {
      ...((mockDb as unknown) as Record<string, unknown>),
      runs: {
        ...((mockDb as unknown as { runs: Record<string, unknown> }).runs),
        getRun: vi.fn(() => null),
      },
    } as unknown as StateDb;
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/run-abc/cancel", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("returns 400 when run already in a terminal state", async () => {
    const { db } = makeCancelDb({ run: { id: "r1", status: "succeeded", triggerId: "t1" } });
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/r1/cancel", { method: "POST" });
    expect(res.status).toBe(400);
  });

  it("cancels and kills containers matching the run's taskId prefix", async () => {
    const dockerMod = await import("#src/admin/docker.js");
    const listMock = vi.mocked(dockerMod.listRunningContainers);
    const killMock = vi.mocked(dockerMod.killContainer);
    listMock.mockResolvedValueOnce([
      { id: "c1", name: "lastlight-sandbox-task-xyz-aaaaaaaa", taskId: "task-xyz", status: "running", created: "", image: "" },
      { id: "c2", name: "lastlight-sandbox-task-xyz-review-bbbbbbbb", taskId: "task-xyz-review", status: "running", created: "", image: "" },
      { id: "c3", name: "lastlight-sandbox-other-cccccccc", taskId: "other", status: "running", created: "", image: "" },
    ]);

    const { db, finishes, cancels } = makeCancelDb({
      run: { id: "r1", status: "running", triggerId: "t1", taskId: "task-xyz" },
      runningExecutions: [
        { id: "e1", workflowRunId: "r1", triggerId: "t1" },
        { id: "e2", workflowRunId: "r1", triggerId: "t1" },
      ],
    });
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/r1/cancel", { method: "POST" });
    expect(res.status).toBe(200);
    expect(cancels).toEqual(["r1"]);
    expect(killMock).toHaveBeenCalledTimes(2);
    expect(killMock).toHaveBeenCalledWith("lastlight-sandbox-task-xyz-aaaaaaaa");
    expect(killMock).toHaveBeenCalledWith("lastlight-sandbox-task-xyz-review-bbbbbbbb");
    expect(killMock).not.toHaveBeenCalledWith("lastlight-sandbox-other-cccccccc");
    expect(finishes.map((f) => f.id).sort()).toEqual(["e1", "e2"]);
    // Auth disabled in this test → no actor login, so it falls back to `admin`.
    expect(finishes.every((f) => f.error === "cancelled via admin dashboard by admin")).toBe(true);
  });

  it("does NOT mark sibling-run executions as failed when cancelling a run with a shared triggerId", async () => {
    // Regression for the PR #38 review: matching by triggerId clobbered
    // execution rows belonging to a concurrent run on the same trigger.
    // Matching by workflowRunId must only finish rows for THIS run.
    const dockerMod = await import("#src/admin/docker.js");
    vi.mocked(dockerMod.listRunningContainers).mockResolvedValueOnce([]);

    const { db, finishes } = makeCancelDb({
      run: { id: "r1", status: "running", triggerId: "shared-trigger", taskId: "task-r1" },
      runningExecutions: [
        { id: "e1", workflowRunId: "r1", triggerId: "shared-trigger" },
        { id: "e2", workflowRunId: "r2", triggerId: "shared-trigger" },
        { id: "e3", workflowRunId: undefined, triggerId: "shared-trigger" },
      ],
    });
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/r1/cancel", { method: "POST" });
    expect(res.status).toBe(200);
    expect(finishes.map((f) => f.id)).toEqual(["e1"]);
  });

  it("reaps the run's on-disk workspace after cancelling (issue #106)", async () => {
    const dockerMod = await import("#src/admin/docker.js");
    vi.mocked(dockerMod.listRunningContainers).mockResolvedValueOnce([]);
    const { reclaimSandbox } = await import("#src/sandbox/k8s/reclaim.js");
    vi.mocked(reclaimSandbox).mockClear();

    const stateDir = mkdtempSync(join(tmpdir(), "cancel-reap-"));
    const taskId = "acme-7-build";
    mkdirSync(join(stateDir, "sandboxes", taskId), { recursive: true });

    const { db } = makeCancelDb({ run: { id: "r1", status: "running", triggerId: "t1", taskId } });
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "", stateDir }));
    const res = await request(app, "/workflow-runs/r1/cancel", { method: "POST" });
    expect(res.status).toBe(200);
    expect((await res.json()).reapedWorkspace).toBe(true);
    expect(existsSync(join(stateDir, "sandboxes", taskId))).toBe(false);
    // Non-k8s backend (no runtime config set → `sandbox` is undefined): the
    // host reap path runs and the k8s reclaim is never invoked.
    expect(reclaimSandbox).not.toHaveBeenCalled();
    rmSync(stateDir, { recursive: true, force: true });
  });

  describe("kubernetes backend", () => {
    afterEach(() => resetRuntimeConfigForTests());

    it("reclaims the run's pod + PVC via reclaimSandbox with the sanitized run id", async () => {
      setRuntimeConfig({ sandbox: "kubernetes" } as unknown as LastLightConfig);
      const dockerMod = await import("#src/admin/docker.js");
      vi.mocked(dockerMod.listRunningContainers).mockResolvedValueOnce([]);
      const { reclaimSandbox } = await import("#src/sandbox/k8s/reclaim.js");
      vi.mocked(reclaimSandbox).mockClear();
      vi.mocked(reclaimSandbox).mockResolvedValueOnce({ podsDeleted: 1, pvcsDeleted: 1, census: EMPTY_CENSUS });

      const runId = "Run With!Odd.Chars";
      const { db } = makeCancelDb({
        run: { id: runId, status: "running", triggerId: "t1", taskId: "task-xyz" },
      });
      const app = createAdminRoutes(
        db, mockSessions, mockSessions,
        makeConfig({ adminPassword: "" }),
      );
      const res = await request(app, `/workflow-runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
      });

      expect(res.status).toBe(200);
      expect(reclaimSandbox).toHaveBeenCalledTimes(1);
      expect(reclaimSandbox).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        { kind: "run", runId: RunId.from(runId) },
      );
    });

    it("gc's the run's host-side artifacts on cancel (the artifact store is host-local even on k8s)", async () => {
      setRuntimeConfig({ sandbox: "kubernetes" } as unknown as LastLightConfig);
      const dockerMod = await import("#src/admin/docker.js");
      vi.mocked(dockerMod.listRunningContainers).mockResolvedValueOnce([]);
      const { reclaimSandbox } = await import("#src/sandbox/k8s/reclaim.js");
      vi.mocked(reclaimSandbox).mockClear();
      vi.mocked(reclaimSandbox).mockResolvedValueOnce({ podsDeleted: 1, pvcsDeleted: 0, census: EMPTY_CENSUS });

      // reclaimSandbox handles the cluster pod + PVC; the pod's uploaded
      // `.lastlight/` lands host-side under `<sandboxDir>/<taskId>` even on k8s,
      // and nothing else reaps it (the host-dir sweep is disabled on k8s), so
      // cancel must gc it directly — same call the host `else` branch makes.
      const { artifactStore } = await import("#src/sandbox/artifact-store.js");
      const gcSpy = vi.spyOn(artifactStore, "gc").mockResolvedValue();

      const { db } = makeCancelDb({
        run: { id: "r1", status: "running", triggerId: "t1", taskId: "task-xyz" },
      });
      const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
      const res = await request(app, "/workflow-runs/r1/cancel", { method: "POST" });

      expect(res.status).toBe(200);
      expect(gcSpy).toHaveBeenCalledWith("task-xyz");
      gcSpy.mockRestore();
    });

    it("still returns success when artifact gc throws on k8s cancel (best-effort)", async () => {
      setRuntimeConfig({ sandbox: "kubernetes" } as unknown as LastLightConfig);
      const dockerMod = await import("#src/admin/docker.js");
      vi.mocked(dockerMod.listRunningContainers).mockResolvedValueOnce([]);
      const { reclaimSandbox } = await import("#src/sandbox/k8s/reclaim.js");
      vi.mocked(reclaimSandbox).mockClear();
      vi.mocked(reclaimSandbox).mockResolvedValueOnce({ podsDeleted: 0, pvcsDeleted: 0, census: EMPTY_CENSUS });

      const { artifactStore } = await import("#src/sandbox/artifact-store.js");
      const gcSpy = vi.spyOn(artifactStore, "gc").mockRejectedValueOnce(new Error("disk gone"));

      const { db, cancels } = makeCancelDb({
        run: { id: "r1", status: "running", triggerId: "t1", taskId: "task-xyz" },
      });
      const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
      const res = await request(app, "/workflow-runs/r1/cancel", { method: "POST" });

      expect(res.status).toBe(200);
      expect((await res.json()).cancelled).toBe("r1");
      expect(cancels).toEqual(["r1"]);
      gcSpy.mockRestore();
    });

    it("still returns success when the k8s reclaim throws (best-effort)", async () => {
      setRuntimeConfig({ sandbox: "kubernetes" } as unknown as LastLightConfig);
      const dockerMod = await import("#src/admin/docker.js");
      vi.mocked(dockerMod.listRunningContainers).mockResolvedValueOnce([]);
      const { reclaimSandbox } = await import("#src/sandbox/k8s/reclaim.js");
      vi.mocked(reclaimSandbox).mockClear();
      vi.mocked(reclaimSandbox).mockRejectedValueOnce(new Error("ECONNREFUSED"));

      const { db, cancels } = makeCancelDb({
        run: { id: "r1", status: "running", triggerId: "t1", taskId: "task-xyz" },
      });
      const app = createAdminRoutes(
        db, mockSessions, mockSessions,
        makeConfig({ adminPassword: "" }),
      );
      const res = await request(app, "/workflow-runs/r1/cancel", { method: "POST" });

      expect(res.status).toBe(200);
      expect((await res.json()).cancelled).toBe("r1");
      expect(cancels).toEqual(["r1"]);
      expect(reclaimSandbox).toHaveBeenCalledTimes(1);
    });
  });
});

describe("POST /workflow-runs/:id/retry", () => {
  function makeRetryDb(run: { id: string; status: string; engine?: string | null } | null) {
    return {
      ...((mockDb as unknown) as Record<string, unknown>),
      runs: {
        ...((mockDb as unknown as { runs: Record<string, unknown> }).runs),
        getRun: vi.fn(() =>
          run
            ? {
                id: run.id,
                workflowName: "explore",
                triggerId: "slack:t:c:th",
                currentPhase: "read_context",
                phaseHistory: [],
                status: run.status,
                engine: run.engine === undefined ? "durable" : run.engine,
                context: {},
                startedAt: "",
                updatedAt: "",
              }
            : null,
        ),
      },
    } as unknown as StateDb;
  }

  it("returns 404 when the run is not found", async () => {
    const db = makeRetryDb(null);
    const retryWorkflow = vi.fn(async () => {});
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "", retryWorkflow }));
    const res = await request(app, "/workflow-runs/missing/retry", { method: "POST" });
    expect(res.status).toBe(404);
    expect(retryWorkflow).not.toHaveBeenCalled();
  });

  it("returns 400 for a non-failed run and does not dispatch", async () => {
    const db = makeRetryDb({ id: "r1", status: "running" });
    const retryWorkflow = vi.fn(async () => {});
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "", retryWorkflow }));
    const res = await request(app, "/workflow-runs/r1/retry", { method: "POST" });
    expect(res.status).toBe(400);
    expect(retryWorkflow).not.toHaveBeenCalled();
  });

  it("returns 503 when no retry callback is wired", async () => {
    const db = makeRetryDb({ id: "r1", status: "failed" });
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/r1/retry", { method: "POST" });
    expect(res.status).toBe(503);
  });

  it("retries a failed durable run as a new run and names it", async () => {
    const db = makeRetryDb({ id: "r1", status: "failed" });
    const retryWorkflow = vi.fn(async (_run: unknown, _sender: string) => "r2");
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "", retryWorkflow }));
    const res = await request(app, "/workflow-runs/r1/retry", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ retrying: "r1", runId: "r2" });
    expect(retryWorkflow).toHaveBeenCalledTimes(1);
    expect(retryWorkflow.mock.calls[0][1]).toBe("admin");
  });

  it("refuses a row no engine owns (409), without calling the callback", async () => {
    const db = makeRetryDb({ id: "r1", status: "failed", engine: null });
    const retryWorkflow = vi.fn(async () => "r2");
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "", retryWorkflow }));
    const res = await request(app, "/workflow-runs/r1/retry", { method: "POST" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(NO_ENGINE_ERROR);
    expect(retryWorkflow).not.toHaveBeenCalled();
  });

  it("409s while a cancelled run is still stopping, without calling the callback (#490)", async () => {
    const db = makeRetryDb({ id: "r1", status: "cancelled" });
    const retryWorkflow = vi.fn(async () => "r2");
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "", retryWorkflow }));
    const release = markRunLive("r1");
    try {
      const res = await request(app, "/workflow-runs/r1/retry", { method: "POST" });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(/still stopping/);
      expect(retryWorkflow).not.toHaveBeenCalled();
    } finally {
      release();
    }
    // Once it has stopped, the same retry goes through.
    const res = await request(app, "/workflow-runs/r1/retry", { method: "POST" });
    expect(res.status).toBe(200);
  });

  it("409s when the run has no stored input to retry from", async () => {
    const db = makeRetryDb({ id: "r1", status: "failed" });
    const retryWorkflow = vi.fn(async () => undefined);
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "", retryWorkflow }));
    const res = await request(app, "/workflow-runs/r1/retry", { method: "POST" });
    expect(res.status).toBe(409);
  });
});

describe("GET /workflow-runs/:id/approvals", () => {
  function makeApprovalsDb(run: unknown, approvals: unknown[]) {
    const listForWorkflow = vi.fn(() => approvals);
    const db = {
      ...((mockDb as unknown) as Record<string, unknown>),
      runs: {
        ...((mockDb as unknown as { runs: Record<string, unknown> }).runs),
        getRun: vi.fn(() => run),
      },
      approvals: {
        ...((mockDb as unknown as { approvals: Record<string, unknown> }).approvals),
        listForWorkflow,
      },
    } as unknown as StateDb;
    return { db, listForWorkflow };
  }

  it("returns 404 when the run is not found", async () => {
    const { db } = makeApprovalsDb(null, []);
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/missing/approvals");
    expect(res.status).toBe(404);
  });

  it("returns every approval (all statuses) for the run, looked up by run id", async () => {
    const run = { id: "run-1", triggerId: "t1", workflowName: "build" };
    const approvals = [
      { id: "a1", workflowRunId: "run-1", gate: "post_architect", status: "approved", respondedBy: "alice", createdAt: "2026-01-01T00:00:00Z" },
      { id: "a2", workflowRunId: "run-1", gate: "pre_fix", status: "pending", createdAt: "2026-01-01T01:00:00Z" },
    ];
    const { db, listForWorkflow } = makeApprovalsDb(run, approvals);
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs/run-1/approvals");
    expect(res.status).toBe(200);
    const body = await res.json() as { approvals: unknown[] };
    expect(body.approvals).toEqual(approvals);
    expect(listForWorkflow).toHaveBeenCalledWith("run-1");
  });
});

describe("GET /sessions — content filter + liveness", () => {
  const now = Date.now() / 1000;
  const meta = (over: Record<string, unknown>) => ({
    id: "x", source: "agent", sessionType: "agent", model: "m",
    started_at: now, last_message_at: now, message_count: 5,
    tool_call_count: 0, conversation_message_count: 5,
    last_assistant_content: null, agentIds: [], ...over,
  });

  function appWith(metas: Array<Record<string, unknown>>) {
    const sessions = {
      ...mockSessions,
      listSessions: vi.fn(async () => metas),
      getSessionMeta: vi.fn(async (id: string) => metas.find((m) => m.id === id) ?? null),
    } as unknown as SessionReader;
    return createAdminRoutes(mockDb, sessions, mockSessions, makeConfig({ adminPassword: "" }));
  }

  it("omits zero-message sessions (empty/aborted runs left behind)", async () => {
    const dockerMod = await import("#src/admin/docker.js");
    vi.mocked(dockerMod.listRunningContainers).mockResolvedValueOnce([]);
    const app = appWith([
      meta({ id: "real", message_count: 3 }),
      meta({ id: "exec-drizzle-553-pr-review-e34282db", message_count: 0 }),
    ]);
    const res = await request(app, "/sessions");
    const body = await res.json() as { sessions: Array<{ id: string }> };
    expect(body.sessions.map((s) => s.id)).toEqual(["real"]);
  });

  it("keeps a running ledger session live past five minutes — a long phase is still live", async () => {
    const dockerMod = await import("#src/admin/docker.js");
    vi.mocked(dockerMod.listRunningContainers).mockResolvedValueOnce([
      { id: "c1", name: "lastlight-sandbox-task-xyz-aaaaaaaa", taskId: "task-xyz", status: "running", created: "", image: "" },
    ]);
    const anHourAgo = now - 3600;
    const app = appWith([
      meta({ id: "long", started_at: anHourAgo, last_message_at: null, running: true }),
      meta({ id: "done", started_at: anHourAgo, last_message_at: anHourAgo, running: false }),
    ]);
    const res = await request(app, "/sessions");
    const body = await res.json() as { sessions: Array<{ id: string; live: boolean }> };
    const byId = Object.fromEntries(body.sessions.map((s) => [s.id, s.live]));
    expect(byId).toEqual({ long: true, done: false });
  });

  it("marks an exec-<taskId> session live only when its container is running", async () => {
    const dockerMod = await import("#src/admin/docker.js");
    vi.mocked(dockerMod.listRunningContainers).mockResolvedValueOnce([
      { id: "c1", name: "lastlight-sandbox-task-xyz-aaaaaaaa", taskId: "task-xyz", status: "running", created: "", image: "" },
    ]);
    const app = appWith([
      meta({ id: "exec-task-xyz", message_count: 2 }),       // matches running container
      meta({ id: "exec-task-other", message_count: 2 }),     // no matching container
    ]);
    const res = await request(app, "/sessions");
    const body = await res.json() as { sessions: Array<{ id: string; live: boolean }> };
    const byId = Object.fromEntries(body.sessions.map((s) => [s.id, s.live]));
    expect(byId["exec-task-xyz"]).toBe(true);
    expect(byId["exec-task-other"]).toBe(false);
  });
});

describe("POST /approvals/:id/respond", () => {
  // Build a db whose approval/run sub-stores record the lifecycle mutations
  // the approval route can issue, so a test can assert which ones fired.
  function makeApprovalDb(over: { approval?: any; run?: any; respondChanges?: number } = {}) {
    const calls = {
      respond: [] as any[],
      resolveGateAndFail: [] as any[],
    };
    const approval = "approval" in over ? over.approval : { id: "appr-1", status: "pending", workflowRunId: "run-1" };
    const run = "run" in over ? over.run : { id: "run-1", workflowName: "build", triggerId: "o/r#3", issueNumber: 3, engine: "durable" };
    // respond() returns the compare-and-set row count; default 1 (won the CAS).
    const respondChanges = over.respondChanges ?? 1;
    const db = {
      ...((mockDb as unknown) as Record<string, unknown>),
      approvals: {
        ...((mockDb as unknown as { approvals: Record<string, unknown> }).approvals),
        getById: vi.fn(() => approval),
        respond: vi.fn((...args: any[]) => { calls.respond.push(args); return respondChanges; }),
      },
      runs: {
        ...((mockDb as unknown as { runs: Record<string, unknown> }).runs),
        getRun: vi.fn(() => run),
        resolveGateAndFail: vi.fn((...args: any[]) => { calls.resolveGateAndFail.push(args); return run; }),
      },
    } as unknown as StateDb;
    return { db, calls };
  }

  async function respond(db: StateDb, id: string, payload: object, cfg: Partial<AdminConfig> = {}) {
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "", ...cfg }));
    return request(app, `/approvals/${id}/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  it("404s when the approval is missing", async () => {
    const { db } = makeApprovalDb({ approval: null });
    const res = await respond(db, "nope", { decision: "approved" });
    expect(res.status).toBe(404);
  });

  it("400s when the approval is already resolved", async () => {
    const { db } = makeApprovalDb({ approval: { id: "appr-1", status: "approved", workflowRunId: "run-1" } });
    const res = await respond(db, "appr-1", { decision: "approved" });
    expect(res.status).toBe(400);
  });

  it("a gate on a row no engine owns takes the no-runtime branch: approve records, reject fails", async () => {
    const engineLess = { id: "run-1", workflowName: "build", triggerId: "o/r#3", issueNumber: 3 };
    const approve = makeApprovalDb({ run: engineLess });
    expect((await respond(approve.db, "appr-1", { decision: "approved" })).status).toBe(200);
    expect(approve.calls.respond).toEqual([["appr-1", "approved", "admin", undefined]]);
    const reject = makeApprovalDb({ run: engineLess });
    expect((await respond(reject.db, "appr-1", { decision: "rejected" })).status).toBe(200);
    expect(reject.calls.resolveGateAndFail).toEqual([["appr-1", "admin", undefined]]);
  });

  it("a durable run's decision goes to its engine; the outcome reflects where the run is (#555 review)", async () => {
    registerRunEngine("durable");
    try {
      const cases = [
        // Parked: re-queued, and admitted at once or left waiting for a slot.
        { status: "paused", requeued: true, resumed: true, resume: "resumed" },
        { status: "paused", requeued: true, resumed: false, resume: "queued" },
        // Not parked yet: the run reads the decision before it parks, so it continues.
        { status: "running", requeued: false, resume: "resumed" },
        { status: "failed", requeued: false, resume: "inactive" },
      ] as const;
      const announce = vi.fn(async () => {});
      for (const c of cases) {
        const { db } = makeApprovalDb({ run: { id: "run-1", workflowName: "gated", triggerId: "o/r#3", issueNumber: 3, engine: "durable", status: c.status } });
        const decide = vi.fn(async () => ({ requeued: c.requeued, ...("resumed" in c ? { resumed: c.resumed } : {}) }));
        const res = await respond(db, "appr-1", { decision: "approved" }, { durable: { engine: "durable", decide, reply: vi.fn(), announce } });
        expect(res.status).toBe(200);
        expect(await res.json(), c.status).toEqual({ status: "approved", resume: c.resume });
        expect(decide).toHaveBeenCalledWith("appr-1", true, "admin", undefined);
      }
      // An approval needs no note: the run's checklist moves on.
      expect(announce).not.toHaveBeenCalled();
    } finally {
      resetRunEnginesForTest();
    }
  });

  it("says a durable rejection where the run posts, since the dashboard has no thread to answer in", async () => {
    registerRunEngine("durable");
    try {
      const { db } = makeApprovalDb({ run: { id: "run-1", workflowName: "build", triggerId: "o/r#3", issueNumber: 3, engine: "durable", status: "paused" } });
      const decide = vi.fn(async () => ({ requeued: true, resumed: true }));
      const announce = vi.fn(async () => {});
      const res = await respond(db, "appr-1", { decision: "rejected", reason: "too broad" }, { durable: { engine: "durable", decide, reply: vi.fn(), announce } });
      expect(res.status).toBe(200);
      expect(decide).toHaveBeenCalledWith("appr-1", false, "admin", "too broad");
      expect(announce).toHaveBeenCalledWith("run-1", "Rejected by admin. `build` stopped. Reason: too broad");
    } finally {
      resetRunEnginesForTest();
    }
  });

  it("records the approval WITHOUT flipping the run to running when no resume can be dispatched", async () => {
    // Regression (PR #105 review): the atomic approve+resume flipped the run to
    // `running` even when no worker would be dispatched, orphaning the row.
    // With no durable runtime wired the approval is recorded, but the run must
    // NOT become `running`.
    const { db, calls } = makeApprovalDb();
    const res = await respond(db, "appr-1", { decision: "approved" }); // no durable runtime
    expect(res.status).toBe(200);
    expect(calls.respond).toEqual([["appr-1", "approved", "admin", undefined]]);
  });

  it("409s and does NOT resume when the approval CAS loses a race", async () => {
    // The status check above is a TOCTOU read; if a concurrent responder wins,
    // respond() changes 0 rows. The loser must 409 and never resume the run.
    const { db, calls } = makeApprovalDb({ respondChanges: 0 });
    const res = await respond(db, "appr-1", { decision: "approved" });
    expect(res.status).toBe(409);
  });

  it("rejects by failing the run atomically", async () => {
    const { db, calls } = makeApprovalDb();
    const res = await respond(db, "appr-1", { decision: "rejected", reason: "too risky" });
    expect(res.status).toBe(200);
    expect(calls.resolveGateAndFail).toEqual([["appr-1", "admin", "too risky"]]);
    expect(calls.respond).toEqual([]);
  });
});

describe("GET /approvals/:id (focused approval enrichment)", () => {
  function makeDb(approval: any, run: any) {
    return {
      ...((mockDb as unknown) as Record<string, unknown>),
      approvals: {
        ...((mockDb as unknown as { approvals: Record<string, unknown> }).approvals),
        getById: vi.fn(() => approval),
      },
      runs: {
        ...((mockDb as unknown as { runs: Record<string, unknown> }).runs),
        getRun: vi.fn(() => run),
      },
    } as unknown as StateDb;
  }

  async function getApproval(db: StateDb, id: string, cfg: Partial<AdminConfig> = {}) {
    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "", ...cfg }));
    return request(app, `/approvals/${id}`);
  }

  // Production shape: workflow_runs.repo is the BARE name; owner lives in
  // context (matching src/workflows/simple.ts). The Slack-invoked build flow
  // uses the same createRun path, so this also covers it.
  const run = {
    id: "run-1",
    workflowName: "build",
    triggerId: "acme/widget#3",
    repo: "widget",
    issueNumber: 3,
    context: { owner: "acme", branch: "lastlight/issue-3", issueDir: ".lastlight/issue-3" },
  };

  it("404s when the approval is missing", async () => {
    const res = await getApproval(makeDb(null, run), "nope");
    expect(res.status).toBe(404);
  });

  it("returns a server-mode artifactRef (editable store doc)", async () => {
    const approval = { id: "a1", status: "pending", workflowRunId: "run-1", artifact: "architect-plan.md" };
    const res = await getApproval(makeDb(approval, run), "a1", { buildAssets: "server" });
    const body = await res.json() as { artifactRef: any };
    expect(res.status).toBe(200);
    expect(body.artifactRef).toMatchObject({
      mode: "server",
      owner: "acme",
      repo: "widget",
      issueKey: "issue-3",
      doc: "architect-plan.md",
    });
    expect(body.artifactRef.githubUrl).toBeUndefined();
  });

  it("finds a Jira ticket's run's docs under the ticket's key, as dispatch stored them (#501)", async () => {
    const jiraRun = {
      id: "run-2",
      workflowName: "build",
      triggerId: "jira:acme.atlassian.net:KAN-7",
      repo: "widget",
      // A row with no issue reads back with no `issueNumber` (undefined, not null).
      context: { owner: "acme", branch: "lastlight/jira-kan-7", issueDir: ".lastlight/jira-kan-7" },
    };
    const approval = { id: "a2", status: "pending", workflowRunId: "run-2", artifact: "architect-plan.md" };
    const res = await getApproval(makeDb(approval, jiraRun), "a2", { buildAssets: "server" });
    const body = await res.json() as { artifactRef: any };
    expect(res.status).toBe(200);
    expect(body.artifactRef).toMatchObject({ mode: "server", owner: "acme", repo: "widget", issueKey: "jira-kan-7" });
  });

  it("returns a repo-mode artifactRef with a GitHub blob URL", async () => {
    const approval = { id: "a1", status: "pending", workflowRunId: "run-1", artifact: "architect-plan.md" };
    const res = await getApproval(makeDb(approval, run), "a1", { buildAssets: "repo" });
    const body = await res.json() as { artifactRef: any };
    expect(res.status).toBe(200);
    expect(body.artifactRef.mode).toBe("repo");
    expect(body.artifactRef.githubUrl).toBe(
      "https://github.com/acme/widget/blob/lastlight%2Fissue-3/.lastlight/issue-3/architect-plan.md",
    );
  });

  it("returns artifactRef: null when the gate carries no artifact", async () => {
    const approval = { id: "a1", status: "pending", workflowRunId: "run-1" };
    const res = await getApproval(makeDb(approval, run), "a1", { buildAssets: "server" });
    const body = await res.json() as { artifactRef: any };
    expect(res.status).toBe(200);
    expect(body.artifactRef).toBeNull();
  });
});

describe("artifacts endpoints (server-mode build assets)", () => {
  let dir: string;

  type ApprovalRow = {
    id: string;
    workflowRunId: string;
    gate?: string;
    summary?: string;
    status: "pending" | "approved" | "rejected";
    artifact?: string;
    createdAt: string;
    respondedBy?: string;
    respondedAt?: string;
  };

  const baseRun = {
    id: "run-1",
    workflowName: "build",
    triggerId: "acme/widget#149",
    repo: "widget",
    issueNumber: 149,
    context: { owner: "acme", issueDir: ".lastlight/issue-149" },
  };

  function appWithArtifacts(opts: {
    approvalsByArtifact?: Record<string, ApprovalRow[]>;
    runs?: Record<string, unknown>;
    config?: Partial<AdminConfig>;
  } = {}) {
    const approvalsByArtifact = opts.approvalsByArtifact ?? {};
    const runsById = opts.runs ?? { [baseRun.id]: baseRun };
    const db = {
      ...((mockDb as unknown) as Record<string, unknown>),
      approvals: {
        ...((mockDb as unknown as { approvals: Record<string, unknown> }).approvals),
        listPending: vi.fn(() =>
          Object.values(approvalsByArtifact).flat().filter((row) => row.status === "pending"),
        ),
        listByArtifact: vi.fn((artifact: string) => approvalsByArtifact[artifact] ?? []),
      },
      runs: {
        ...((mockDb as unknown as { runs: Record<string, unknown> }).runs),
        getRun: vi.fn((id: string) => runsById[id] ?? null),
      },
    } as unknown as StateDb;

    const app = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({
      adminPassword: "",
      buildAssetsDir: dir,
      ...opts.config,
    }));

    return { app, db };
  }

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ll-routes-assets-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("allows editing artifacts with no approvals", async () => {
    const { app } = appWithArtifacts();

    const meta = await request(app, "/artifacts/acme/widget/issue-149/status.md/metadata");
    expect(meta.status).toBe(200);
    expect(await meta.json()).toEqual({ editable: true, lock: null });

    const put = await request(app, "/artifacts/acme/widget/issue-149/status.md", {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: "# Status\n",
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ ok: true });

    const doc = await request(app, "/artifacts/acme/widget/issue-149/status.md");
    expect(doc.status).toBe(200);
    expect(await doc.text()).toBe("# Status\n");
  });

  it("PUT succeeds when a matching pending approval exists", async () => {
    const approvals: ApprovalRow[] = [
      {
        id: "a-pending",
        workflowRunId: baseRun.id,
        status: "pending",
        artifact: "architect-plan.md",
        createdAt: "2026-01-01T01:00:00Z",
        gate: "post_architect",
        summary: "Review the architect plan",
      },
      {
        id: "a-old",
        workflowRunId: baseRun.id,
        status: "approved",
        artifact: "architect-plan.md",
        createdAt: "2026-01-01T00:00:00Z",
        respondedBy: "alice",
        respondedAt: "2026-01-01T00:30:00Z",
      },
    ];
    const { app } = appWithArtifacts({ approvalsByArtifact: { "architect-plan.md": approvals } });

    const put = await request(app, "/artifacts/acme/widget/issue-149/architect-plan.md", {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: "# Plan\n",
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ ok: true });

    const doc = await request(app, "/artifacts/acme/widget/issue-149/architect-plan.md");
    expect(doc.status).toBe(200);
    expect(await doc.text()).toBe("# Plan\n");
  });

  it("403s on PUT when no pending approval matches the artifact", async () => {
    const approvals: ApprovalRow[] = [
      {
        id: "a-approved",
        workflowRunId: baseRun.id,
        status: "approved",
        artifact: "architect-plan.md",
        createdAt: "2026-01-02T00:00:00Z",
        respondedBy: "reviewer",
        respondedAt: "2026-01-02T00:10:00Z",
      },
    ];
    const { app } = appWithArtifacts({ approvalsByArtifact: { "architect-plan.md": approvals } });

    const put = await request(app, "/artifacts/acme/widget/issue-149/architect-plan.md", {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: "# New Plan\n",
    });
    expect(put.status).toBe(403);
    const body = await put.json() as { error: string; lock: { reason: string; approval: { id: string; status: string } } };
    expect(body.error).toBe("artifact_locked");
    expect(body.lock.approval.id).toBe("a-approved");
    expect(body.lock.approval.status).toBe("approved");
  });

  it("metadata reports editable:true when a pending approval matches", async () => {
    const approvals: ApprovalRow[] = [
      {
        id: "a-pending",
        workflowRunId: baseRun.id,
        status: "pending",
        artifact: "architect-plan.md",
        createdAt: "2026-01-03T00:00:00Z",
        gate: "post_architect",
        summary: "Review the architect plan",
      },
    ];
    const { app } = appWithArtifacts({ approvalsByArtifact: { "architect-plan.md": approvals } });

    const res = await request(app, "/artifacts/acme/widget/issue-149/architect-plan.md/metadata");
    expect(res.status).toBe(200);
    const body = await res.json() as { editable: boolean; lock: unknown };
    expect(body).toEqual({ editable: true, lock: null });
  });

  it("metadata reports editable:false with lock details when the latest approval is resolved", async () => {
    const approvals: ApprovalRow[] = [
      {
        id: "a-approved",
        workflowRunId: baseRun.id,
        status: "approved",
        artifact: "architect-plan.md",
        createdAt: "2026-01-04T00:00:00Z",
        respondedBy: "alice",
        respondedAt: "2026-01-04T00:05:00Z",
        gate: "post_architect",
        summary: "Review the architect plan",
      },
      {
        id: "a-old",
        workflowRunId: baseRun.id,
        status: "pending",
        artifact: "architect-plan.md",
        createdAt: "2026-01-03T00:00:00Z",
      },
    ];
    const { app } = appWithArtifacts({ approvalsByArtifact: { "architect-plan.md": approvals } });

    const res = await request(app, "/artifacts/acme/widget/issue-149/architect-plan.md/metadata");
    expect(res.status).toBe(200);
    const body = await res.json() as {
      editable: boolean;
      lock: { reason: string; approval: { id: string; status: string; respondedBy?: string; respondedAt?: string } } | null;
    };
    expect(body.editable).toBe(false);
    expect(body.lock?.reason).toBe("approval_resolved");
    expect(body.lock?.approval.id).toBe("a-approved");
    expect(body.lock?.approval.respondedBy).toBe("alice");
  });

  it("400s on a traversal attempt in the doc name", async () => {
    const { app } = appWithArtifacts();
    const res = await request(app, "/artifacts/acme/widget/issue-149/..%2f..%2fsecret", {
      method: "PUT",
      body: "x",
    });
    expect(res.status).toBe(400);
  });

  it("404 on an unknown doc; empty lists for an unknown repo", async () => {
    const { app } = appWithArtifacts();
    const missing = await request(app, "/artifacts/acme/widget/issue-1/nope.md");
    expect(missing.status).toBe(404);
    const keys = await request(app, "/artifacts?repo=nobody/nothing");
    expect(await keys.json()).toEqual({ keys: [], total: 0 });
  });

  it("reports empty when no store dir is configured", async () => {
    const approvals: ApprovalRow[] = [
      {
        id: "a-pending",
        workflowRunId: baseRun.id,
        status: "pending",
        artifact: "architect-plan.md",
        createdAt: "2026-01-03T00:00:00Z",
      },
    ];
    const db = {
      ...((mockDb as unknown) as Record<string, unknown>),
      approvals: {
        ...((mockDb as unknown as { approvals: Record<string, unknown> }).approvals),
        listPending: vi.fn(() => approvals.filter((row) => row.status === "pending")),
        listByArtifact: vi.fn(() => approvals),
      },
      runs: {
        ...((mockDb as unknown as { runs: Record<string, unknown> }).runs),
        getRun: vi.fn(() => baseRun),
      },
    } as unknown as StateDb;
    const a = createAdminRoutes(db, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const keys = await request(a, "/artifacts?repo=acme/widget");
    expect(await keys.json()).toEqual({ keys: [], total: 0 });
  });
});

describe("unauthenticated routes are exactly the ones meant to be (auth enabled)", () => {
  const app = () => {
    const a = new Hono();
    mountAdmin(a, mockDb, makeConfig({ adminPassword: "secret", jiraHealth: new JiraHealth() }));
    return a;
  };
  const get = (a: Hono, path: string, token?: string) =>
    a.fetch(new Request(`http://localhost${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {}));

  it("the liveness check needs no token", async () => {
    expect((await get(app(), "/admin/api/health")).status).toBe(200);
  });

  it("another route ending in /health still needs one", async () => {
    // Regression: a suffix match let /admin/api/jira/health through unauthenticated.
    const a = app();
    expect((await get(a, "/admin/api/jira/health")).status).toBe(401);
    expect((await get(a, "/admin/api/jira/health", testToken("test-secret", "password", undefined, { adminPassword: "secret" }))).status).toBe(200);
  });
});

describe("public artifact image route (mountAdmin carve-out)", () => {
  let dir: string;
  // Auth ENABLED — the public image route must still be reachable without a
  // token (it's registered on the parent app, before the auth-guarded
  // /admin/api sub-app), while the auth-gated route is not.
  const mount = (buildAssetsDir?: string) => {
    const app = new Hono();
    mountAdmin(app, mockDb, makeConfig({ adminPassword: "secret", buildAssetsDir }));
    return app;
  };
  const get = (app: Hono, path: string) => app.fetch(new Request(`http://localhost${path}`));
  // A URL as the harness posts it: signed over the decoded path segments.
  const signed = (doc: string, key = "issue-1") =>
    `/admin/api/public/artifacts/acme/widget/${key}/${doc}?sig=${artifactSig(artifactUrlKey("test-secret"), {
      owner: "acme",
      repo: "widget",
      key,
      doc: decodeURIComponent(doc),
    })}`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ll-public-assets-"));
    new BuildAssetStore(dir).write({ owner: "acme", repo: "widget", issueKey: "issue-1" }, "home.png", "PNG-BYTES");
    new BuildAssetStore(dir).write({ owner: "acme", repo: "widget", issueKey: "issue-1" }, "plan.md", "# secret plan\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("404s an unsigned, mis-signed or other-file-signed URL, the same as a missing file", async () => {
    const app = mount(dir);
    const base = "/admin/api/public/artifacts/acme/widget/issue-1/home.png";
    const otherFileSig = signed("demo.png").split("?sig=")[1];
    for (const path of [base, `${base}?sig=`, `${base}?sig=AAAA`, `${base}?sig=${otherFileSig}`]) {
      const res = await get(app, path);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("PNG-BYTES");
    }
    // Signed with a different ADMIN_SECRET: rotating the secret revokes every URL.
    const foreign = artifactSig(artifactUrlKey("another-secret"), { owner: "acme", repo: "widget", key: "issue-1", doc: "home.png" });
    expect((await get(app, `${base}?sig=${foreign}`)).status).toBe(404);
  });

  it("serves a PNG as image/png with NO auth token", async () => {
    const res = await get(mount(dir), signed("home.png"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(await res.text()).toBe("PNG-BYTES");
  });

  it("serves an mp4 as video/mp4 with Range support and NO auth token", async () => {
    new BuildAssetStore(dir).write(
      { owner: "acme", repo: "widget", issueKey: "issue-1" },
      "demo.mp4",
      "MP4-BYTES-0123456789", // 20 bytes
    );
    const app = mount(dir);
    const full = await get(app, signed("demo.mp4"));
    expect(full.status).toBe(200);
    expect(full.headers.get("Content-Type")).toBe("video/mp4");
    expect(full.headers.get("Accept-Ranges")).toBe("bytes");

    // A Range request (what a <video> element / GitHub player sends) must
    // return 206 Partial Content with a Content-Range so seeking works.
    const ranged = await app.fetch(
      new Request(`http://localhost${signed("demo.mp4")}`, {
        headers: { Range: "bytes=0-3" },
      }),
    );
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("Content-Range")).toBe("bytes 0-3/20");
    expect(await ranged.text()).toBe("MP4-");
  });

  it("404s on a non-media doc (media-only gate keeps text docs private)", async () => {
    const res = await get(mount(dir), signed("plan.md"));
    expect(res.status).toBe(404);
  });

  it("404s for a missing image", async () => {
    const res = await get(mount(dir), signed("nope.png"));
    expect(res.status).toBe(404);
  });

  it("404s when the build-assets store is not configured", async () => {
    const res = await get(mount(undefined), signed("home.png"));
    expect(res.status).toBe(404);
  });

  it("the auth-gated artifacts route still requires a token (contrast)", async () => {
    const res = await get(mount(dir), "/admin/api/artifacts/acme/widget/issue-1/plan.md");
    expect(res.status).toBe(401);
  });

  it("refuses a URL-encoded traversal in the doc name (`..%2f`)", async () => {
    // A media file one level ABOVE the run dir: a decoded `../shot.png` would reach it.
    const store = new BuildAssetStore(dir);
    const above = join(store.dirFor({ owner: "acme", repo: "widget", issueKey: "issue-1" }), "..", "shot.png");
    writeFileSync(above, "OUTSIDE-RUN");
    for (const doc of ["..%2fshot.png", "..%2F..%2Fwidget%2Fshot.png", "%2e%2e%2fshot.png"]) {
      const res = await get(mount(dir), signed(doc));
      expect(res.status).not.toBe(200);
      expect(await res.text()).not.toContain("OUTSIDE-RUN");
    }
  });

  it("404s a media name that is a symlink in the store (never followed)", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ll-public-outside-"));
    try {
      writeFileSync(join(outside, "secret"), "HOST-SECRET");
      const store = new BuildAssetStore(dir);
      symlinkSync(join(outside, "secret"), join(store.dirFor({ owner: "acme", repo: "widget", issueKey: "issue-1" }), "leak.png"));
      const res = await get(mount(dir), signed("leak.png"));
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("HOST-SECRET");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("404s an .svg (not on the media list)", async () => {
    new BuildAssetStore(dir).write({ owner: "acme", repo: "widget", issueKey: "issue-1" }, "logo.svg", "<svg/>");
    const res = await get(mount(dir), signed("logo.svg"));
    expect(res.status).toBe(404);
  });

  it("streams media from the file rather than reading it whole, and 404s one over the public size cap", async () => {
    const ref = { owner: "acme", repo: "widget", issueKey: "issue-1" };
    const store = new BuildAssetStore(dir);
    store.write(ref, "demo.mp4", "MP4-BYTES-0123456789");
    const wholeRead = vi.spyOn(BuildAssetStore.prototype, "readBuffer");
    try {
      const app = mount(dir);
      expect(await (await get(app, signed("demo.mp4"))).text()).toBe("MP4-BYTES-0123456789");
      const ranged = await app.fetch(new Request(`http://localhost${signed("demo.mp4")}`, { headers: { Range: "bytes=4-8" } }));
      expect([ranged.status, ranged.headers.get("Content-Length"), await ranged.text()]).toEqual([206, "5", "BYTES"]);
      // A sparse file one byte over the cap: refused from its size, never read.
      const big = join(store.dirFor(ref), "big.mp4");
      writeFileSync(big, "");
      truncateSync(big, PUBLIC_ARTIFACT_MAX_BYTES + 1);
      expect((await get(app, signed("big.mp4"))).status).toBe(404);
      expect(wholeRead).not.toHaveBeenCalled();
    } finally {
      wholeRead.mockRestore();
    }
  });

  it("answers 503 past the concurrent-read limit, and serves again once a response has been read", async () => {
    const app = new Hono();
    mountAdmin(app, mockDb, makeConfig({ adminPassword: "secret", buildAssetsDir: dir, publicArtifactMaxConcurrent: 2 }));
    const open = [await get(app, signed("home.png")), await get(app, signed("home.png"))];
    expect(open.map((r) => r.status)).toEqual([200, 200]);
    const refused = await get(app, signed("home.png"));
    expect(refused.status).toBe(503);
    expect(await open[0]!.text()).toBe("PNG-BYTES");
    const again = await get(app, signed("home.png"));
    expect(again.status).toBe(200);
    expect(await again.text()).toBe("PNG-BYTES");
    await open[1]!.text();
    // A HEAD request's body is never read: it holds no slot and no file.
    for (let i = 0; i < 3; i++) {
      const head = await app.fetch(new Request(`http://localhost${signed("home.png")}`, { method: "HEAD" }));
      expect([head.status, head.headers.get("Content-Length")]).toEqual([200, "9"]);
    }
    const last = await get(app, signed("home.png"));
    expect(last.status).toBe(200);
    await last.text();
  });

  it("keeps serving while dozens of readers hold their responses open (the slot limit only guards file handles)", async () => {
    const app = mount(dir);
    const held = await Promise.all(Array.from({ length: 64 }, () => get(app, signed("home.png"))));
    expect(held.every((r) => r.status === 200)).toBe(true);
    const next = await get(app, signed("home.png"));
    expect([next.status, await next.text()]).toEqual([200, "PNG-BYTES"]);
    await Promise.all(held.map((r) => r.text()));
  });

  it("destroys a public stream nobody reads after a minute, freeing its slot", async () => {
    // A file far larger than any stream buffer, so it cannot finish unread.
    const ref = { owner: "acme", repo: "widget", issueKey: "issue-1" };
    new BuildAssetStore(dir).write(ref, "long.mp4", "x".repeat(8 * 1024 * 1024));
    const app = new Hono();
    mountAdmin(app, mockDb, makeConfig({ adminPassword: "secret", buildAssetsDir: dir, publicArtifactMaxConcurrent: 1 }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stalled = await get(app, signed("long.mp4"));
      expect(stalled.status).toBe(200);
      vi.advanceTimersByTime(PUBLIC_ARTIFACT_STREAM_DEADLINE_MS - 1);
      expect((await get(app, signed("home.png"))).status).toBe(503);
      vi.advanceTimersByTime(1);
      // The destroyed stream ends (or errors) once what it buffered is drained.
      const reader = stalled.body!.getReader();
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
        }
      } catch {
        // destroyed mid-stream
      }
      expect(bytes).toBeLessThan(8 * 1024 * 1024);
      const next = await get(app, signed("home.png"));
      expect([next.status, await next.text()]).toEqual([200, "PNG-BYTES"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries the artifact security headers on 200, 206 and 416", async () => {
    new BuildAssetStore(dir).write(
      { owner: "acme", repo: "widget", issueKey: "issue-1" },
      "demo.mp4",
      "MP4-BYTES-0123456789",
    );
    const app = mount(dir);
    const url = `http://localhost${signed("demo.mp4")}`;
    const full = await app.fetch(new Request(url));
    const partial = await app.fetch(new Request(url, { headers: { Range: "bytes=0-3" } }));
    const unsatisfiable = await app.fetch(new Request(url, { headers: { Range: "bytes=50-60" } }));
    expect([full.status, partial.status, unsatisfiable.status]).toEqual([200, 206, 416]);
    for (const res of [full, partial, unsatisfiable]) {
      expectArtifactHeaders(res, "demo.mp4");
    }
  });
});

describe("public artifact route: unsigned URLs on public repos", () => {
  let dir: string;
  const base = "/admin/api/public/artifacts/acme/widget/issue-1/home.png";
  const goodSig = () =>
    artifactSig(artifactUrlKey("test-secret"), { owner: "acme", repo: "widget", key: "issue-1", doc: "home.png" });
  // A GitHub client whose only used method is the visibility read, counted.
  const fakeGithub = (answer: () => Promise<"public" | "private" | "internal">, id = 42) => {
    const getRepoVisibility = vi.fn(async (_owner: string, _repo: string) => ({ visibility: await answer(), id }));
    return { client: { getRepoIdentity: getRepoVisibility } as unknown as GitHubClient, getRepoVisibility };
  };
  const mount = (github: GitHubClient) => {
    const app = new Hono();
    mountAdmin(app, mockDb, makeConfig({ adminPassword: "secret", buildAssetsDir: dir, github }));
    return app;
  };
  const get = (app: Hono, path: string) => app.fetch(new Request(`http://localhost${path}`));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ll-public-unsigned-"));
    new BuildAssetStore(dir).write({ owner: "acme", repo: "widget", issueKey: "issue-1" }, "home.png", "PNG-BYTES");
    new BuildAssetStore(dir).write({ owner: "other", repo: "thing", issueKey: "issue-1" }, "home.png", "PNG-BYTES");
    new BuildAssetStore(dir).recordRepoId("acme", "widget", 42);
    setStoredRepoApproval({ requireApproval: false, approved: ["acme/widget"] });
  });
  afterEach(() => {
    setStoredRepoApproval(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves a valid signature without asking GitHub", async () => {
    const gh = fakeGithub(async () => "private");
    const res = await get(mount(gh.client), `${base}?sig=${goodSig()}`);
    expect(res.status).toBe(200);
    expect(gh.getRepoVisibility).not.toHaveBeenCalled();
  });

  it("serves an unsigned URL on a public managed repo, and caches the answer", async () => {
    const gh = fakeGithub(async () => "public");
    const app = mount(gh.client);
    for (let i = 0; i < 3; i++) {
      const res = await get(app, base);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("PNG-BYTES");
    }
    expect(gh.getRepoVisibility).toHaveBeenCalledTimes(1);
  });

  it("404s an unsigned URL on a private or internal repo", async () => {
    for (const answer of ["private", "internal"] as const) {
      const res = await get(mount(fakeGithub(async () => answer).client), base);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("PNG-BYTES");
    }
  });

  it("404s an unsigned URL when the visibility lookup fails", async () => {
    const res = await get(mount(fakeGithub(async () => Promise.reject(new Error("boom"))).client), base);
    expect(res.status).toBe(404);
  });

  it("404s an unsigned URL on an unmanaged repo without asking GitHub", async () => {
    const gh = fakeGithub(async () => "public");
    const res = await get(mount(gh.client), "/admin/api/public/artifacts/other/thing/issue-1/home.png");
    expect(res.status).toBe(404);
    expect(gh.getRepoVisibility).not.toHaveBeenCalled();
  });

  it("404s an unsigned URL when the public repo under the name is not the one the artifacts were recorded for", async () => {
    const res = await get(mount(fakeGithub(async () => "public", 4242).client), base);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("PNG-BYTES");
  });

  it("404s an unsigned URL when no repository id was recorded with the artifacts", async () => {
    setStoredRepoApproval({ requireApproval: false, approved: ["acme/widget", "other/thing"] });
    const res = await get(mount(fakeGithub(async () => "public").client), "/admin/api/public/artifacts/other/thing/issue-1/home.png");
    expect(res.status).toBe(404);
  });

  it("404s an unsigned URL for a key that is not a GitHub issue or PR (a Jira ticket, a run-scoped key)", async () => {
    const store = new BuildAssetStore(dir);
    for (const key of ["jira-kan-7", "explore-abc123"]) {
      store.write({ owner: "acme", repo: "widget", issueKey: key }, "home.png", "PNG-BYTES");
      const app = mount(fakeGithub(async () => "public").client);
      const unsigned = await get(app, `/admin/api/public/artifacts/acme/widget/${key}/home.png`);
      expect(unsigned.status).toBe(404);
      const sig = artifactSig(artifactUrlKey("test-secret"), { owner: "acme", repo: "widget", key, doc: "home.png" });
      const signed = await get(app, `/admin/api/public/artifacts/acme/widget/${key}/home.png?sig=${sig}`);
      expect(signed.status).toBe(200);
    }
  });

  it("404s a wrong signature even on a public repo", async () => {
    const app = mount(fakeGithub(async () => "public").client);
    for (const path of [`${base}?sig=AAAA`, `${base}?sig=`]) {
      expect((await get(app, path)).status).toBe(404);
    }
  });
});

function expectArtifactHeaders(res: Response, filename: string): void {
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
  expect(res.headers.get("Content-Disposition")).toBe(`inline; filename="${filename}"`);
}

describe("authenticated artifact route headers", () => {
  let dir: string;
  const scope = { owner: "acme", repo: "widget", issueKey: "issue-1" };
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ll-auth-assets-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const app = () => createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({ adminPassword: "", buildAssetsDir: dir }));

  it("serves an .svg as text/plain with the security headers", async () => {
    new BuildAssetStore(dir).write(scope, "logo.svg", "<svg><script>1</script></svg>");
    const res = await request(app(), "/artifacts/acme/widget/issue-1/logo.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expectArtifactHeaders(res, "logo.svg");
  });

  it("puts the security headers on a text doc and on binary 200/206/416", async () => {
    new BuildAssetStore(dir).write(scope, "plan.md", "# plan\n");
    new BuildAssetStore(dir).write(scope, "shot.png", "PNG-BYTES");
    const a = app();
    const text = await request(a, "/artifacts/acme/widget/issue-1/plan.md");
    expect(text.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expectArtifactHeaders(text, "plan.md");
    const full = await request(a, "/artifacts/acme/widget/issue-1/shot.png");
    const partial = await request(a, "/artifacts/acme/widget/issue-1/shot.png", { headers: { Range: "bytes=0-2" } });
    const unsatisfiable = await request(a, "/artifacts/acme/widget/issue-1/shot.png", { headers: { Range: "bytes=99-" } });
    expect([full.status, partial.status, unsatisfiable.status]).toEqual([200, 206, 416]);
    for (const res of [full, partial, unsatisfiable]) expectArtifactHeaders(res, "shot.png");
  });
});

describe("safeArtifactFilename", () => {
  it.each([
    ["home.png", "home.png"],
    ["my-demo_1.mp4", "my-demo_1.mp4"],
    ['a"b.png', "a_b.png"],
    ["sp ace\r\n.md", "sp_ace__.md"],
    ["ünï.png", "_n_.png"],
    ["dir/inner.png", "inner.png"],
    ["", "artifact"],
  ])("%j -> %j", (input, expected) => {
    expect(safeArtifactFilename(input)).toBe(expected);
  });

  it("only ever emits [A-Za-z0-9._-]", () => {
    expect(safeArtifactFilename("x;\u0000<>'\"\\%.svg")).toMatch(/^[A-Za-z0-9._-]+$/);
  });
});

describe("/admin baseline security headers", () => {
  const app = () => {
    const a = new Hono();
    mountAdmin(a, mockDb, makeConfig({ adminPassword: "secret" }));
    return a;
  };
  const get = (a: Hono, path: string) => a.fetch(new Request(`http://localhost${path}`));

  it.each(["/admin", "/admin/", "/admin/runs/123", "/admin/api/health", "/admin/api/stats"])(
    "%s carries the frame, nosniff and referrer headers",
    async (path) => {
      const res = await get(app(), path);
      for (const [name, value] of Object.entries(ADMIN_SECURITY_HEADERS)) {
        expect(res.headers.get(name), name).toBe(value);
      }
    },
  );

  it("serves the dashboard HTML with them", async () => {
    const res = await get(app(), "/admin");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/text\/html/);
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self'");
  });

  it("allows scripts from this origin only, with no inline or eval", () => {
    const directives = new Map(
      ADMIN_SECURITY_HEADERS["Content-Security-Policy"]!.split(";").map((d) => {
        const [name, ...values] = d.trim().split(/\s+/);
        return [name!, values] as const;
      }),
    );
    expect(directives.get("script-src")).toEqual(["'self'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'self'"]);
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
  });

  it("the dashboard's index.html carries no inline script, so script-src 'self' does not block it", () => {
    const html = readFileSync(join(import.meta.dirname, "../../dashboard/index.html"), "utf8");
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc=/);
      expect(body!.trim()).toBe("");
    }
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });
});

describe("GET /artifact-repos + paginated /artifacts", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ll-artifacts-routes-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function app() {
    return createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({ adminPassword: "", buildAssetsDir: dir }));
  }
  async function json<T>(path: string) {
    return (await (await request(app(), path)).json()) as T;
  }

  it("lists repos with artifacts, searchable", async () => {
    const store = new BuildAssetStore(dir);
    store.write({ owner: "acme", repo: "widget", issueKey: "issue-1" }, "status.md", "x");
    store.write({ owner: "acme", repo: "gadget", issueKey: "issue-2" }, "status.md", "x");

    const all = await json<{ repos: { slug: string; keyCount: number; updatedAt: string }[]; total: number }>("/artifact-repos");
    expect(all.total).toBe(2);
    expect(all.repos.map((r) => r.slug).sort()).toEqual(["acme/gadget", "acme/widget"]);
    expect(typeof all.repos[0].updatedAt).toBe("string");

    const filtered = await json<{ total: number }>("/artifact-repos?q=wid");
    expect(filtered.total).toBe(1);
  });

  it("returns an empty list when no store is configured", async () => {
    const noStore = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(noStore, "/artifact-repos");
    expect(await res.json()).toEqual({ repos: [], total: 0 });
  });

  it("lists run keys with total and honours ?since / ?q", async () => {
    const store = new BuildAssetStore(dir);
    store.write({ owner: "acme", repo: "widget", issueKey: "issue-new" }, "status.md", "x");
    store.write({ owner: "acme", repo: "widget", issueKey: "issue-old" }, "status.md", "x");
    const old = new Date(Date.now() - 3 * 86400 * 1000);
    utimesSync(store.dirFor({ owner: "acme", repo: "widget", issueKey: "issue-old" }), old, old);

    const all = await json<{ keys: { key: string }[]; total: number }>("/artifacts?repo=acme/widget");
    expect(all.total).toBe(2);
    expect(all.keys.map((k) => k.key)).toEqual(["issue-new", "issue-old"]);

    const since = new Date(Date.now() - 86400 * 1000).toISOString();
    const recent = await json<{ keys: { key: string }[] }>(`/artifacts?repo=acme/widget&since=${encodeURIComponent(since)}`);
    expect(recent.keys.map((k) => k.key)).toEqual(["issue-new"]);

    const q = await json<{ keys: { key: string }[] }>("/artifacts?repo=acme/widget&q=old");
    expect(q.keys.map((k) => k.key)).toEqual(["issue-old"]);
  });

  it("400s on a missing/invalid ?repo=", async () => {
    const res = await request(app(), "/artifacts");
    expect(res.status).toBe(400);
  });
});

describe("GET /repos", () => {
  it("returns the union of managed + active repos, annotated + sorted newest-first", async () => {
    vi.mocked(mockDb.runs.distinctRepos).mockResolvedValueOnce([
      { repo: "acme/web", runCount: 1, lastRunAt: "2026-01-01T00:00:00.000Z" },
      { repo: "acme/api", runCount: 3, lastRunAt: "2026-03-01T00:00:00.000Z" },
    ]);
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/repos");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      repos: { repo: string; managed: boolean; runCount: number; lastRunAt: string | null }[];
    };
    // Newest activity first.
    expect(body.repos.map((r) => r.repo)).toEqual(["acme/api", "acme/web"]);
    const api = body.repos.find((r) => r.repo === "acme/api")!;
    expect(api.runCount).toBe(3);
    // No overlay managedRepos in tests → repos with activity are unmanaged.
    expect(api.managed).toBe(false);
  });

  it("matches managed repos case-insensitively and lists each repo once", async () => {
    setRuntimeConfig({ managedRepos: ["Acme/Web"] } as unknown as LastLightConfig);
    try {
      vi.mocked(mockDb.runs.distinctRepos).mockResolvedValueOnce([
        { repo: "acme/web", runCount: 2, lastRunAt: "2026-01-01T00:00:00.000Z" },
      ]);
      const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
      const body = (await (await request(app, "/repos")).json()) as { repos: { repo: string; managed: boolean }[] };
      expect(body.repos).toHaveLength(1);
      expect(body.repos[0]).toMatchObject({ repo: "acme/web", managed: true });
    } finally {
      resetRuntimeConfigForTests();
    }
  });
});

describe("GET /workflow-runs ?repo=", () => {
  it("threads the repo filter into runs.list", async () => {
    const app = createAdminRoutes(mockDb, mockSessions, mockSessions, makeConfig({ adminPassword: "" }));
    const res = await request(app, "/workflow-runs?repo=acme%2Fapi");
    expect(res.status).toBe(200);
    const lastCall = vi.mocked(mockDb.runs.list).mock.calls.at(-1)![0];
    expect(lastCall).toMatchObject({ repo: "acme/api" });
  });
});

describe("POST /crons/:name/trigger", () => {
  it("fires the runner with the cron's workflow + context and returns triggered", async () => {
    const triggerCron = vi.fn(async (_workflow: string, _context: Record<string, unknown>) => {});
    const app = createAdminRoutes(
      mockDb, mockSessions, mockSessions,
      makeConfig({ adminPassword: "", triggerCron }),
    );
    const res = await request(app, "/crons/test-cron/trigger", { method: "POST" });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      name: "test-cron", workflow: "repo-health", triggered: true,
    });
    expect(triggerCron).toHaveBeenCalledTimes(1);
    const [workflow, context] = triggerCron.mock.calls[0];
    expect(workflow).toBe("repo-health");
    // Context merges the managed-repo list with the cron def's own context.
    expect(context).toMatchObject({ foo: "bar" });
    expect(context).toHaveProperty("repos");
  });

  it("stamps _cronSource=manual and _cronActor on the fired context", async () => {
    const triggerCron = vi.fn(async (_workflow: string, _context: Record<string, unknown>) => {});
    const app = createAdminRoutes(
      mockDb, mockSessions, mockSessions,
      makeConfig({ adminPassword: "", triggerCron }),
    );
    const res = await request(app, "/crons/test-cron/trigger", { method: "POST" });
    expect(res.status).toBe(200);
    const [, context] = triggerCron.mock.calls[0] as [string, Record<string, unknown>];
    // A manual fire is recorded as manual, and attributed — otherwise the
    // ledger cannot tell "Run now" from the scheduler.
    expect(context._cronSource).toBe("manual");
    expect("_cronActor" in context).toBe(true);
  });

  it("injects the cron markers AFTER the YAML spread so they cannot be spoofed", async () => {
    const { getCrons } = await import("#src/workflows/loader.js");
    const spoofing = vi.mocked(getCrons).mockReturnValue([
      // A cron YAML trying to claim another cron's identity and pass itself
      // off as a scheduled fire.
      {
        name: "test-cron",
        workflow: "repo-health",
        schedule: "0 9 * * 1",
        context: { _cronName: "some-other-cron", _cronSource: "schedule" },
      },
    ] as unknown as ReturnType<typeof getCrons>);

    try {
      const triggerCron = vi.fn(async (_workflow: string, _context: Record<string, unknown>) => {});
      const app = createAdminRoutes(
        mockDb, mockSessions, mockSessions,
        makeConfig({ adminPassword: "", triggerCron }),
      );
      const res = await request(app, "/crons/test-cron/trigger", { method: "POST" });
      expect(res.status).toBe(200);
      const [, context] = triggerCron.mock.calls[0] as [string, Record<string, unknown>];
      // The route's own values win. A spoofed `_cronName` would make
      // resolveCronRepos apply another cron's per-repo participation to this
      // tick; a spoofed `_cronSource` would misattribute the fire.
      expect(context._cronName).toBe("test-cron");
      expect(context._cronSource).toBe("manual");
    } finally {
      spoofing.mockRestore();
    }
  });

  it("returns 404 for an unknown cron", async () => {
    const triggerCron = vi.fn(async (_workflow: string, _context: Record<string, unknown>) => {});
    const app = createAdminRoutes(
      mockDb, mockSessions, mockSessions,
      makeConfig({ adminPassword: "", triggerCron }),
    );
    const res = await request(app, "/crons/nope/trigger", { method: "POST" });
    expect(res.status).toBe(404);
    expect(triggerCron).not.toHaveBeenCalled();
  });

  it("returns 503 when triggerCron is not wired", async () => {
    const app = createAdminRoutes(
      mockDb, mockSessions, mockSessions,
      makeConfig({ adminPassword: "" }),
    );
    const res = await request(app, "/crons/test-cron/trigger", { method: "POST" });
    expect(res.status).toBe(503);
  });
});
