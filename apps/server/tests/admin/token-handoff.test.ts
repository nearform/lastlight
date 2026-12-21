/**
 * A session token never travels in a URL: the auth middleware ignores
 * `?token=`, SSE streams open with a one-time `?ticket=`, and the OAuth return
 * and the CLI login handoff carry a one-time code redeemed by POST with the
 * nonce it was bound to.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createAdminRoutes, type AdminConfig } from "#src/admin/routes.js";
import type { StateDb } from "#src/state/db.js";
import type { SessionReader } from "#src/admin/sessions.js";
import { makeTestDb } from "../helpers/state-db.js";
import { testToken } from "../helpers/admin-token.js";
import { resetBoardCacheForTests } from "#src/admin/board-cache.js";
import { resetBoardStreamForTests } from "#src/admin/board-stream.js";
import { OneTimeCodes } from "#src/admin/one-time-codes.js";
import { setRuntimeConfig, resetRuntimeConfigForTests, type LastLightConfig } from "#src/config/config.js";

const SECRET = "test-secret";
const PASSWORD = "hunter2";
const NONCE = "cli-state-0123456789abcdef";

let db: StateDb;

function makeApp(over: Partial<AdminConfig> = {}) {
  return createAdminRoutes(db, {} as unknown as SessionReader, {} as unknown as SessionReader, {
    stateDir: "/tmp",
    sessionsDir: "/tmp/sessions",
    adminPassword: PASSWORD,
    adminSecret: SECRET,
    ...over,
  } as AdminConfig);
}

type App = ReturnType<typeof makeApp>;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const post = (app: App, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

/** GET a stream and close it at once; only the status matters here. */
async function streamStatus(app: App, path: string): Promise<number> {
  const res = await app.fetch(new Request(`http://localhost${path}`));
  await res.body?.cancel();
  return res.status;
}

async function ticketFor(app: App, token: string): Promise<string> {
  const res = await post(app, "/stream-ticket", undefined, bearer(token));
  expect(res.status).toBe(200);
  return ((await res.json()) as { ticket: string }).ticket;
}

beforeEach(async () => {
  db = await makeTestDb();
  resetBoardCacheForTests();
  resetBoardStreamForTests();
  setRuntimeConfig({
    stateDir: "/tmp",
    managedRepos: [],
    botName: "last-light",
    botLogin: "last-light[bot]",
    holdLabel: "lastlight-ignore",
    models: {},
    variants: {},
    disabled: { workflows: [], crons: [], prompts: [], skills: [], agentContext: [] },
    autonomy: { repos: [], stages: {}, budget: {} },
  } as unknown as LastLightConfig);
});

afterEach(() => {
  resetRuntimeConfigForTests();
  resetBoardCacheForTests();
  resetBoardStreamForTests();
  vi.useRealTimers();
});

describe("a session token in the URL", () => {
  it("is not a credential, on a stream route or any other", async () => {
    const app = makeApp();
    const token = encodeURIComponent(testToken(SECRET, "password", undefined, { adminPassword: PASSWORD }));
    expect(await streamStatus(app, `/board/stream?token=${token}`)).toBe(401);
    expect((await app.fetch(new Request(`http://localhost/workflow-runs?token=${token}`))).status).toBe(401);
  });
});

describe("stream tickets", () => {
  const token = () => testToken(SECRET, "password", undefined, { adminPassword: PASSWORD });

  it("open one stream, once", async () => {
    const app = makeApp();
    const ticket = await ticketFor(app, token());
    expect(await streamStatus(app, `/board/stream?ticket=${ticket}`)).toBe(200);
    expect(await streamStatus(app, `/board/stream?ticket=${ticket}`)).toBe(401);
  });

  it("are refused off a stream route, and need a session to be issued", async () => {
    const app = makeApp();
    const ticket = await ticketFor(app, token());
    expect((await app.fetch(new Request(`http://localhost/workflow-runs?ticket=${ticket}`))).status).toBe(401);
    expect((await post(app, "/stream-ticket")).status).toBe(401);
  });

  it("expire after 60 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const app = makeApp();
    const ticket = await ticketFor(app, token());
    vi.setSystemTime(Date.now() + 61_000);
    expect(await streamStatus(app, `/board/stream?ticket=${ticket}`)).toBe(401);
  });

  it("die with the session they were issued for", async () => {
    const app = makeApp();
    const t = token();
    const ticket = await ticketFor(app, t);
    expect((await post(app, "/auth/revoke-all", undefined, bearer(t))).status).toBe(200);
    expect(await streamStatus(app, `/board/stream?ticket=${ticket}`)).toBe(401);
  });
});

describe("an open stream", () => {
  const token = () => testToken(SECRET, "password", undefined, { adminPassword: PASSWORD });

  /** Read the stream until it ends; resolves with what it carried. */
  async function drain(res: Response): Promise<string> {
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let out = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out;
      out += dec.decode(value);
    }
  }

  it("ends when every session is revoked", async () => {
    const app = makeApp();
    const t = token();
    const res = await app.fetch(new Request(`http://localhost/board/stream?ticket=${await ticketFor(app, t)}`));
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    // The handshake frame: the stream is live.
    expect((await reader.read()).done).toBe(false);
    reader.releaseLock();
    expect((await post(app, "/auth/revoke-all", undefined, bearer(t))).status).toBe(200);
    // The stream ends on its own — no client disconnect.
    await drain(res);
  });
});

describe("login-handoff codes", () => {
  const token = () => testToken(SECRET, "password", undefined, { adminPassword: PASSWORD });

  async function codeFor(app: App, t: string, nonce = NONCE): Promise<string> {
    const res = await post(app, "/auth/login-code", { nonce }, bearer(t));
    expect(res.status).toBe(200);
    return ((await res.json()) as { code: string }).code;
  }

  it("redeem once, for the token they carry, with the nonce they were bound to", async () => {
    const app = makeApp();
    const t = token();
    const code = await codeFor(app, t);
    const res = await post(app, "/auth/exchange", { code, nonce: NONCE });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { token: string }).token).toBe(t);
    expect((await post(app, "/auth/exchange", { code, nonce: NONCE })).status).toBe(400);
  });

  it("refuse another browser's nonce (a code planted by a crafted link), and are burnt by it", async () => {
    const app = makeApp();
    const code = await codeFor(app, token());
    expect((await post(app, "/auth/exchange", { code, nonce: "victim-nonce-0123456789" })).status).toBe(400);
    expect((await post(app, "/auth/exchange", { code, nonce: NONCE })).status).toBe(400);
  });

  it("expire after 60 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const app = makeApp();
    const code = await codeFor(app, token());
    vi.setSystemTime(Date.now() + 61_000);
    expect((await post(app, "/auth/exchange", { code, nonce: NONCE })).status).toBe(400);
  });

  it("need a session and a well-formed nonce to be issued", async () => {
    const app = makeApp();
    expect((await post(app, "/auth/login-code", { nonce: NONCE })).status).toBe(401);
    expect((await post(app, "/auth/login-code", { nonce: "short" }, bearer(token()))).status).toBe(400);
  });
});

describe("OAuth sign-in carries the dashboard's nonce", () => {
  it("refuses to start without one", async () => {
    const app = makeApp({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "acme",
    });
    expect((await app.fetch(new Request("http://localhost/oauth/github/authorize"))).status).toBe(400);
    const started = await app.fetch(new Request(`http://localhost/oauth/github/authorize?nonce=${NONCE}`));
    expect(started.status).toBe(302);
    expect(started.headers.get("set-cookie")).toContain(`lastlight_login_nonce=${NONCE}`);
  });

  it("fails the callback when the nonce cookie is gone", async () => {
    const app = makeApp({
      githubOAuthClientId: "GH_CLIENT",
      githubOAuthClientSecret: "GH_SECRET",
      githubOAuthRedirectUri: "http://localhost/callback",
      githubAllowedOrg: "*",
    });
    const res = await app.fetch(
      new Request("http://localhost/oauth/github/callback?code=abc&state=s1", {
        headers: { Cookie: "github_oauth_state=s1" },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/?error=oauth_state");
  });
});

describe("OneTimeCodes", () => {
  it("drops the oldest code past its cap", () => {
    const codes = new OneTimeCodes<number>(60_000, Date.now, 2);
    const a = codes.issue(1);
    const b = codes.issue(2);
    const c = codes.issue(3);
    expect([codes.take(a), codes.take(b), codes.take(c)]).toEqual([undefined, 2, 3]);
  });
});
