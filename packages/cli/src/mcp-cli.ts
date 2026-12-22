/**
 * `lastlight mcp list | login <server> [--paste | --public] | logout <server>`
 * — MCP server connections on the instance, a thin admin-API client over
 * `/admin/api/mcp` (the dashboard's Config → Connections is the other client).
 *
 * The server owns the OAuth flow, the token store and refresh. `login` asks it
 * to start a sign-in, prints (and opens) the authorization URL, and gets the
 * browser's redirect back to it one of three ways:
 *
 * - default (loopback): the CLI listens on `127.0.0.1:<ephemeral port>` and
 *   asks for the redirect `http://127.0.0.1:<port>/callback` (RFC 8252 — what
 *   a native client does, and the only redirect some authorization servers
 *   accept in dynamic client registration). It catches the browser's GET
 *   itself and posts that URL to `/login/complete`.
 * - `--paste`: the port-less `http://127.0.0.1/callback`, for a browser on
 *   another machine than the CLI. The page fails to load; its address is
 *   pasted back here.
 * - `--public`: the instance's own public callback, then polling
 *   `GET /admin/api/mcp` until the instance reports the result.
 *
 * Its own module with injected seams, like `pr-cli.ts`: `cli.ts` runs `main()`
 * on import, so nothing in it can be unit-tested.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { sanitizeDeep, stripControl } from "./terminal-safe.js";
import type { AddressInfo } from "node:net";
import chalk from "chalk";
import { table } from "./cli-format.js";
import { MAX_STRAY_CALLBACKS, sameState } from "./login-handoff.js";

export interface McpServerRow {
  name: string;
  transport: "stdio" | "http";
  url?: string;
  auth: "oauth" | "env" | "none";
  enabled: boolean;
  signedIn?: boolean;
  expiresAt?: string;
  refreshable?: boolean;
  signInPending?: boolean;
  lastError?: string;
}

export interface McpOpts {
  /** `--json` — print the server's answer verbatim. */
  json?: boolean;
  apiGet: (path: string) => Promise<any>;
  /** A request whose refusals (400/404/502) are answers to render, not crashes. */
  apiRequest: (method: "POST" | "DELETE", path: string, body?: unknown) => Promise<{ status: number; data: any }>;
  openBrowser?: (url: string) => void;
  /** Ask for the pasted redirect URL (`--paste`). */
  prompt?: (question: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  /** How long `--public` polls for the browser to come back. Default 10 minutes (the server's sign-in TTL). */
  waitMs?: number;
  pollMs?: number;
  /** How long the loopback listener waits for the browser's redirect. Default {@link LOOPBACK_WAIT_MS}. */
  loopbackWaitMs?: number;
}

/** How long the default (loopback) `login` waits for the browser's redirect. */
export const LOOPBACK_WAIT_MS = 5 * 60 * 1000;

export const MCP_USAGE = `Usage:
  lastlight mcp list                     Every MCP server the instance is configured with, and its sign-in state
  lastlight mcp login <server>           Sign the instance in to an OAuth MCP server (opens the browser; a local
                                         listener on 127.0.0.1 catches the redirect)
  lastlight mcp login <server> --paste   The browser is on another machine: paste the URL it lands on
  lastlight mcp login <server> --public  Redirect to the instance's own public callback instead
  lastlight mcp logout <server>          Forget the instance's tokens for that server`;

export interface McpArgs {
  sub: "list" | "login" | "logout";
  server?: string;
  paste: boolean;
  public: boolean;
}

/** Parse `mcp …` argv (everything after `mcp`). Throws a usage error. */
export function parseMcpArgs(argv: string[]): McpArgs {
  const positional = argv.filter((a) => !a.startsWith("--"));
  const paste = argv.includes("--paste");
  const pub = argv.includes("--public");
  const sub = positional[0] ?? "list";
  if (sub !== "list" && sub !== "login" && sub !== "logout") throw new Error(`Unknown mcp command "${sub}".\n${MCP_USAGE}`);
  const server = positional[1];
  if (sub !== "list" && !server) throw new Error(`lastlight mcp ${sub} needs a server name.\n${MCP_USAGE}`);
  if (server !== undefined && !/^[A-Za-z0-9_-]+$/.test(server)) throw new Error(`"${server}" is not an MCP server name.`);
  if (paste && sub !== "login") throw new Error("--paste applies to lastlight mcp login only.");
  if (pub && sub !== "login") throw new Error("--public applies to lastlight mcp login only.");
  if (paste && pub) throw new Error("--paste and --public are different sign-in routes; pass one.");
  return { sub, ...(server ? { server } : {}), paste, public: pub };
}

/** A local listener for the browser's redirect (the default `login`). */
export interface LoopbackListener {
  port: number;
  /** The redirect URI to ask the instance for: `http://127.0.0.1:<port>/callback`. */
  redirectUrl: string;
  /**
   * The `state` of the sign-in (from the authorization URL). Until it is set
   * every callback is refused; after, only one carrying it is taken.
   */
  expectState(state: string): void;
  /** How many callbacks were refused for a missing or wrong `state`. */
  readonly strayCallbacks: number;
  /**
   * The full URL of the first GET to `/callback` with the expected `state`, or
   * undefined after `timeoutMs` or once {@link MAX_STRAY_CALLBACKS} (or
   * `maxStray`) callbacks were refused. The browser's request is held open
   * until `answer` is called.
   */
  next(timeoutMs: number): Promise<string | undefined>;
  /** Answer the held browser request with a small page (never echoing the code). */
  answer(ok: boolean, message: string): void;
  /** Stop listening and drop every connection. Idempotent. */
  close(): Promise<void>;
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function page(title: string, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}</style>` +
    `</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
}

function send(res: ServerResponse, status: number, title: string, message: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    connection: "close",
  });
  res.end(page(title, message));
}

/**
 * Listen on `127.0.0.1`, on a port the OS assigns, for the authorization
 * server's redirect. Only the first GET to `/callback` whose `state` matches
 * {@link LoopbackListener.expectState} counts (compared in constant time); one
 * with a missing or wrong state is answered 400 and ignored, since any web
 * page in the browser can send GETs to 127.0.0.1. Any other path is 404 and a
 * later callback is refused, so a stray or replayed request can't replace the
 * one being completed.
 */
export async function listenForLoopbackRedirect(opts: { maxStray?: number } = {}): Promise<LoopbackListener> {
  const maxStray = opts.maxStray ?? MAX_STRAY_CALLBACKS;
  let expected: string | undefined;
  let stray = 0;
  let first: { url: string; res: ServerResponse } | undefined;
  let deliver: ((url: string | undefined) => void) | undefined;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || reqUrl.pathname !== "/callback") return send(res, 404, "Not found", "Nothing here.");
    if (first) return send(res, 409, "Already handled", "This sign-in already received its redirect. Check the terminal.");
    if (stray >= maxStray) return send(res, 409, "Already handled", "This sign-in gave up. Check the terminal.");
    if (expected === undefined || !sameState(reqUrl.searchParams.get("state"), expected)) {
      stray++;
      send(res, 400, "Not this sign-in", "This request does not belong to the sign-in in progress. You can close this tab.");
      if (stray >= maxStray) deliver?.(undefined);
      return;
    }
    first = { url: `http://127.0.0.1:${port}${req.url}`, res };
    deliver?.(first.url);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  let closed: Promise<void> | undefined;
  return {
    port,
    redirectUrl: `http://127.0.0.1:${port}/callback`,
    expectState(state) {
      expected = state;
    },
    get strayCallbacks() {
      return stray;
    },
    next(timeoutMs) {
      if (first) return Promise.resolve(first.url);
      if (stray >= maxStray) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          deliver = undefined;
          resolve(undefined);
        }, timeoutMs);
        deliver = (url) => {
          clearTimeout(timer);
          deliver = undefined;
          resolve(url);
        };
      });
    },
    answer(ok, message) {
      const res = first?.res;
      if (!res || res.headersSent) return;
      send(res, ok ? 200 : 400, ok ? "Signed in" : "Sign-in failed", message);
    },
    close() {
      closed ??= (async () => {
        const held = first?.res;
        if (held) {
          // A held browser request still gets an answer, flushed before its socket goes.
          if (!held.headersSent) send(held, 500, "Sign-in interrupted", "Check the terminal.");
          await responseFlushed(held);
        }
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      })();
      return closed;
    },
  };
}

/**
 * Resolves once an answered browser response has flushed — or at once if the
 * browser already dropped the connection (its `close` fired and won't fire
 * again: waiting on it hung cleanup after a completed sign-in), and never
 * later than `capMs`.
 */
export function responseFlushed(
  res: Pick<ServerResponse, "writableFinished" | "destroyed" | "closed" | "once">,
  capMs = 2_000,
): Promise<void> {
  if (res.writableFinished || res.destroyed || res.closed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(cap);
      resolve();
    };
    const cap = setTimeout(done, capMs);
    res.once("close", done).once("finish", done);
  });
}

function state(s: McpServerRow): string {
  if (!s.enabled) return chalk.dim("disabled");
  if (s.auth !== "oauth") return chalk.dim(s.auth === "env" ? "static secret" : "no auth");
  if (s.signedIn) return chalk.green("signed in");
  if (s.signInPending) return chalk.yellow("sign-in pending");
  return chalk.red("not signed in");
}

function expiry(s: McpServerRow): string {
  if (!s.expiresAt) return "";
  const at = Date.parse(s.expiresAt);
  const mins = Math.round((at - Date.now()) / 60_000);
  const when = mins <= 0 ? "expired" : mins < 120 ? `in ${mins}m` : `in ${Math.round(mins / 60)}h`;
  return s.refreshable ? `${when} (refreshes)` : when;
}

async function list(opts: McpOpts): Promise<number> {
  const data = (await opts.apiGet("/admin/api/mcp")) as { servers: McpServerRow[] };
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
    return 0;
  }
  if (data.servers.length === 0) {
    console.log(chalk.dim("No MCP servers are configured (pi.mcp.servers in the overlay config.yaml)."));
    return 0;
  }
  console.log(
    table(
      data.servers.map((s) => ({
        name: s.name,
        kind: s.transport === "http" ? (s.url ?? "http") : "stdio",
        auth: s.auth,
        state: state(s),
        expires: expiry(s),
      })),
      [
        { key: "name", header: "SERVER" },
        { key: "kind", header: "WHERE" },
        { key: "auth", header: "AUTH" },
        { key: "state", header: "STATE" },
        { key: "expires", header: "TOKEN EXPIRES" },
      ],
    ),
  );
  for (const s of data.servers) if (s.lastError) console.log(chalk.yellow(`${s.name}: ${s.lastError}`));
  return 0;
}

function refusal(res: { status: number; data: any }): number {
  console.error(chalk.red(res.data?.error ?? `The server answered ${res.status}.`));
  return 1;
}

type LoginRoute = "loopback" | "paste" | "public";

async function login(server: string, route: LoginRoute, opts: McpOpts): Promise<number> {
  if (route !== "loopback") return loginVia(server, route, undefined, opts);
  const listener = await listenForLoopbackRedirect();
  try {
    return await loginVia(server, route, listener, opts);
  } finally {
    await listener.close();
  }
}

async function loginVia(server: string, route: LoginRoute, listener: LoopbackListener | undefined, opts: McpOpts): Promise<number> {
  const body = listener ? { loopbackPort: listener.port } : { paste: route === "paste" };
  const res = await opts.apiRequest("POST", `/admin/api/mcp/${encodeURIComponent(server)}/login`, body);
  if (res.status !== 200) return refusal(res);
  if (opts.json && res.data.signedIn) {
    console.log(JSON.stringify(res.data, null, 2));
    return 0;
  }
  if (res.data.signedIn) {
    console.log(chalk.green(`Signed in to ${server} (the stored refresh token was still good).`));
    return 0;
  }
  const url = res.data.authorizationUrl as string;
  // An instance older than `loopbackPort` ignores it and answers with its
  // public callback: nothing would ever reach the listener, so wait there.
  if (listener && res.data.redirectUrl !== listener.redirectUrl) {
    console.log(chalk.dim("The instance does not support a loopback sign-in; it will receive the redirect itself."));
    route = "public";
  }
  if (route === "loopback") {
    // The listener takes only the redirect carrying this sign-in's `state`.
    let state: string | null = null;
    try {
      state = new URL(url).searchParams.get("state");
    } catch {
      /* refused below */
    }
    if (!state) {
      console.error(chalk.red(`The authorization URL for ${server} has no state to check the redirect against; try lastlight mcp login ${server} --paste.`));
      return 1;
    }
    listener!.expectState(state);
  }
  console.log(`Open this URL to sign the instance in to ${chalk.bold(server)}:\n\n  ${url}\n`);
  console.log(chalk.dim("Sign in with a service account: every run that uses this server acts as whoever signs in here."));
  opts.openBrowser?.(url);

  if (route === "loopback") return completeFromLoopback(server, listener!, opts);

  if (route === "paste") {
    if (!opts.prompt) throw new Error("--paste needs an interactive terminal.");
    console.log(chalk.dim("The browser will land on a page that does not load; copy its full address."));
    const pasted = (await opts.prompt("Paste the redirect URL: ")).trim();
    if (!pasted) {
      console.error(chalk.red("No URL pasted — sign-in cancelled."));
      return 1;
    }
    const done = await opts.apiRequest("POST", `/admin/api/mcp/${encodeURIComponent(server)}/login/complete`, { redirectUrl: pasted });
    if (done.status !== 200) return refusal(done);
    console.log(chalk.green(`Signed in to ${server}.`));
    return 0;
  }

  return pollForSignIn(server, opts);
}

/**
 * Wait for the browser's redirect on the listener, then hand the URL to the
 * instance. A refusal (`error=access_denied`) goes to the instance too, so it
 * is recorded as the server's last error and the pending sign-in is spent.
 */
async function completeFromLoopback(server: string, listener: LoopbackListener, opts: McpOpts): Promise<number> {
  const waitMs = opts.loopbackWaitMs ?? LOOPBACK_WAIT_MS;
  console.log(chalk.dim(`Waiting for the browser on ${listener.redirectUrl} (the browser must run on this machine; else use --paste)…`));
  const redirectUrl = await listener.next(waitMs);
  if (!redirectUrl && listener.strayCallbacks > 0 && listener.strayCallbacks >= MAX_STRAY_CALLBACKS) {
    console.error(chalk.red(`Gave up after ${listener.strayCallbacks} redirects that did not belong to this sign-in. Run lastlight mcp login ${server} again.`));
    return 1;
  }
  if (!redirectUrl) {
    console.error(
      chalk.red(`Timed out after ${Math.round(waitMs / 1000)}s waiting for the browser. Run lastlight mcp login ${server} again (or --paste if the browser is on another machine).`),
    );
    return 1;
  }
  // The redirect is the authorization server's: its error text is printed, so clean it.
  const rawRefused = new URL(redirectUrl).searchParams.get("error");
  const refused = rawRefused === null ? null : stripControl(rawRefused);
  const done = await opts.apiRequest("POST", `/admin/api/mcp/${encodeURIComponent(server)}/login/complete`, { redirectUrl });
  if (done.status === 200) {
    listener.answer(true, `Last Light is now signed in to the MCP server "${server}". You can close this tab.`);
    console.log(chalk.green(`Signed in to ${server}.`));
    return 0;
  }
  const why = done.data?.error ?? `The server answered ${done.status}.`;
  listener.answer(false, refused ? `The sign-in was refused (${refused}). Check the terminal.` : "The sign-in did not complete. Check the terminal.");
  console.error(chalk.red(refused ? `Sign-in to ${server} was refused (${refused}): ${why}` : `Sign-in to ${server} failed: ${why}`));
  return 1;
}

async function pollForSignIn(server: string, opts: McpOpts): Promise<number> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? 2000;
  const deadline = Date.now() + (opts.waitMs ?? 10 * 60 * 1000);
  console.log(chalk.dim("Waiting for the browser to come back…"));
  for (;;) {
    await sleep(pollMs);
    const data = (await opts.apiGet("/admin/api/mcp")) as { servers: McpServerRow[] };
    const row = data.servers.find((s) => s.name === server);
    if (row?.signedIn && !row.signInPending) {
      console.log(chalk.green(`Signed in to ${server}.`));
      return 0;
    }
    if (row && !row.signInPending && row.lastError) {
      console.error(chalk.red(`Sign-in to ${server} failed: ${row.lastError}`));
      return 1;
    }
    if (Date.now() > deadline) {
      console.error(chalk.red(`Timed out waiting for the sign-in to ${server}. Run lastlight mcp login ${server} again.`));
      return 1;
    }
  }
}

async function logout(server: string, opts: McpOpts): Promise<number> {
  const res = await opts.apiRequest("DELETE", `/admin/api/mcp/${encodeURIComponent(server)}/login`);
  if (res.status !== 200) return refusal(res);
  if (opts.json) console.log(JSON.stringify(res.data, null, 2));
  else console.log(res.data.removed ? `Signed out of ${server}.` : chalk.dim(`${server} was not signed in.`));
  return 0;
}

export async function mcpCommand(argv: string[], rawOpts: McpOpts): Promise<number> {
  // Everything the instance answers may be printed: clean it as it arrives.
  const opts: McpOpts = {
    ...rawOpts,
    apiGet: async (path) => sanitizeDeep(await rawOpts.apiGet(path)),
    apiRequest: async (...args: Parameters<McpOpts["apiRequest"]>) => sanitizeDeep(await rawOpts.apiRequest(...args)),
  };
  if (argv[0] === "help" || argv.includes("--help")) {
    console.log(MCP_USAGE);
    return 0;
  }
  const args = parseMcpArgs(argv);
  if (args.sub === "list") return list(opts);
  if (args.sub === "login") return login(args.server!, args.paste ? "paste" : args.public ? "public" : "loopback", opts);
  return logout(args.server!, opts);
}
