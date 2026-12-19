import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { request } from "node:http";
import { EventEmitter } from "node:events";
import { listenForLoopbackRedirect, mcpCommand, responseFlushed, parseMcpArgs, type McpOpts, type McpServerRow } from "../src/mcp-cli.js";

/**
 * `lastlight mcp` — the client half of MCP OAuth sign-in. The server owns the
 * flow, the store and refresh; what the CLI owns is the argv it accepts, the
 * requests it sends, the wait for the browser, and rendering a refusal as a
 * refusal (exit 1).
 */

let logs: string[];
let errs: string[];

beforeEach(() => {
  logs = [];
  errs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errs.push(a.join(" ")));
});

afterEach(() => vi.restoreAllMocks());

const row = (over: Partial<McpServerRow> = {}): McpServerRow => ({
  name: "tracker",
  transport: "http",
  url: "https://mcp.example.com/mcp",
  auth: "oauth",
  enabled: true,
  signedIn: false,
  refreshable: false,
  signInPending: false,
  ...over,
});

function opts(over: Partial<McpOpts> = {}): McpOpts {
  return {
    apiGet: vi.fn(async () => ({ servers: [row()] })),
    apiRequest: vi.fn(async () => ({ status: 200, data: {} })),
    sleep: async () => {},
    ...over,
  };
}

describe("parseMcpArgs", () => {
  it("defaults to list, and takes login/logout with a server", () => {
    expect(parseMcpArgs([])).toEqual({ sub: "list", paste: false, public: false });
    expect(parseMcpArgs(["login", "tracker"])).toEqual({ sub: "login", server: "tracker", paste: false, public: false });
    expect(parseMcpArgs(["login", "tracker", "--paste"])).toEqual({ sub: "login", server: "tracker", paste: true, public: false });
    expect(parseMcpArgs(["login", "tracker", "--public"])).toEqual({ sub: "login", server: "tracker", paste: false, public: true });
    expect(parseMcpArgs(["logout", "my-server_2"])).toEqual({ sub: "logout", server: "my-server_2", paste: false, public: false });
  });

  it("refuses a missing server, a bad name, an unknown subcommand and a stray --paste", () => {
    expect(() => parseMcpArgs(["login"])).toThrow(/needs a server name/);
    expect(() => parseMcpArgs(["logout", "../x"])).toThrow(/not an MCP server name/);
    expect(() => parseMcpArgs(["connect", "x"])).toThrow(/Unknown mcp command/);
    expect(() => parseMcpArgs(["logout", "x", "--paste"])).toThrow(/--paste applies to lastlight mcp login only/);
    expect(() => parseMcpArgs(["list", "--public"])).toThrow(/--public applies to lastlight mcp login only/);
    expect(() => parseMcpArgs(["login", "x", "--paste", "--public"])).toThrow(/pass one/);
  });
});

describe("mcpCommand", () => {
  it("list renders every server and its last error", async () => {
    const o = opts({
      apiGet: vi.fn(async () => ({
        servers: [row({ lastError: "token refresh failed: invalid_grant" }), row({ name: "docs", auth: "env", signedIn: undefined })],
      })),
    });
    expect(await mcpCommand(["list"], o)).toBe(0);
    expect(o.apiGet).toHaveBeenCalledWith("/admin/api/mcp");
    const out = logs.join("\n");
    expect(out).toContain("tracker");
    expect(out).toContain("docs");
    expect(out).toContain("tracker: token refresh failed: invalid_grant");
  });

  it("login --public prints + opens the authorization URL, then polls until the instance is signed in", async () => {
    const opened: string[] = [];
    let polls = 0;
    const o = opts({
      apiRequest: vi.fn(async () => ({
        status: 200,
        data: { signedIn: false, authorizationUrl: "https://auth.example.com/authorize?x=1", redirectUrl: "https://ll/cb" },
      })),
      apiGet: vi.fn(async () => {
        polls++;
        return { servers: [polls < 3 ? row({ signInPending: true }) : row({ signedIn: true })] };
      }),
      openBrowser: (u) => opened.push(u),
    });
    expect(await mcpCommand(["login", "tracker", "--public"], o)).toBe(0);
    expect(o.apiRequest).toHaveBeenCalledWith("POST", "/admin/api/mcp/tracker/login", { paste: false });
    expect(opened).toEqual(["https://auth.example.com/authorize?x=1"]);
    expect(logs.join("\n")).toContain("https://auth.example.com/authorize?x=1");
    expect(polls).toBe(3);
    expect(logs.join("\n")).toMatch(/Signed in to tracker/);
  });

  it("login --public stops on a failed sign-in the server recorded", async () => {
    const o = opts({
      apiRequest: vi.fn(async () => ({ status: 200, data: { signedIn: false, authorizationUrl: "https://a/x", redirectUrl: "r" } })),
      apiGet: vi.fn(async () => ({ servers: [row({ lastError: "authorization was refused (access_denied)" })] })),
    });
    expect(await mcpCommand(["login", "tracker", "--public"], o)).toBe(1);
    expect(errs.join("\n")).toMatch(/access_denied/);
  });

  it("login --paste sends the pasted redirect URL to complete the sign-in", async () => {
    const calls: unknown[][] = [];
    const o = opts({
      apiRequest: vi.fn(async (...args: unknown[]) => {
        calls.push(args);
        return calls.length === 1
          ? { status: 200, data: { signedIn: false, authorizationUrl: "https://a/x", redirectUrl: "http://127.0.0.1/callback" } }
          : { status: 200, data: { signedIn: true } };
      }) as McpOpts["apiRequest"],
      prompt: async () => " http://127.0.0.1/callback?code=c&state=s \n",
    });
    expect(await mcpCommand(["login", "tracker", "--paste"], o)).toBe(0);
    expect(calls).toEqual([
      ["POST", "/admin/api/mcp/tracker/login", { paste: true }],
      ["POST", "/admin/api/mcp/tracker/login/complete", { redirectUrl: "http://127.0.0.1/callback?code=c&state=s" }],
    ]);
  });

  it("a refusal (404 / 400) is printed and exits 1", async () => {
    const o = opts({ apiRequest: vi.fn(async () => ({ status: 404, data: { error: 'No MCP server named "x" is configured.' } })) });
    expect(await mcpCommand(["login", "x"], o)).toBe(1);
    expect(errs.join("\n")).toContain('No MCP server named "x"');
    expect(await mcpCommand(["logout", "x"], o)).toBe(1);
  });

  it("logout DELETEs the server's login", async () => {
    const o = opts({ apiRequest: vi.fn(async () => ({ status: 200, data: { removed: true } })) });
    expect(await mcpCommand(["logout", "tracker"], o)).toBe(0);
    expect(o.apiRequest).toHaveBeenCalledWith("DELETE", "/admin/api/mcp/tracker/login");
    expect(logs.join("\n")).toMatch(/Signed out of tracker/);
  });
});

/**
 * The default `login`: the CLI's own listener on 127.0.0.1 catches the
 * browser's redirect. The test plays the browser — it GETs the callback URL
 * the authorization server would redirect to — against a real listener, with
 * the admin API mocked.
 */
describe("mcpCommand login — the loopback listener (default)", () => {
  type Call = [method: string, path: string, body?: any];
  type Answer = { status: number; data: any };

  /** An admin API that starts a loopback sign-in for the port it was given, then answers `/login/complete` with `complete`. */
  function loopbackApi(complete: (redirectUrl: string) => Answer | Promise<Answer>) {
    const calls: Call[] = [];
    let port = 0;
    const apiRequest = vi.fn(async (method: string, path: string, body?: any) => {
      calls.push([method, path, body]);
      if (path.endsWith("/login")) {
        port = body.loopbackPort;
        return {
          status: 200,
          data: {
            signedIn: false,
            authorizationUrl: "https://auth.example.com/authorize?state=s1",
            redirectUrl: `http://127.0.0.1:${port}/callback`,
          },
        };
      }
      return complete(body.redirectUrl);
    }) as McpOpts["apiRequest"];
    return { calls, apiRequest, port: () => port };
  }

  /** Whether anything still listens on `port`. */
  const listening = (port: number) =>
    fetch(`http://127.0.0.1:${port}/callback`).then(
      () => true,
      () => false,
    );

  it("catches the browser's redirect, posts its full URL to /login/complete, answers the browser and closes", async () => {
    let browser: Promise<Response> | undefined;
    let secondCallback: Response | undefined;
    let otherPath: Response | undefined;
    const api = loopbackApi(async () => {
      // The browser's request is still held: a second callback is refused, not taken.
      secondCallback = await fetch(`http://127.0.0.1:${api.port()}/callback?code=other&state=s1`);
      return { status: 200, data: { signedIn: true } };
    });
    const opened: string[] = [];
    const o = opts({
      apiRequest: api.apiRequest,
      openBrowser: (u) => {
        opened.push(u);
        browser = (async () => {
          otherPath = await fetch(`http://127.0.0.1:${api.port()}/favicon.ico`);
          return fetch(`http://127.0.0.1:${api.port()}/callback?code=the-auth-code-123&state=s1`);
        })();
      },
    });

    expect(await mcpCommand(["login", "tracker"], o)).toBe(0);

    const port = api.port();
    expect(port).toBeGreaterThanOrEqual(1024);
    expect(opened).toEqual(["https://auth.example.com/authorize?state=s1"]);
    expect(api.calls).toEqual([
      ["POST", "/admin/api/mcp/tracker/login", { loopbackPort: port }],
      ["POST", "/admin/api/mcp/tracker/login/complete", { redirectUrl: `http://127.0.0.1:${port}/callback?code=the-auth-code-123&state=s1` }],
    ]);
    expect(otherPath!.status).toBe(404);
    expect(secondCallback!.status).toBe(409);
    const page = await browser!;
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toMatch(/You can close this tab/);
    expect(html).not.toContain("the-auth-code-123");
    expect(logs.join("\n")).toMatch(/Signed in to tracker/);
    expect(await listening(port)).toBe(false);
  });

  it("ignores a callback whose state is not the authorization URL's, and completes the real one", async () => {
    let stray: Response | undefined;
    let browser: Promise<Response> | undefined;
    const api = loopbackApi(() => ({ status: 200, data: { signedIn: true } }));
    const o = opts({
      apiRequest: api.apiRequest,
      openBrowser: () => {
        browser = (async () => {
          stray = await fetch(`http://127.0.0.1:${api.port()}/callback?code=planted&state=other`);
          return fetch(`http://127.0.0.1:${api.port()}/callback?code=real&state=s1`);
        })();
      },
    });

    expect(await mcpCommand(["login", "tracker"], o)).toBe(0);

    expect(stray!.status).toBe(400);
    expect((await browser!).status).toBe(200);
    expect(api.calls.slice(1)).toEqual([
      ["POST", "/admin/api/mcp/tracker/login/complete", { redirectUrl: `http://127.0.0.1:${api.port()}/callback?code=real&state=s1` }],
    ]);
  });

  it("refuses to wait on the loopback when the authorization URL carries no state", async () => {
    let port = 0;
    const o = opts({
      apiRequest: vi.fn(async (_m: string, _p: string, body?: any) => {
        port = body.loopbackPort;
        return {
          status: 200,
          data: { signedIn: false, authorizationUrl: "https://a/x", redirectUrl: `http://127.0.0.1:${port}/callback` },
        };
      }) as McpOpts["apiRequest"],
    });
    expect(await mcpCommand(["login", "tracker"], o)).toBe(1);
    expect(errs.join("\n")).toMatch(/no state/);
    expect(await listening(port)).toBe(false);
  });

  it("an error= redirect (access_denied) still completes server-side, so it is recorded, and is reported", async () => {
    let browser: Promise<Response> | undefined;
    const api = loopbackApi(() => ({ status: 400, data: { error: "That redirect URL does not complete the sign-in (access_denied)." } }));
    const o = opts({
      apiRequest: api.apiRequest,
      openBrowser: () => {
        browser = fetch(`http://127.0.0.1:${api.port()}/callback?error=access_denied&state=s1`);
      },
    });

    expect(await mcpCommand(["login", "tracker"], o)).toBe(1);

    expect(api.calls[1]).toEqual([
      "POST",
      "/admin/api/mcp/tracker/login/complete",
      { redirectUrl: `http://127.0.0.1:${api.port()}/callback?error=access_denied&state=s1` },
    ]);
    expect(errs.join("\n")).toMatch(/Sign-in to tracker was refused \(access_denied\)/);
    const page = await browser!;
    expect(page.status).toBe(400);
    expect(await page.text()).toMatch(/Sign-in failed/);
    expect(await listening(api.port())).toBe(false);
  });

  it("prints an error= value and the instance's answer with their control characters removed", async () => {
    const api = loopbackApi(() => ({ status: 400, data: { error: "no\x1b[2J good\x9b31m" } }));
    const evil = encodeURIComponent("denied\x1b]0;evil\x07\x1b]52;c;eA==\x07");
    const o = opts({
      apiRequest: api.apiRequest,
      openBrowser: () => {
        void fetch(`http://127.0.0.1:${api.port()}/callback?error=${evil}&state=s1`).catch(() => {});
      },
    });
    expect(await mcpCommand(["login", "tracker"], o)).toBe(1);
    const text = errs.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    expect(text).toContain("was refused (denied): no good");
    expect(text).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it("times out with a clear message when the browser never comes back, completing nothing", async () => {
    const api = loopbackApi(() => {
      throw new Error("nothing to complete");
    });
    const o = opts({ apiRequest: api.apiRequest, loopbackWaitMs: 50 });

    expect(await mcpCommand(["login", "tracker"], o)).toBe(1);

    expect(api.calls).toHaveLength(1);
    expect(errs.join("\n")).toMatch(/Timed out .* waiting for the browser.*--paste/);
    expect(await listening(api.port())).toBe(false);
  });

  it("skips the browser when the instance is still signed in (the refresh token was good), and closes the listener", async () => {
    let port = 0;
    const opened: string[] = [];
    const o = opts({
      apiRequest: vi.fn(async (_m: string, _p: string, body?: any) => {
        port = body.loopbackPort;
        return { status: 200, data: { signedIn: true } };
      }) as McpOpts["apiRequest"],
      openBrowser: (u) => opened.push(u),
    });

    expect(await mcpCommand(["login", "tracker"], o)).toBe(0);

    expect(opened).toEqual([]);
    expect(logs.join("\n")).toMatch(/refresh token was still good/);
    expect(await listening(port)).toBe(false);
  });

  it("a refused start closes the listener", async () => {
    let port = 0;
    const o = opts({
      apiRequest: vi.fn(async (_m: string, _p: string, body?: any) => {
        port = body.loopbackPort;
        return { status: 400, data: { error: 'MCP server "x" does not use OAuth.' } };
      }) as McpOpts["apiRequest"],
    });
    expect(await mcpCommand(["login", "x"], o)).toBe(1);
    expect(errs.join("\n")).toMatch(/does not use OAuth/);
    expect(await listening(port)).toBe(false);
  });

  it("falls back to waiting on the instance when it answers with its public callback (an instance without loopbackPort)", async () => {
    let polls = 0;
    const o = opts({
      apiRequest: vi.fn(async () => ({
        status: 200,
        data: { signedIn: false, authorizationUrl: "https://a/x", redirectUrl: "https://ll.example.com/oauth/mcp/callback" },
      })),
      apiGet: vi.fn(async () => {
        polls++;
        return { servers: [polls < 2 ? row({ signInPending: true }) : row({ signedIn: true })] };
      }),
    });
    expect(await mcpCommand(["login", "tracker"], o)).toBe(0);
    expect(polls).toBe(2);
    expect(logs.join("\n")).toMatch(/does not support a loopback sign-in/);
  });
});

describe("listenForLoopbackRedirect", () => {
  it("closes promptly when the browser dropped its connection while the sign-in completed", async () => {
    const listener = await listenForLoopbackRedirect();
    listener.expectState("s");
    // The browser's redirect arrives and is held open…
    const browser = request(`${listener.redirectUrl}?code=c&state=s`);
    browser.on("error", () => {});
    browser.end();
    expect(await listener.next(5_000)).toContain("code=c");
    // …then the browser goes away before it is answered (tab closed).
    browser.destroy();
    // Let the listener see the socket close, so its `close` has already fired.
    await new Promise((r) => setTimeout(r, 200));
    // The flow answers the browser once the sign-in completed, then cleans up.
    listener.answer(true, "Signed in.");
    const started = Date.now();
    await listener.close();
    // Without the fix this waited forever for a `close` that had already fired.
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

describe("listenForLoopbackRedirect — state check", () => {
  it("answers 400 to a callback before the state is known or with another state, and takes the matching one", async () => {
    const listener = await listenForLoopbackRedirect();
    try {
      expect(listener.redirectUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      expect((await fetch(`${listener.redirectUrl}?code=a&state=s1`)).status).toBe(400);
      listener.expectState("s1");
      expect((await fetch(`${listener.redirectUrl}?code=b&state=s2`)).status).toBe(400);
      expect((await fetch(`${listener.redirectUrl}?code=c`)).status).toBe(400);
      const browser = fetch(`${listener.redirectUrl}?code=d&state=s1`);
      expect(await listener.next(60_000)).toBe(`${listener.redirectUrl}?code=d&state=s1`);
      listener.answer(true, "Signed in.");
      expect((await browser).status).toBe(200);
    } finally {
      await listener.close();
    }
  });

  it("stops waiting after too many callbacks with the wrong state", async () => {
    const listener = await listenForLoopbackRedirect({ maxStray: 2 });
    try {
      listener.expectState("s1");
      const waiting = listener.next(60_000);
      await fetch(`${listener.redirectUrl}?code=a&state=x`);
      await fetch(`${listener.redirectUrl}?code=b&state=y`);
      expect(await waiting).toBeUndefined();
      expect(listener.strayCallbacks).toBe(2);
    } finally {
      await listener.close();
    }
  });
});

describe("responseFlushed", () => {
  const fake = (state: { writableFinished: boolean; destroyed: boolean; closed: boolean }) =>
    Object.assign(new EventEmitter(), state) as unknown as Parameters<typeof responseFlushed>[0];

  it("resolves at once when the browser already dropped the connection mid-flush (close fired, finish never will)", async () => {
    // The race: the answer is still flushing when the socket closes, so
    // `close` has fired before cleanup starts waiting for it.
    await expect(responseFlushed(fake({ writableFinished: false, destroyed: true, closed: true }), 60_000)).resolves.toBeUndefined();
  });

  it("waits for finish (or close) on a live response", async () => {
    const res = fake({ writableFinished: false, destroyed: false, closed: false });
    let settled = false;
    const p = responseFlushed(res, 60_000).then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    (res as unknown as EventEmitter).emit("finish");
    await p;
    expect(settled).toBe(true);
  });

  it("never waits past its cap", async () => {
    await expect(responseFlushed(fake({ writableFinished: false, destroyed: false, closed: false }), 20)).resolves.toBeUndefined();
  });
});
