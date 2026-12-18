import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { McpOAuthState } from "@earendil-works/pi-mcp/oauth";

/**
 * The MCP OAuth token store: `$STATE_DIR/mcp-auth.json`, one entry per server,
 * keyed `"<name>|<url>"`, each entry pi-mcp's own {@link McpOAuthState}
 * (`clientInformation`, `tokens`, `tokensExpireAt`, `discovery`, and the
 * pending sign-in's `codeVerifier` / `oauthState`).
 *
 * Keyed on the URL as well as the name so that repointing a server at another
 * URL never hands the new server the old server's tokens: the old entry simply
 * stops matching.
 *
 * Holds refresh tokens, so: mode 0600, and every write is atomic (a temp file
 * in the same directory, renamed over the old one) — a crash mid-write leaves
 * the previous file whole rather than a truncated one that reads as "nobody is
 * signed in". Read on every access, never cached: the file is small, and a
 * second process (an operator's `cat`, a restore) is then never contradicted
 * by a stale copy in memory.
 */

export type McpAuthMap = Record<string, McpOAuthState>;

/** The store key of a server: its name and its URL. */
export function mcpAuthKey(name: string, url: string): string {
  return `${name}|${url}`;
}

export class McpAuthStore {
  constructor(readonly path: string) {}

  /** The store under a state dir. */
  static inStateDir(stateDir: string): McpAuthStore {
    return new McpAuthStore(join(stateDir, "mcp-auth.json"));
  }

  /** The whole map; a missing or unreadable file reads as empty. */
  load(): McpAuthMap {
    if (!existsSync(this.path)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as McpAuthMap) : {};
    } catch {
      return {};
    }
  }

  get(name: string, url: string): McpOAuthState | undefined {
    return this.load()[mcpAuthKey(name, url)];
  }

  put(name: string, url: string, state: McpOAuthState): void {
    const map = this.load();
    map[mcpAuthKey(name, url)] = state;
    this.write(map);
  }

  /** Remove a server's entry. Returns whether there was one. */
  delete(name: string, url: string): boolean {
    const map = this.load();
    const key = mcpAuthKey(name, url);
    if (!(key in map)) return false;
    delete map[key];
    this.write(map);
    return true;
  }

  private write(map: McpAuthMap): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
    // `mode` applies only when the file is created, and the umask may narrow
    // it further — never widen. chmod makes 0600 exact either way.
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }
}
