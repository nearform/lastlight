/**
 * The dashboard's session handling (`lib/session-auth.ts`): no session token
 * in any URL, OAuth codes redeemed with this tab's nonce, background refresh
 * on a fake clock, and the MCP sign-in URL check.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOGIN_NONCE_KEY,
  REFRESH_CHECK_INTERVAL_MS,
  REFRESH_WHEN_UNDER_SECONDS,
  cliCallbackUrl,
  isCliLoopbackCallback,
  redeemLoginCode,
  refreshSession,
  safeAuthorizationUrl,
  startOAuthUrl,
  startSessionKeeper,
  streamUrl,
  type KeeperDeps,
} from "../src/lib/session-auth";

const NOW = 1_800_000_000;
const tokenFor = (exp: number, method?: string) =>
  `${btoa(JSON.stringify({ exp, ...(method ? { method } : {}) })).replace(/=+$/, "")}.sig`;

function memoryStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

function recordingFetch(answer: (url: string, init?: RequestInit) => Response) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return answer(url, init);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("stream URLs", () => {
  it("carry a one-time ticket and never the session token", async () => {
    const token = tokenFor(NOW + 3600);
    const f = recordingFetch(() => json({ ticket: "tkt-1" }));
    const url = await streamUrl("/admin/api/board/stream", new URLSearchParams({ since: "3" }), {
      getToken: () => token,
      fetch: f.impl,
    });
    expect(url).toBe("/admin/api/board/stream?since=3&ticket=tkt-1");
    expect(url).not.toContain(token);
    expect(new URL(url, "http://x").searchParams.has("token")).toBe(false);
    // The ticket request sends the token as a header, not in its URL.
    expect(f.calls[0]!.url).toBe("/admin/api/stream-ticket");
    expect((f.calls[0]!.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
  });

  it("open with no ticket when no session is held (auth off)", async () => {
    const f = recordingFetch(() => json({}));
    expect(await streamUrl("/admin/api/board/stream", new URLSearchParams(), { getToken: () => null, fetch: f.impl })).toBe(
      "/admin/api/board/stream",
    );
    expect(f.calls).toEqual([]);
  });

  it("throw when the ticket is refused, so the hook retries", async () => {
    const f = recordingFetch(() => json({}, 401));
    await expect(
      streamUrl("/s/stream", new URLSearchParams(), { getToken: () => tokenFor(NOW + 60), fetch: f.impl }),
    ).rejects.toThrow();
  });
});

describe("no session token in any dashboard URL", () => {
  // A source scan is the guard here because the URLs are built inside React
  // hooks and components the node-only test setup cannot render.
  const sources = import.meta.glob<string>("../src/**/*.{ts,tsx}", { eager: true, query: "?raw", import: "default" });

  it("no source puts a `token` query parameter on a URL", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    const offenders = Object.entries(sources)
      .filter(([, src]) => /[?&]token=\$\{|\.set\(\s*["']token["']|searchParams\.append\(\s*["']token["']/.test(src))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });
});

describe("OAuth sign-in", () => {
  it("remembers a nonce and sends it to authorize", () => {
    const store = memoryStore();
    const url = startOAuthUrl("github", store, "nonce-abcdefghijklmnop");
    expect(url).toBe("/admin/api/oauth/github/authorize?nonce=nonce-abcdefghijklmnop");
    expect(store.getItem(LOGIN_NONCE_KEY)).toBe("nonce-abcdefghijklmnop");
  });

  it("redeems the login code with this tab's nonce, once", async () => {
    const store = memoryStore();
    startOAuthUrl("slack", store, "nonce-abcdefghijklmnop");
    const f = recordingFetch(() => json({ token: "tok" }));
    expect(await redeemLoginCode("code-1", store, f.impl)).toBe("tok");
    expect(JSON.parse(String(f.calls[0]!.init?.body))).toEqual({ code: "code-1", nonce: "nonce-abcdefghijklmnop" });
    expect(store.getItem(LOGIN_NONCE_KEY)).toBeNull();
  });

  it("refuses a code this tab never asked for (no nonce stored)", async () => {
    const f = recordingFetch(() => json({ token: "attacker" }));
    expect(await redeemLoginCode("planted", memoryStore(), f.impl)).toBeNull();
    expect(f.calls).toEqual([]);
  });

  it("hands the CLI a code, never a token", () => {
    const url = new URL(cliCallbackUrl("http://127.0.0.1:5555/callback", "code-9", "state-9"));
    expect(Object.fromEntries(url.searchParams)).toEqual({ code: "code-9", state: "state-9" });
  });
});

describe("session refresh", () => {
  afterEach(() => vi.useRealTimers());

  it("renews only once under 6 h remain", async () => {
    let token = tokenFor(NOW + REFRESH_WHEN_UNDER_SECONDS + 60);
    const f = recordingFetch(() => json({ token: "renewed" }));
    const deps = { getToken: () => token, setToken: (t: string) => void (token = t), fetch: f.impl, nowSeconds: () => NOW };
    expect(await refreshSession(deps)).toEqual({ kind: "fresh" });
    expect(f.calls).toEqual([]);
    token = tokenFor(NOW + REFRESH_WHEN_UNDER_SECONDS - 60);
    expect(await refreshSession(deps)).toEqual({ kind: "refreshed", token: "renewed" });
    expect(token).toBe("renewed");
  });

  it("keeps the session on a 5xx or offline", async () => {
    const token = tokenFor(NOW + 60);
    const down = recordingFetch(() => json({}, 503));
    expect(await refreshSession({ getToken: () => token, setToken: () => {}, fetch: down.impl, nowSeconds: () => NOW })).toEqual({
      kind: "unavailable",
    });
  });

  it("checks on a timer and on focus, renews as the clock runs, and ends the session on a refusal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    let token = tokenFor(NOW + 12 * 3600, "github");
    let refuse = false;
    const f = recordingFetch(() => {
      if (refuse) return json({ reloginRequired: true }, 401);
      return json({ token: tokenFor(Math.floor(Date.now() / 1000) + 12 * 3600, "github") });
    });
    let focus: (() => void) | undefined;
    const refused = vi.fn();
    const deps: KeeperDeps = {
      getToken: () => token,
      setToken: (t) => void (token = t),
      fetch: f.impl,
      nowSeconds: () => Math.floor(Date.now() / 1000),
      onRefused: refused,
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
      onFocus: (fn) => {
        focus = fn;
        return () => (focus = undefined);
      },
    };
    startSessionKeeper(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toHaveLength(0); // 12 h left: nothing to do

    // Six hours on (the interval keeps checking), the token is due and renewed.
    await vi.advanceTimersByTimeAsync(6 * 3600 * 1000 + REFRESH_CHECK_INTERVAL_MS);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe("/admin/api/token/refresh");

    // A laptop asleep for 7 h wakes: the focus check renews at once.
    vi.setSystemTime(Date.now() + 7 * 3600 * 1000);
    refuse = true;
    focus!();
    await vi.advanceTimersByTimeAsync(0);
    expect(refused).toHaveBeenCalledWith("github");
    expect(focus).toBeUndefined(); // the keeper stopped itself

    await vi.advanceTimersByTimeAsync(24 * 3600 * 1000);
    expect(refused).toHaveBeenCalledTimes(1);
  });
});

describe("MCP authorization URLs", () => {
  it.each([
    ["https://auth.example.com/authorize?x=1", "https://auth.example.com/authorize?x=1"],
    ["http://127.0.0.1:8080/authorize", "http://127.0.0.1:8080/authorize"],
    ["http://localhost/authorize", "http://localhost/authorize"],
    ["http://auth.example.com/authorize", null],
    ["javascript:alert(document.domain)", null],
    ["data:text/html,<script>1</script>", null],
    ["not a url", null],
  ])("%s → %s", (raw, want) => {
    expect(safeAuthorizationUrl(raw)).toBe(want);
  });
});

describe("isCliLoopbackCallback", () => {
  it.each([
    ["http://127.0.0.1:5555/callback", true],
    ["http://localhost:5555/callback", true],
    ["http://127.0.0.1/callback", false],
    ["http://127.0.0.1:5555/other", false],
    ["http://127.0.0.1:5555/callback?next=x", false],
    ["http://127.0.0.1:5555/callback#x", false],
    ["http://user:pw@127.0.0.1:5555/callback", false],
    ["http://[::1]:5555/callback", false],
    ["https://127.0.0.1:5555/callback", false],
    ["http://127.0.0.1.evil.example:5555/callback", false],
    ["http://evil.example/callback", false],
    ["not a url", false],
  ])("%s → %s", (raw, want) => {
    expect(isCliLoopbackCallback(raw)).toBe(want);
  });
});
