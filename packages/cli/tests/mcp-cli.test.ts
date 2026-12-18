import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mcpCommand, parseMcpArgs, type McpOpts, type McpServerRow } from "../src/mcp-cli.js";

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
    expect(parseMcpArgs([])).toEqual({ sub: "list", paste: false });
    expect(parseMcpArgs(["login", "tracker"])).toEqual({ sub: "login", server: "tracker", paste: false });
    expect(parseMcpArgs(["login", "tracker", "--paste"])).toEqual({ sub: "login", server: "tracker", paste: true });
    expect(parseMcpArgs(["logout", "my-server_2"])).toEqual({ sub: "logout", server: "my-server_2", paste: false });
  });

  it("refuses a missing server, a bad name, an unknown subcommand and a stray --paste", () => {
    expect(() => parseMcpArgs(["login"])).toThrow(/needs a server name/);
    expect(() => parseMcpArgs(["logout", "../x"])).toThrow(/not an MCP server name/);
    expect(() => parseMcpArgs(["connect", "x"])).toThrow(/Unknown mcp command/);
    expect(() => parseMcpArgs(["logout", "x", "--paste"])).toThrow(/--paste applies to lastlight mcp login only/);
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

  it("login prints + opens the authorization URL, then polls until the instance is signed in", async () => {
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
    expect(await mcpCommand(["login", "tracker"], o)).toBe(0);
    expect(o.apiRequest).toHaveBeenCalledWith("POST", "/admin/api/mcp/tracker/login", { paste: false });
    expect(opened).toEqual(["https://auth.example.com/authorize?x=1"]);
    expect(logs.join("\n")).toContain("https://auth.example.com/authorize?x=1");
    expect(polls).toBe(3);
    expect(logs.join("\n")).toMatch(/Signed in to tracker/);
  });

  it("login stops on a failed sign-in the server recorded", async () => {
    const o = opts({
      apiRequest: vi.fn(async () => ({ status: 200, data: { signedIn: false, authorizationUrl: "https://a/x", redirectUrl: "r" } })),
      apiGet: vi.fn(async () => ({ servers: [row({ lastError: "authorization was refused (access_denied)" })] })),
    });
    expect(await mcpCommand(["login", "tracker"], o)).toBe(1);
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
