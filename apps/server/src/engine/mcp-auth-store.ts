import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { McpOAuthState } from "@earendil-works/pi-mcp/oauth";
import type { PiMcpOAuthConfig } from "lastlight-shared/pi-config";

/**
 * The MCP OAuth token store: `$STATE_DIR/mcp-auth.json`, one entry per server,
 * keyed `"<name>|<url>"`, each entry pi-mcp's own {@link McpOAuthState}
 * (`clientInformation`, `tokens`, `tokensExpireAt`, `discovery`, and the
 * pending sign-in's `codeVerifier` / `oauthState`).
 *
 * Keyed on the URL as well as the name so that repointing a server at another
 * URL never hands the new server the old server's tokens: the old entry simply
 * stops matching. Likewise the grant-shaping part of the `oauth` block (`scope`,
 * `clientId`, `authServerMetadataUrl`): when any is set, its hash is a third
 * key part ({@link mcpOAuthFingerprint}), so narrowing the scope or changing the
 * client leaves the server signed out rather than carrying the old grant (and
 * its refresh token) forward. A block with none of them keeps the two-part key.
 *
 * Holds refresh tokens, so: mode 0600, and every write is atomic (a temp file
 * in the same directory, renamed over the old one) — a crash mid-write leaves
 * the previous file whole rather than a truncated one that reads as "nobody is
 * signed in". Read on every access, never cached: the file is small, and a
 * second process (an operator's `cat`, a restore) is then never contradicted
 * by a stale copy in memory.
 */

export type McpAuthMap = Record<string, McpOAuthState>;

/**
 * The hash of the `oauth` settings a stored grant was made under, or undefined
 * when none of them is set. Only fields that shape the grant: `clientName` is
 * a label, and `clientSecret` is a `${VAR}` reference to the same client.
 */
export function mcpOAuthFingerprint(oauth: PiMcpOAuthConfig | undefined): string | undefined {
  const parts = {
    scope: oauth?.scope?.trim() || undefined,
    clientId: oauth?.clientId || undefined,
    authServerMetadataUrl: oauth?.authServerMetadataUrl || undefined,
  };
  if (!parts.scope && !parts.clientId && !parts.authServerMetadataUrl) return undefined;
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

/** The store key of a server: its name, its URL and, when set, its oauth fingerprint. */
export function mcpAuthKey(name: string, url: string, fingerprint?: string): string {
  return fingerprint ? `${name}|${url}|${fingerprint}` : `${name}|${url}`;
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

  get(name: string, url: string, fingerprint?: string): McpOAuthState | undefined {
    const map = this.load();
    const key = mcpAuthKey(name, url, fingerprint);
    return Object.hasOwn(map, key) ? map[key] : undefined;
  }

  put(name: string, url: string, state: McpOAuthState, fingerprint?: string): void {
    const map = this.load();
    map[mcpAuthKey(name, url, fingerprint)] = state;
    this.write(map);
  }

  /**
   * Remove every entry of a server at `url`, whatever oauth block it was made
   * under (a grant left behind by an older block holds a refresh token too).
   * Returns whether there was one.
   */
  delete(name: string, url: string): boolean {
    const map = this.load();
    const base = mcpAuthKey(name, url);
    const keys = Object.keys(map).filter((k) => k === base || k.startsWith(`${base}|`));
    if (keys.length === 0) return false;
    for (const k of keys) delete map[k];
    this.write(map);
    return true;
  }

  /**
   * Remove every entry of `name` other than the one under `keep` (its current
   * URL and oauth fingerprint): a grant made under an older URL or oauth block
   * still holds a refresh token, and the change withdrew it. Returns how many
   * were removed.
   */
  pruneServer(name: string, keep: string): number {
    const map = this.load();
    const keys = Object.keys(map).filter((k) => k !== keep && (k === name || k.startsWith(`${name}|`)));
    if (keys.length === 0) return 0;
    for (const k of keys) delete map[k];
    this.write(map);
    return keys.length;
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
