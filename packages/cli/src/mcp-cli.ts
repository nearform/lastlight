/**
 * `lastlight mcp list | login <server> [--paste] | logout <server>` — MCP
 * server connections on the instance, a thin admin-API client over
 * `/admin/api/mcp` (the dashboard's Config → Connections is the other client).
 *
 * The server owns everything: the OAuth flow, the token store, refresh. `login`
 * only asks it to start a sign-in, prints (and opens) the authorization URL,
 * then waits for the browser to come back to the instance's public callback by
 * polling `GET /admin/api/mcp`. `--paste` is for an authorization server that
 * only accepts loopback redirect URIs: the browser lands on a page that fails
 * to load, and the address bar is pasted back here.
 *
 * Its own module with injected seams, like `pr-cli.ts`: `cli.ts` runs `main()`
 * on import, so nothing in it can be unit-tested.
 */

import chalk from "chalk";
import { table } from "./cli-format.js";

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
  /** How long `login` waits for the browser to come back. Default 10 minutes (the server's sign-in TTL). */
  waitMs?: number;
  pollMs?: number;
}

export const MCP_USAGE = `Usage:
  lastlight mcp list                     Every MCP server the instance is configured with, and its sign-in state
  lastlight mcp login <server> [--paste] Sign the instance in to an OAuth MCP server (opens the browser)
  lastlight mcp logout <server>          Forget the instance's tokens for that server`;

export interface McpArgs {
  sub: "list" | "login" | "logout";
  server?: string;
  paste: boolean;
}

/** Parse `mcp …` argv (everything after `mcp`). Throws a usage error. */
export function parseMcpArgs(argv: string[]): McpArgs {
  const positional = argv.filter((a) => !a.startsWith("--"));
  const paste = argv.includes("--paste");
  const sub = positional[0] ?? "list";
  if (sub !== "list" && sub !== "login" && sub !== "logout") throw new Error(`Unknown mcp command "${sub}".\n${MCP_USAGE}`);
  const server = positional[1];
  if (sub !== "list" && !server) throw new Error(`lastlight mcp ${sub} needs a server name.\n${MCP_USAGE}`);
  if (server !== undefined && !/^[A-Za-z0-9_-]+$/.test(server)) throw new Error(`"${server}" is not an MCP server name.`);
  if (paste && sub !== "login") throw new Error("--paste applies to lastlight mcp login only.");
  return { sub, ...(server ? { server } : {}), paste };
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

async function login(server: string, paste: boolean, opts: McpOpts): Promise<number> {
  const res = await opts.apiRequest("POST", `/admin/api/mcp/${encodeURIComponent(server)}/login`, { paste });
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
  console.log(`Open this URL to sign the instance in to ${chalk.bold(server)}:\n\n  ${url}\n`);
  console.log(chalk.dim("Sign in with a service account: every run that uses this server acts as whoever signs in here."));
  opts.openBrowser?.(url);

  if (paste) {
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

export async function mcpCommand(argv: string[], opts: McpOpts): Promise<number> {
  if (argv[0] === "help" || argv.includes("--help")) {
    console.log(MCP_USAGE);
    return 0;
  }
  const args = parseMcpArgs(argv);
  if (args.sub === "list") return list(opts);
  if (args.sub === "login") return login(args.server!, args.paste, opts);
  return logout(args.server!, opts);
}
