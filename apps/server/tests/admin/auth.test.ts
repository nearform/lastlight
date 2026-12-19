import { afterEach, describe, it, expect, vi } from "vitest";
import crypto from "node:crypto";
import {
  createToken,
  verifyToken,
  verifyTokenForRefresh,
  decodeToken,
  authIsEnabled,
  isPublicAdminPath,
  memorySessionEpoch,
  tokenKeys,
  REFRESH_GRACE_SECONDS,
  SESSION_MAX_AGE_SECONDS,
  TOKEN_TTL_SECONDS,
  type TokenKeys,
} from "#src/admin/auth.js";

const SECRET = "test-secret-key";
const PASSWORD = "hunter2";

/** Keys for an instance with password, Slack and GitHub login all enabled. */
function allMethods(over: Partial<Parameters<typeof tokenKeys>[0]> = {}): TokenKeys {
  return tokenKeys({
    secret: SECRET,
    adminPassword: PASSWORD,
    slackOAuthClientId: "c",
    slackOAuthClientSecret: "s",
    slackAllowedWorkspace: "T1",
    githubOAuthClientId: "g",
    githubOAuthClientSecret: "s",
    githubAllowedOrg: "acme",
    ...over,
  });
}

const nowS = () => Math.floor(Date.now() / 1000);
afterEach(() => vi.useRealTimers());

/** Move the clock forward by `seconds`. */
function advance(seconds: number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + seconds * 1000);
}

describe("authIsEnabled", () => {
  it.each([
    [{}, false],
    [{ adminPassword: "pw" }, true],
    [{ slackOAuthClientId: "C1", slackOAuthClientSecret: "s", slackAllowedWorkspace: "T1" }, true],
    [{ slackOAuthClientId: "C1", slackOAuthClientSecret: "s", slackAllowedWorkspace: "*" }, true],
    // Like GitHub without an allowed org — creds alone aren't enough.
    [{ slackOAuthClientId: "C1", slackOAuthClientSecret: "s" }, false],
    [{ slackOAuthClientId: "C1" }, false],
    [{ githubOAuthClientId: "g", githubOAuthClientSecret: "s", githubAllowedOrg: "acme" }, true],
    // Mirrors the dashboard's githubOAuthEnabled gate — creds alone aren't enough.
    [{ githubOAuthClientId: "g", githubOAuthClientSecret: "s" }, false],
  ] as const)("%j → %s", (opts, on) => {
    expect(authIsEnabled(opts)).toBe(on);
  });
});

describe("token rules", () => {
  it("a valid token of each enabled method verifies and carries its identity", () => {
    const keys = allMethods();
    for (const method of ["password", "slack", "github"] as const) {
      const payload = verifyToken(createToken(keys, method, "octocat"), keys);
      expect(payload?.method).toBe(method);
      expect(payload?.login).toBe("octocat");
    }
  });

  it("lives 12 hours", () => {
    const keys = allMethods();
    const token = createToken(keys, "password");
    expect(decodeToken(token)!.exp - nowS()).toBe(TOKEN_TTL_SECONDS);
    expect(TOKEN_TTL_SECONDS).toBe(12 * 60 * 60);
    advance(TOKEN_TTL_SECONDS + 1);
    expect(verifyToken(token, keys)).toBeNull();
  });

  // Each row: a token minted under `mint`, checked under `check`.
  it.each<[string, () => { token: string; check: TokenKeys }]>([
    ["method no longer enabled (GitHub OAuth removed)", () => ({
      token: createToken(allMethods(), "github", "octocat"),
      check: allMethods({ githubOAuthClientId: undefined }),
    })],
    ["method no longer enabled (password cleared, Slack still on)", () => ({
      token: createToken(allMethods(), "password"),
      check: allMethods({ adminPassword: undefined }),
    })],
    ["method-less token while auth is on", () => ({
      token: createToken(tokenKeys({ secret: SECRET, authDisabled: true })),
      check: allMethods(),
    })],
    ["password changed", () => ({
      token: createToken(allMethods(), "password"),
      check: allMethods({ adminPassword: "a-new-password" }),
    })],
    ["ADMIN_SECRET rotated", () => ({
      token: createToken(allMethods(), "github", "octocat"),
      check: allMethods({ secret: "another-secret-key" }),
    })],
    ["session epoch bumped", () => {
      const epoch = memorySessionEpoch();
      const token = createToken(allMethods({ epoch }), "slack");
      epoch.bump();
      return { token, check: allMethods({ epoch }) };
    }],
    ["no login method configured (refuse)", () => ({
      token: createToken(allMethods(), "password"),
      check: tokenKeys({ secret: SECRET }),
    })],
  ])("refused: %s", (_name, make) => {
    const { token, check } = make();
    expect(verifyToken(token, check)).toBeNull();
    expect(verifyTokenForRefresh(token, check)).toBeNull();
  });

  it("a token from before this format (raw-secret HMAC, no epoch) is refused", () => {
    const payloadB64 = Buffer.from(JSON.stringify({ exp: nowS() + 3600, method: "password" })).toString("base64url");
    const sig = crypto.createHmac("sha256", SECRET).update(payloadB64).digest("base64url");
    const keys = allMethods();
    expect(verifyToken(`${payloadB64}.${sig}`, keys)).toBeNull();
    expect(verifyTokenForRefresh(`${payloadB64}.${sig}`, keys)).toBeNull();
  });

  it("a method-less token is accepted only in disabled mode", () => {
    const open = tokenKeys({ secret: SECRET, authDisabled: true });
    expect(verifyToken(createToken(open), open)).not.toBeNull();
  });

  it("a tampered or malformed token is refused", () => {
    const keys = allMethods();
    const token = createToken(keys, "slack");
    expect(verifyToken(token.slice(0, -2) + "xx", keys)).toBeNull();
    expect(verifyToken("notavalidtoken", keys)).toBeNull();
    // Re-labelling the method changes the key the signature is checked with.
    const [, sig] = token.split(".");
    const relabelled = Buffer.from(JSON.stringify({ ...decodeToken(token), method: "password" })).toString("base64url");
    expect(verifyToken(`${relabelled}.${sig}`, keys)).toBeNull();
  });
});

describe("refresh window", () => {
  it("an expired token refreshes within the grace window, not after it", () => {
    const keys = allMethods();
    const token = createToken(keys, "password");
    advance(TOKEN_TTL_SECONDS + 60);
    expect(verifyToken(token, keys)).toBeNull();
    expect(verifyTokenForRefresh(token, keys)).not.toBeNull();
    advance(REFRESH_GRACE_SECONDS);
    expect(verifyTokenForRefresh(token, keys)).toBeNull();
  });

  it("a refreshed token keeps its session start and never outlives the 30-day ceiling", () => {
    const keys = allMethods();
    const first = createToken(keys, "github", "octocat");
    const start = decodeToken(first)!.sessionStart!;
    advance(SESSION_MAX_AGE_SECONDS - 3600);
    const refreshed = createToken(keys, "github", "octocat", { sessionStart: start });
    expect(decodeToken(refreshed)!.sessionStart).toBe(start);
    expect(decodeToken(refreshed)!.exp).toBe(start + SESSION_MAX_AGE_SECONDS);
    expect(verifyToken(refreshed, keys)).not.toBeNull();
    advance(3601);
    expect(verifyToken(refreshed, keys)).toBeNull();
    expect(verifyTokenForRefresh(refreshed, keys)).toBeNull();
  });
});

describe("isPublicAdminPath matches exact paths only", () => {
  it.each([
    "/admin/api/login",
    "/login",
    "/admin/api/health",
    "/admin/api/token/refresh",
    "/token/refresh",
    "/admin/api/auth-required",
    "/admin/api/oauth/github/callback",
    "/admin/api/oauth/slack/authorize",
  ])("public: %s", (path) => {
    expect(isPublicAdminPath(path)).toBe(true);
  });

  it.each([
    "/admin/api/login/../runs",
    "/admin/api/login/..%2fruns",
    "/admin/api/%2e%2e/login",
    "/admin/api/login/%2e%2e/runs",
    "/admin/api/login/",
    "/admin/api/health/",
    "/admin/api/token/refresh/",
    "/admin/api/public/x",
    "/admin/api/public/login",
    "/admin/api/x/login",
    "/admin/api/mcp/sentry/login",
    "/admin/api/artifacts/a/b/token/refresh",
    "/admin/api/auth/revoke-all",
    "/health",
    "/admin/api/LOGIN",
    "//admin/api/login",
  ])("not public: %s", (path) => {
    expect(isPublicAdminPath(path)).toBe(false);
  });
});
