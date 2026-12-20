/**
 * MCP OAuth, harness-side (src/engine/mcp-oauth.ts + mcp-auth-store.ts): the
 * token store, sign-in through pi-mcp against a fake authorization server
 * (tests/e2e/fake-mcp.ts), the per-turn token provider's refresh and its lock,
 * and the failure paths — none of which may put a secret in a message.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import type { McpOAuthState } from "@earendil-works/pi-mcp/oauth";
import type { PiMcpServerConfig } from "lastlight-shared/pi-config";
import { McpAuthStore, mcpAuthKey } from "#src/engine/mcp-auth-store.js";
import {
  MCP_LOOPBACK_REDIRECT,
  McpOAuthRequestError,
  McpOAuthService,
  type McpOAuthServiceOptions,
  requiredValidityMs,
} from "#src/engine/mcp-oauth.js";
import { redactSecrets, resetSecretsForTest } from "#src/security/secret-redaction.js";
import { startFakeMcp, type FakeMcp } from "../e2e/fake-mcp.js";

let dir: string;
let fake: FakeMcp;
let servers: Record<string, PiMcpServerConfig>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mcp-oauth-"));
  fake = await startFakeMcp({ name: "tracker", oauth: true });
  servers = {
    tracker: { url: fake.url, oauth: {} },
    docs: { url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer ${DOCS}" } },
    local: { command: "local-mcp" },
  };
});

afterEach(async () => {
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
  resetSecretsForTest();
});

const storePath = () => join(dir, "mcp-auth.json");

function service(extra: Partial<McpOAuthServiceOptions> = {}): McpOAuthService {
  return new McpOAuthService({
    store: McpAuthStore.inStateDir(dir),
    servers: () => servers,
    publicUrl: "https://lastlight.example.com",
    ...extra,
  });
}

/** Drive the browser step: the authorize redirect, without following it. */
async function authorize(authorizationUrl: string): Promise<URL> {
  const res = await fetch(authorizationUrl, { redirect: "manual" });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location")!);
}

async function signIn(svc: McpOAuthService, name = "tracker"): Promise<void> {
  const start = await svc.startLogin(name, { baseUrl: "http://ignored" });
  if (start.signedIn) throw new Error("expected a browser step");
  const back = await authorize(start.authorizationUrl);
  await svc.completeFromCallback({ code: back.searchParams.get("code")!, state: back.searchParams.get("state")! });
}

/** Make the stored access token expire at `at` (ms). */
function setExpiry(at: number): void {
  editEntry((e) => (e.tokensExpireAt = at));
}

/** Edit the tracker's stored entry in place, as another writer would. */
function editEntry(edit: (entry: McpOAuthState & { tokens: Record<string, unknown> }) => void): void {
  const map = JSON.parse(readFileSync(storePath(), "utf8"));
  edit(map[mcpAuthKey("tracker", fake.url)]);
  writeFileSync(storePath(), JSON.stringify(map));
}

/**
 * A fetch for the service's own refreshes that holds every token request
 * until `release()`: `first` resolves once one is waiting, so a test can act
 * while a refresh is provably in flight.
 */
function tokenGate(): { fetch: typeof fetch; first: Promise<void>; release: () => void; requests: () => number } {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let sawFirst!: () => void;
  const first = new Promise<void>((r) => (sawFirst = r));
  let requests = 0;
  const gated: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/token")) {
      requests++;
      sawFirst();
      await released;
    }
    return fetch(input, init);
  };
  return { fetch: gated, first, release, requests: () => requests };
}

/** The access token the fake issued for its last authorization_code grant (a sign-in, not a refresh). */
function lastSignInToken(): string | undefined {
  const i = fake.tokenGrants.lastIndexOf("authorization_code");
  return i === -1 ? undefined : fake.accessTokens[i];
}

describe("McpAuthStore", () => {
  it("keys entries by name AND url, so a repointed server gets none of the old tokens", () => {
    const store = McpAuthStore.inStateDir(dir);
    store.put("a", "https://one.example/mcp", { serverUrl: "https://one.example/mcp", tokens: { access_token: "t1", token_type: "Bearer" } });
    expect(Object.keys(store.load())).toEqual(["a|https://one.example/mcp"]);
    expect(store.get("a", "https://one.example/mcp")?.tokens?.access_token).toBe("t1");
    expect(store.get("a", "https://two.example/mcp")).toBeUndefined();
    expect(store.get("b", "https://one.example/mcp")).toBeUndefined();
  });

  it("writes mode 0600, even over a wider file", () => {
    writeFileSync(storePath(), "{}", { mode: 0o644 });
    McpAuthStore.inStateDir(dir).put("a", "u", { serverUrl: "u" });
    expect(statSync(storePath()).mode & 0o777).toBe(0o600);
  });

  it("replaces the file atomically (rename over it) and leaves no temp file", () => {
    const store = McpAuthStore.inStateDir(dir);
    store.put("a", "u", { serverUrl: "u" });
    const before = statSync(storePath()).ino;
    store.put("b", "u", { serverUrl: "u" });
    expect(statSync(storePath()).ino).not.toBe(before);
    expect(readdirSync(dir)).toEqual(["mcp-auth.json"]);
    expect(Object.keys(store.load())).toEqual(["a|u", "b|u"]);
  });

  it("reads a missing or corrupt file as empty, and delete reports whether there was an entry", () => {
    const store = McpAuthStore.inStateDir(dir);
    expect(store.load()).toEqual({});
    writeFileSync(storePath(), "{ nope");
    expect(store.load()).toEqual({});
    store.put("a", "u", { serverUrl: "u" });
    expect(store.delete("a", "u")).toBe(true);
    expect(store.delete("a", "u")).toBe(false);
  });
});

describe("McpOAuthService — sign-in", () => {
  it("signs in through the public callback: dynamic registration as Last Light, tokens stored", async () => {
    const svc = service();
    const start = await svc.startLogin("tracker", { baseUrl: "http://ignored" });
    expect(start.signedIn).toBe(false);
    if (start.signedIn) return;
    expect(start.redirectUrl).toBe("https://lastlight.example.com/oauth/mcp/callback");
    expect(svc.list().find((s) => s.name === "tracker")?.signInPending).toBe(true);
    const back = await authorize(start.authorizationUrl);
    expect(back.origin + back.pathname).toBe("https://lastlight.example.com/oauth/mcp/callback");
    await expect(
      svc.completeFromCallback({ code: back.searchParams.get("code")!, state: back.searchParams.get("state")! }),
    ).resolves.toEqual({ server: "tracker" });

    expect(fake.registrations).toEqual([{ clientName: "Last Light", redirectUris: ["https://lastlight.example.com/oauth/mcp/callback"] }]);
    expect(fake.tokenGrants).toEqual(["authorization_code"]);
    const status = svc.list().find((s) => s.name === "tracker")!;
    expect(status).toMatchObject({ auth: "oauth", signedIn: true, refreshable: true, signInPending: false });
    expect(Date.parse(status.expiresAt!)).toBeGreaterThan(Date.now());
    expect(statSync(storePath()).mode & 0o777).toBe(0o600);
  });

  it("uses oauth.clientName for the registration when set", async () => {
    servers.tracker = { url: fake.url, oauth: { clientName: "Acme Bot" } };
    await signIn(service());
    expect(fake.registrations[0]!.clientName).toBe("Acme Bot");
  });

  it("falls back to the admin request's origin when no public URL is configured", async () => {
    const start = await service({ publicUrl: undefined }).startLogin("tracker", { baseUrl: "https://admin.example.org/" });
    expect(start.signedIn ? "" : start.redirectUrl).toBe("https://admin.example.org/oauth/mcp/callback");
  });

  it("lists every server — non-OAuth ones by kind, never a header value", () => {
    const list = service().list();
    expect(list.map((s) => [s.name, s.transport, s.auth])).toEqual([
      ["docs", "http", "env"],
      ["local", "stdio", "none"],
      ["tracker", "http", "oauth"],
    ]);
    expect(list.find((s) => s.name === "tracker")).toMatchObject({ signedIn: false });
    expect(JSON.stringify(list)).not.toContain("${DOCS}");
  });

  it("refuses an unknown server (404) and a server without OAuth (400)", async () => {
    const svc = service();
    await expect(svc.startLogin("nope", { baseUrl: "x" })).rejects.toMatchObject({ status: 404 });
    await expect(svc.startLogin("docs", { baseUrl: "x" })).rejects.toMatchObject({ status: 400 });
    await expect(svc.startLogin("local", { baseUrl: "x" })).rejects.toMatchObject({ status: 400 });
    await expect(svc.logout("nope")).rejects.toBeInstanceOf(McpOAuthRequestError);
  });

  it("refuses a callback whose state it never issued, and one that already completed", async () => {
    const svc = service();
    await expect(svc.completeFromCallback({ code: "c", state: "forged" })).rejects.toMatchObject({ status: 400 });
    const start = await svc.startLogin("tracker", { baseUrl: "x" });
    if (start.signedIn) throw new Error("expected a browser step");
    const back = await authorize(start.authorizationUrl);
    const q = { code: back.searchParams.get("code")!, state: back.searchParams.get("state")! };
    await svc.completeFromCallback(q);
    await expect(svc.completeFromCallback(q)).rejects.toMatchObject({ status: 400 });
  });

  it("expires a sign-in whose browser step never came back", async () => {
    let now = Date.now();
    const svc = service({ now: () => now, pendingTtlMs: 1000 });
    const start = await svc.startLogin("tracker", { baseUrl: "x" });
    if (start.signedIn) throw new Error("expected a browser step");
    const back = await authorize(start.authorizationUrl);
    now += 1001;
    await expect(
      svc.completeFromCallback({ code: back.searchParams.get("code")!, state: back.searchParams.get("state")! }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/expired/) });
  });

  it("records an authorization refusal as the server's last error", async () => {
    const svc = service();
    const start = await svc.startLogin("tracker", { baseUrl: "x" });
    if (start.signedIn) throw new Error("expected a browser step");
    await expect(svc.completeFromCallback({ state: new URL(start.authorizationUrl).searchParams.get("state")!, error: "access_denied" }))
      .rejects.toMatchObject({ status: 400 });
    expect(svc.list().find((s) => s.name === "tracker")?.lastError).toMatch(/access_denied/);
  });

  it("completes a paste sign-in from the loopback redirect URL, for that server only", async () => {
    servers.other = { url: fake.url.replace("/mcp", "/mcp2"), oauth: {} };
    const svc = service();
    const start = await svc.startLogin("tracker", { baseUrl: "x", paste: true });
    if (start.signedIn) throw new Error("expected a browser step");
    expect(start.redirectUrl).toBe(MCP_LOOPBACK_REDIRECT);
    const back = await authorize(start.authorizationUrl);
    expect(back.origin).toBe("http://127.0.0.1");
    await expect(svc.completeFromRedirectUrl("other", back.href)).rejects.toMatchObject({ status: 400 });
    await expect(svc.completeFromRedirectUrl("tracker", "not a url")).rejects.toMatchObject({ status: 400 });
    await svc.completeFromRedirectUrl("tracker", back.href);
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(true);
  });

  it("a loopbackPort sign-in redirects to http://127.0.0.1:<port>/callback and completes from that URL only", async () => {
    const svc = service();
    const start = await svc.startLogin("tracker", { baseUrl: "x", loopbackPort: 49152 });
    if (start.signedIn) throw new Error("expected a browser step");
    expect(start.redirectUrl).toBe("http://127.0.0.1:49152/callback");
    expect(fake.registrations).toEqual([{ clientName: "Last Light", redirectUris: ["http://127.0.0.1:49152/callback"] }]);
    const back = await authorize(start.authorizationUrl);
    expect(back.origin + back.pathname).toBe("http://127.0.0.1:49152/callback");
    await svc.completeFromRedirectUrl("tracker", back.href);
    expect(svc.list().find((s) => s.name === "tracker")).toMatchObject({ signedIn: true, signInPending: false });
  });

  it("refuses a loopback redirect on another port than the sign-in's", async () => {
    const svc = service();
    const start = await svc.startLogin("tracker", { baseUrl: "x", loopbackPort: 49152 });
    if (start.signedIn) throw new Error("expected a browser step");
    const back = await authorize(start.authorizationUrl);
    back.port = "49153";
    await expect(svc.completeFromRedirectUrl("tracker", back.href)).rejects.toMatchObject({ status: 400 });
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(false);
  });

  it("refuses a loopbackPort outside 1024–65535 or not an integer (400), registering nothing", async () => {
    const svc = service();
    for (const port of [0, 80, 1023, 65536, 8080.5, Number.NaN]) {
      await expect(svc.startLogin("tracker", { baseUrl: "x", loopbackPort: port })).rejects.toMatchObject({ status: 400 });
    }
    expect(fake.registrations).toEqual([]);
  });

  it("switching between public, loopback-port and paste redirects re-registers a client for each, and keeps one that matches", async () => {
    const svc = service();
    /** Sign in through `opts`, completing the way that redirect completes. */
    const signInVia = async (opts: { paste?: boolean; loopbackPort?: number }) => {
      const start = await svc.startLogin("tracker", { baseUrl: "x", ...opts });
      if (start.signedIn) throw new Error("expected a browser step");
      const back = await authorize(start.authorizationUrl);
      if (opts.paste || opts.loopbackPort !== undefined) await svc.completeFromRedirectUrl("tracker", back.href);
      else await svc.completeFromCallback({ code: back.searchParams.get("code")!, state: back.searchParams.get("state")! });
      expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(true);
    };
    /** Drop the tokens but keep the registered client, so the next login needs the browser. */
    const dropTokens = () =>
      editEntry((e) => {
        delete (e as Partial<typeof e>).tokens;
        delete e.tokensExpireAt;
      });
    const registered = () => fake.registrations.map((r) => r.redirectUris[0]);

    await signInVia({});
    dropTokens();
    await signInVia({ loopbackPort: 50001 });
    expect(registered()).toEqual(["https://lastlight.example.com/oauth/mcp/callback", "http://127.0.0.1:50001/callback"]);

    // The same redirect again: the stored client is kept, not re-registered.
    dropTokens();
    await signInVia({ loopbackPort: 50001 });
    expect(registered()).toHaveLength(2);

    dropTokens();
    await signInVia({ loopbackPort: 50002 });
    dropTokens();
    await signInVia({ paste: true });
    dropTokens();
    await signInVia({});
    expect(registered()).toEqual([
      "https://lastlight.example.com/oauth/mcp/callback",
      "http://127.0.0.1:50001/callback",
      "http://127.0.0.1:50002/callback",
      MCP_LOOPBACK_REDIRECT,
      "https://lastlight.example.com/oauth/mcp/callback",
    ]);
  });

  it("records a refused paste as the server's last error and discards that sign-in", async () => {
    const svc = service();
    const start = await svc.startLogin("tracker", { baseUrl: "x", paste: true });
    if (start.signedIn) throw new Error("expected a browser step");
    const state = new URL(start.authorizationUrl).searchParams.get("state")!;
    const refused = `${MCP_LOOPBACK_REDIRECT}?error=access_denied&state=${state}`;
    await expect(svc.completeFromRedirectUrl("tracker", refused)).rejects.toMatchObject({ status: 400 });
    expect(svc.list().find((s) => s.name === "tracker")?.lastError).toMatch(/access_denied/);
    // The same sign-in can no longer complete: it was discarded, not left to its TTL.
    const back = await authorize(start.authorizationUrl);
    await expect(svc.completeFromRedirectUrl("tracker", back.href)).rejects.toMatchObject({ status: 400 });
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(false);
  });

  it("a logout during an in-flight sign-in start leaves no sign-in that can complete", async () => {
    const svc = service();
    // Hold the sign-in INSIDE the server's lock, so the logout provably
    // arrives while the sign-in is starting (as a turn's refresh test does).
    const internals = svc as unknown as { withLock: (k: string, fn: () => Promise<unknown>) => Promise<unknown> };
    const withLock = internals.withLock.bind(svc);
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    let first = true;
    internals.withLock = (k, fn) => {
      if (!first) return withLock(k, fn);
      first = false;
      return withLock(k, async () => {
        started();
        await released;
        return fn();
      });
    };
    const login = svc.startLogin("tracker", { baseUrl: "x" });
    await inFlight;
    const logout = svc.logout("tracker");
    release();
    const start = await login;
    await logout;
    if (start.signedIn) throw new Error("expected a browser step");
    const back = await authorize(start.authorizationUrl);
    await expect(
      svc.completeFromCallback({ code: back.searchParams.get("code")!, state: back.searchParams.get("state")! }),
    ).rejects.toMatchObject({ status: 400 });
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(false);
  });

  it("a callback queued behind a logout cannot sign the server back in", async () => {
    const svc = service();
    const start = await svc.startLogin("tracker", { baseUrl: "x" });
    if (start.signedIn) throw new Error("expected a browser step");
    const back = await authorize(start.authorizationUrl);
    // Hold the logout inside the server's lock, so the callback provably
    // arrives (and queues behind it) before the logout has signed out.
    const internals = svc as unknown as { withLock: (k: string, fn: () => Promise<unknown>) => Promise<unknown> };
    const withLock = internals.withLock.bind(svc);
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    let first = true;
    internals.withLock = (k, fn) => {
      if (!first) return withLock(k, fn);
      first = false;
      return withLock(k, async () => {
        held();
        await released;
        return fn();
      });
    };
    const logout = svc.logout("tracker");
    await holding;
    const callback = svc.completeFromCallback({ code: back.searchParams.get("code")!, state: back.searchParams.get("state")! });
    release();
    await logout;
    await expect(callback).rejects.toMatchObject({ status: 400 });
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(false);
  });

  it("a second login with a stored refresh token signs in with no browser step", async () => {
    const svc = service();
    await signIn(svc);
    await expect(svc.startLogin("tracker", { baseUrl: "x" })).resolves.toEqual({ signedIn: true });
    expect(fake.tokenGrants).toEqual(["authorization_code", "refresh_token"]);
  });

  it("a sign-in whose starting session has ended cannot complete, on the callback or the paste path", async () => {
    const svc = service();
    const alive = { now: true };
    const start = await svc.startLogin("tracker", { baseUrl: "x", sessionAlive: () => alive.now });
    if (start.signedIn) throw new Error("expected a browser step");
    const back = await authorize(start.authorizationUrl);
    alive.now = false; // revoke-all, or the session expired
    await expect(
      svc.completeFromCallback({ code: back.searchParams.get("code")!, state: back.searchParams.get("state")! }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fake.tokenGrants).toEqual([]);
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(false);

    const paste = await svc.startLogin("tracker", { baseUrl: "x", paste: true, sessionAlive: () => false });
    if (paste.signedIn) throw new Error("expected a browser step");
    const landed = await authorize(paste.authorizationUrl);
    await expect(svc.completeFromRedirectUrl("tracker", landed.toString())).rejects.toMatchObject({ status: 400 });
    expect(fake.tokenGrants).toEqual([]);
  });

  it("a changed oauth block (scope, client, metadata URL) leaves the server signed out", async () => {
    servers.tracker = { url: fake.url, oauth: { scope: "read write" } };
    const svc = service();
    await signIn(svc);
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(true);
    servers.tracker = { url: fake.url, oauth: { scope: "read" } };
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(false);
    expect(await svc.accessToken("tracker", { url: fake.url, oauth: { scope: "read" } }, { minValiditySeconds: 60 })).toBeUndefined();
    // A new sign-in goes through the browser: the old refresh token is not reused.
    const again = await svc.startLogin("tracker", { baseUrl: "x" });
    expect(again.signedIn).toBe(false);
    expect(fake.tokenGrants).toEqual(["authorization_code"]);
    // Logout forgets every grant of the server, whatever oauth block it was made under.
    expect(await svc.logout("tracker")).toBe(true);
    expect(Object.keys(McpAuthStore.inStateDir(dir).load())).toEqual([]);
  });

  it("a grant made under an older oauth block is neither used nor refreshed, and is deleted when the config loads", async () => {
    servers.tracker = { url: fake.url, oauth: { scope: "read write" } };
    const svc = service();
    await signIn(svc);
    const map = JSON.parse(readFileSync(storePath(), "utf8"));
    for (const entry of Object.values(map) as McpOAuthState[]) entry.tokensExpireAt = Date.now() - 1000;
    writeFileSync(storePath(), JSON.stringify(map));
    servers.tracker = { url: fake.url, oauth: { scope: "read" } };
    // A caller still holding the old block (a run frozen before the change) gets nothing, and no refresh runs.
    expect(await svc.accessToken("tracker", { url: fake.url, oauth: { scope: "read write" } }, { minValiditySeconds: 60 })).toBeUndefined();
    expect(fake.tokenGrants).toEqual(["authorization_code"]);
    expect(Object.keys(McpAuthStore.inStateDir(dir).load())).toHaveLength(1);
    // The next config load (a new service over the live block) deletes the stale grant.
    service();
    expect(Object.keys(McpAuthStore.inStateDir(dir).load())).toEqual([]);
  });

  it("a sign-in started under another oauth block cannot complete", async () => {
    servers.tracker = { url: fake.url, oauth: { scope: "read write" } };
    const svc = service();
    const start = await svc.startLogin("tracker", { baseUrl: "x" });
    if (start.signedIn) throw new Error("expected a browser step");
    const back = await authorize(start.authorizationUrl);
    servers.tracker = { url: fake.url, oauth: { scope: "read" } };
    await expect(
      svc.completeFromCallback({ code: back.searchParams.get("code")!, state: back.searchParams.get("state")! }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fake.tokenGrants).toEqual([]);
  });

  it("logout forgets the server's tokens", async () => {
    const svc = service();
    await signIn(svc);
    expect(await svc.logout("tracker")).toBe(true);
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(false);
    expect(await svc.accessToken("tracker", { url: fake.url, oauth: {} }, { minValiditySeconds: 60 })).toBeUndefined();
  });

  it("logout asks the authorization server to revoke the refresh and access tokens", async () => {
    await fake.close();
    fake = await startFakeMcp({ name: "tracker", oauth: true, revocation: "ok" });
    servers.tracker = { url: fake.url, oauth: {} };
    const svc = service();
    await signIn(svc);
    const map = JSON.parse(readFileSync(storePath(), "utf8"));
    const { access_token, refresh_token } = map[mcpAuthKey("tracker", fake.url)].tokens;
    const clientId = map[mcpAuthKey("tracker", fake.url)].clientInformation.client_id;
    expect(await svc.logout("tracker")).toBe(true);
    expect(fake.revocations).toEqual([
      { token: refresh_token, hint: "refresh_token", clientId },
      { token: access_token, hint: "access_token", clientId },
    ]);
    // The access token a turn may have copied no longer works at the server.
    const res = await fetch(fake.url, {
      method: "POST",
      headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("a failed revocation does not stop the logout", async () => {
    await fake.close();
    fake = await startFakeMcp({ name: "tracker", oauth: true, revocation: "fail" });
    servers.tracker = { url: fake.url, oauth: {} };
    const svc = service();
    await signIn(svc);
    expect(await svc.logout("tracker")).toBe(true);
    expect(fake.revocations).toHaveLength(2);
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(false);
  });

  it("logout sends no revocation when the authorization server advertises no endpoint", async () => {
    const svc = service();
    await signIn(svc);
    expect(await svc.logout("tracker")).toBe(true);
    expect(fake.revocations).toEqual([]);
  });

  it("refuses a sign-in whose ${VAR} client secret the harness env doesn't set, naming the var only", async () => {
    servers.tracker = { url: fake.url, oauth: { clientId: "pre", clientSecret: "${TRACKER_SECRET}" } };
    await expect(service({ env: {} }).startLogin("tracker", { baseUrl: "x" })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("${TRACKER_SECRET}"),
    });
  });
});

describe("McpOAuthService — the per-turn token provider", () => {
  const cfg = () => ({ url: fake.url, oauth: {} });

  it("returns undefined when the server is not signed in", async () => {
    expect(await service().accessToken("tracker", cfg(), { minValiditySeconds: 60 })).toBeUndefined();
  });

  it("returns the stored token while it outlives the turn, and registers it with the redactor", async () => {
    const svc = service();
    await signIn(svc);
    const token = await svc.accessToken("tracker", cfg(), { minValiditySeconds: 600 });
    expect(token).toBe(fake.accessTokens.at(-1));
    expect(fake.tokenGrants).toEqual(["authorization_code"]);
    expect(redactSecrets(`header Bearer ${token}`)).not.toContain(token!);
  });

  it("refreshes — and persists — a token that would expire inside the turn", async () => {
    const svc = service();
    await signIn(svc);
    const first = fake.accessTokens.at(-1);
    setExpiry(Date.now() + 120_000); // two minutes left; the turn may run ten
    const token = await svc.accessToken("tracker", cfg(), { minValiditySeconds: 600 });
    expect(fake.tokenGrants).toEqual(["authorization_code", "refresh_token"]);
    expect(token).toBe(fake.accessTokens.at(-1));
    expect(token).not.toBe(first);
    const stored = McpAuthStore.inStateDir(dir).get("tracker", fake.url)!;
    expect(stored.tokens?.access_token).toBe(token);
    expect(stored.tokensExpireAt!).toBeGreaterThan(Date.now() + 600_000);
    // the next turn reuses it
    expect(await svc.accessToken("tracker", cfg(), { minValiditySeconds: 600 })).toBe(token);
    expect(fake.tokenGrants).toHaveLength(2);
  });

  it("concurrent turns refresh ONCE (the per-server lock)", async () => {
    const gate = tokenGate();
    const svc = service({ fetch: gate.fetch });
    await signIn(svc);
    setExpiry(Date.now() - 1000);
    const a = svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 });
    const b = svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 });
    await gate.first; // one refresh is in flight; the other turn has read the stale token
    gate.release();
    const [ta, tb] = await Promise.all([a, b]);
    expect(gate.requests()).toBe(1);
    expect(ta).toBe(tb);
    expect(ta).toBe(fake.accessTokens.at(-1));
  });

  it("a token that lives shorter than the turn budget is not refreshed every turn, and N waiters refresh it once", async () => {
    fake.setTokenTtl(600); // ten minutes, against a ~35-minute turn budget
    const svc = service();
    await signIn(svc);
    const budget = { minValiditySeconds: 2100 };
    // Just issued: used as is.
    expect(await svc.accessToken("tracker", cfg(), budget)).toBe(fake.accessTokens.at(-1));
    expect(fake.tokenGrants).toEqual(["authorization_code"]);
    // Past half its life: ONE refresh, which every queued caller then reuses.
    setExpiry(Date.now() + 200_000);
    const tokens = await Promise.all(Array.from({ length: 5 }, () => svc.accessToken("tracker", cfg(), budget)));
    expect(fake.tokenGrants).toEqual(["authorization_code", "refresh_token"]);
    expect(new Set(tokens)).toEqual(new Set([fake.accessTokens.at(-1)]));
    // and the next turn too
    expect(await svc.accessToken("tracker", cfg(), budget)).toBe(fake.accessTokens.at(-1));
    expect(fake.tokenGrants).toHaveLength(2);
  });

  it("requiredValidityMs caps the turn budget at half a shorter token lifetime", () => {
    const st = (expires_in?: number): McpOAuthState => ({
      serverUrl: "u",
      tokens: { access_token: "a", token_type: "Bearer", ...(expires_in === undefined ? {} : { expires_in }) },
    });
    expect(requiredValidityMs(st(600), 2100)).toBe(300_000);
    expect(requiredValidityMs(st(86_400), 2100)).toBe(2_100_000);
    expect(requiredValidityMs(st(), 2100)).toBe(2_100_000);
    expect(requiredValidityMs(st(0), 2100)).toBe(2_100_000);
  });

  it("a logout during an in-flight refresh stays logged out (the refresh cannot write the tokens back)", async () => {
    const gate = tokenGate();
    const svc = service({ fetch: gate.fetch });
    await signIn(svc);
    setExpiry(Date.now() - 1000);
    const turn = svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 });
    await gate.first; // the refresh has spent the refresh token and is waiting on the answer
    const out = svc.logout("tracker");
    gate.release();
    await turn;
    expect(await out).toBe(true);
    expect(McpAuthStore.inStateDir(dir).get("tracker", fake.url)).toBeUndefined();
    expect(svc.list().find((s) => s.name === "tracker")?.signedIn).toBe(false);
    expect(await svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 })).toBeUndefined();
  });

  it("two refreshes racing (a turn's and a login's) keep the newest rotated refresh token", async () => {
    const gate = tokenGate(); // gates the turn's refresh only; the login's goes straight out
    const svc = service({ fetch: gate.fetch });
    await signIn(svc);
    setExpiry(Date.now() - 1000);
    const turn = svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 });
    await gate.first;
    const login = svc.startLogin("tracker", { baseUrl: "x" });
    gate.release();
    await turn;
    await expect(login).resolves.toEqual({ signedIn: true });
    expect(fake.tokenGrants).toEqual(["authorization_code", "refresh_token", "refresh_token"]);
    const stored = McpAuthStore.inStateDir(dir).get("tracker", fake.url)!;
    expect(stored.tokens?.access_token).toBe(fake.accessTokens.at(-1));
    // The stored refresh token is the live one: the rotating fake refuses any other.
    setExpiry(Date.now() - 1000);
    expect(await svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 })).toBe(fake.accessTokens.at(-1));
    expect(fake.tokenGrants).toHaveLength(4);
  });

  it("a sign-in completing during a refresh keeps the sign-in (the refresh of the old grant cannot overwrite it)", async () => {
    const gate = tokenGate();
    const svc = service({ fetch: gate.fetch });
    await signIn(svc);
    // A second sign-in's browser step (with no refresh token stored, login goes to the browser) …
    let oldRefresh = "";
    editEntry((e) => {
      oldRefresh = e.tokens.refresh_token as string;
      delete e.tokens.refresh_token;
    });
    const start = await svc.startLogin("tracker", { baseUrl: "x" });
    if (start.signedIn) throw new Error("expected a browser step");
    const back = await authorize(start.authorizationUrl);
    // … while the old grant, expired, is what a turn refreshes.
    editEntry((e) => {
      e.tokens.refresh_token = oldRefresh;
      e.tokensExpireAt = Date.now() - 1000;
    });
    const turn = svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 });
    await gate.first; // the refresh is in flight
    // Let the refresh answer once the sign-in has either finished or is queued on the server's lock.
    const internals = svc as unknown as { withLock: (k: string, fn: () => Promise<unknown>) => Promise<unknown> };
    const withLock = internals.withLock.bind(svc);
    const lockWanted = new Promise<void>((resolve) => {
      internals.withLock = (k, fn) => {
        resolve();
        return withLock(k, fn);
      };
    });
    const done = svc.completeFromCallback({ code: back.searchParams.get("code")!, state: back.searchParams.get("state")! });
    await Promise.race([done.then(() => {}, () => {}), lockWanted]);
    gate.release();
    await turn;
    await expect(done).resolves.toEqual({ server: "tracker" });
    const signedInWith = lastSignInToken();
    expect(fake.tokenGrants.filter((g) => g === "authorization_code")).toHaveLength(2);
    expect(McpAuthStore.inStateDir(dir).get("tracker", fake.url)?.tokens?.access_token).toBe(signedInWith);
    expect(await svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 })).toBe(signedInWith);
  });

  it("keeps the stored refresh token when a refresh answers without a new one", async () => {
    await fake.close();
    fake = await startFakeMcp({ name: "tracker", oauth: true, rotateRefreshTokens: false });
    servers.tracker = { url: fake.url, oauth: {} };
    const svc = service();
    await signIn(svc);
    const turn = (minValiditySeconds: number) => svc.tokenProvider("tracker", servers.tracker as never, { minValiditySeconds });
    // Two refreshes in a row: the second can only succeed if the first kept the refresh token.
    setExpiry(Date.now() + 1_000);
    expect(await turn(600)).toBeDefined();
    setExpiry(Date.now() + 1_000);
    expect(await turn(600)).toBeDefined();
    expect(fake.tokenGrants.filter((g) => g === "refresh_token")).toHaveLength(2);
  });

  it("a token response without expires_in still gets an expiry, so the token is refreshed in time", async () => {
    await fake.close();
    fake = await startFakeMcp({ name: "tracker", oauth: true, omitExpiresIn: true });
    servers.tracker = { url: fake.url, oauth: {} };
    const svc = service();
    await signIn(svc);
    const cfg = { url: fake.url, oauth: {} };
    // Signed in with no expiry known: the first turn refreshes once to learn
    // one, and the refreshed token gets an assumed lifetime, not "forever".
    expect(await svc.accessToken("tracker", cfg, { minValiditySeconds: 60 })).toBeDefined();
    expect(fake.tokenGrants.filter((g) => g === "refresh_token")).toHaveLength(1);
    const stored = JSON.parse(readFileSync(storePath(), "utf8"))[mcpAuthKey("tracker", fake.url)];
    expect(typeof stored.tokensExpireAt).toBe("number");
    // The next turn reuses it…
    expect(await svc.accessToken("tracker", cfg, { minValiditySeconds: 60 })).toBeDefined();
    expect(fake.tokenGrants.filter((g) => g === "refresh_token")).toHaveLength(1);
    // …until it nears that assumed expiry, when it is refreshed again.
    setExpiry(Date.now() + 1_000);
    expect(await svc.accessToken("tracker", cfg, { minValiditySeconds: 60 })).toBeDefined();
    expect(fake.tokenGrants.filter((g) => g === "refresh_token")).toHaveLength(2);
  });

  it("throws on a failed refresh with no secret in the message, and the server reads as signed out", async () => {
    const svc = service();
    await signIn(svc);
    const map = JSON.parse(readFileSync(storePath(), "utf8"));
    const entry = map[mcpAuthKey("tracker", fake.url)];
    const access = entry.tokens.access_token as string;
    entry.tokens.refresh_token = "revoked-refresh-token-value-0123456789";
    entry.tokensExpireAt = Date.now() - 1000;
    writeFileSync(storePath(), JSON.stringify(map));

    const err = await svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toMatch(/tracker.*token refresh failed.*invalid_grant/);
    expect(msg).not.toContain("revoked-refresh-token-value");
    expect(msg).not.toContain(access);
    const status = service().list().find((s) => s.name === "tracker")!;
    expect(status.signedIn).toBe(false);
    expect(svc.list().find((s) => s.name === "tracker")?.lastError).toMatch(/invalid_grant/);
    expect(existsSync(storePath())).toBe(true);
  });

  it("throws when the token expired and no refresh token is stored", async () => {
    const svc = service();
    await signIn(svc);
    const map = JSON.parse(readFileSync(storePath(), "utf8"));
    delete map[mcpAuthKey("tracker", fake.url)].tokens.refresh_token;
    map[mcpAuthKey("tracker", fake.url)].tokensExpireAt = Date.now() - 1;
    writeFileSync(storePath(), JSON.stringify(map));
    await expect(svc.accessToken("tracker", cfg(), { minValiditySeconds: 60 })).rejects.toThrow(/sign in again/);
  });
});
