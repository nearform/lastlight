/**
 * Persisted CLI config — `~/.lastlight/config.json`.
 *
 * Remembers every Last Light instance `lastlight login` has signed in to, keyed
 * by its normalised URL, and which one is current:
 *
 *   { "current": "https://ll.example.com",
 *     "servers": { "https://ll.example.com": { "token": "…", "savedAt": "…" } },
 *     "serverHome": "/home/lastlight/lastlight" }
 *
 * `login <url>` adds a server and makes it current, `use <server>` switches,
 * `logout [server]` forgets one. A server can be named by its URL, its host, or
 * any part of its host that only one remembered server has (`use drizby`).
 * The single-server file older CLIs wrote (`url` / `token` / `savedAt` at the
 * top level) reads as one remembered server, which is current; the next save
 * writes the shape above, still mirroring the current server's `url` / `token`
 * / `savedAt` at the top level so an older CLI keeps working. The file holds credentials, so it is written mode
 * 0600 inside a 0700 directory.
 *
 * `--url` / `LASTLIGHT_URL` pick a server for one command and bring its saved
 * token; `--token` / `LASTLIGHT_TOKEN` override the token — see
 * `resolveTarget()` — so CI/scripts can override without touching disk. A
 * token is only ever sent to the server it was issued by.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The current server's credentials, plus the host-local working directory. */
export interface CliConfig {
  /** Base URL of the Last Light instance, e.g. https://ll.example.com */
  url: string;
  /** Bearer token minted by the instance (30-day TTL, auto-renewed on use). */
  token: string;
  /** ISO timestamp the token was saved — informational. */
  savedAt: string;
  /**
   * Working directory for the host-local `lastlight server` lifecycle commands
   * (start/stop/restart/update). A full git checkout of the lastlight repo plus
   * the `instance/` overlay + the `docker-compose.override.yml` symlink — the
   * docker build context. Written by `lastlight server setup`. Distinct from
   * `url`/`token`, which target a *remote* instance over HTTP.
   */
  serverHome?: string;
}

/** One remembered server. */
export interface ServerEntry {
  token: string;
  savedAt: string;
}

/** The file as stored. */
interface StoredConfig {
  current?: string;
  servers: Record<string, ServerEntry>;
  serverHome?: string;
}

export const DEFAULT_URL = "http://localhost:8644";

/** Default working directory for `lastlight server` when nothing else is set. */
export function defaultServerHome(): string {
  return path.join(os.homedir(), "lastlight");
}

/** `~/.lastlight` — the CLI config directory. */
export function configDir(): string {
  return path.join(os.homedir(), ".lastlight");
}

/** `~/.lastlight/config.json` — the saved-credentials file. */
export function configPath(): string {
  return path.join(configDir(), "config.json");
}

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * `ll.example.com` → `https://ll.example.com`; trailing slashes go, a path is
 * kept (an instance may live under one). Throws on anything that isn't an
 * http(s) URL.
 */
export function normalizeServerUrl(input: string): string {
  const trimmed = input.trim();
  const url = new URL(HAS_SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Not an http(s) URL: ${input}`);
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function safeNormalize(input: unknown): string | undefined {
  if (typeof input !== "string" || !input.trim()) return undefined;
  try {
    return normalizeServerUrl(input);
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A config file's JSON, in either shape. Entries it cannot read are left out. */
export function parseStoredConfig(json: unknown): StoredConfig {
  const stored: StoredConfig = { servers: {} };
  if (!isObject(json)) return stored;
  if (typeof json.serverHome === "string") stored.serverHome = json.serverHome;
  if (isObject(json.servers)) {
    for (const [key, value] of Object.entries(json.servers)) {
      const url = safeNormalize(key);
      if (url && isObject(value) && typeof value.token === "string" && value.token) {
        stored.servers[url] = {
          token: value.token,
          savedAt: typeof value.savedAt === "string" ? value.savedAt : "",
        };
      }
    }
    const current = safeNormalize(json.current);
    if (current && stored.servers[current]) stored.current = current;
  } else {
    // The single-server shape older CLIs wrote: its server is current.
    const url = safeNormalize(json.url);
    if (url && typeof json.token === "string" && json.token) {
      stored.servers[url] = {
        token: json.token,
        savedAt: typeof json.savedAt === "string" ? json.savedAt : "",
      };
      stored.current = url;
    }
  }
  return stored;
}

function readStored(): StoredConfig {
  try {
    return parseStoredConfig(JSON.parse(fs.readFileSync(configPath(), "utf8")));
  } catch {
    return { servers: {} };
  }
}

/** Persist the config (mode 0600 / dir 0700), in the multi-server shape. */
function writeStored(stored: StoredConfig): void {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The current server is mirrored at the top level, in the shape older CLIs
  // read, so going back to one doesn't read as logged out. `servers` wins here.
  const cur = stored.current ? stored.servers[stored.current] : undefined;
  const legacy = cur ? { url: stored.current, token: cur.token, savedAt: cur.savedAt } : {};
  const body = { current: stored.current, servers: stored.servers, serverHome: stored.serverHome, ...legacy };
  fs.writeFileSync(configPath(), JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
  // mkdir/writeFile honour `mode` only on creation; enforce on existing files too.
  try {
    fs.chmodSync(configPath(), 0o600);
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best-effort — non-POSIX filesystems may reject chmod */
  }
}

function edit(change: (stored: StoredConfig) => void): StoredConfig {
  const stored = readStored();
  change(stored);
  writeStored(stored);
  return stored;
}

/**
 * Which server `input` names, given the remembered ones: a URL that normalises
 * to a remembered one is that one. Without a scheme, `input` may also be a
 * remembered server's host, or a part of its host only one of them has
 * (`drizby` for `https://lastlight.drizby.com`). Anything else is the URL as
 * given, not remembered. Throws when `input` is not a URL, or matches several.
 */
export function matchServer(
  remembered: readonly string[],
  input: string,
): { url: string; remembered: boolean } {
  const trimmed = input.trim();
  const normalized = safeNormalize(trimmed);
  if (normalized && remembered.includes(normalized)) return { url: normalized, remembered: true };
  if (!HAS_SCHEME.test(trimmed) && trimmed) {
    const bare = trimmed.replace(/\/+$/, "").toLowerCase();
    const parts = remembered.map((url) => {
      const u = new URL(url);
      return { url, host: u.host, address: `${u.host}${u.pathname}`.replace(/\/+$/, "") };
    });
    const tiers = [
      parts.filter((p) => p.host === bare || p.address === bare),
      parts.filter((p) => p.host.includes(bare)),
    ];
    for (const found of tiers) {
      if (found.length === 1) return { url: found[0]!.url, remembered: true };
      if (found.length > 1) {
        throw new Error(
          `"${input}" matches more than one server: ${found.map((p) => p.url).join(", ")} — use the full URL`,
        );
      }
    }
  }
  if (!normalized) throw new Error(`"${input}" is not a server URL`);
  return { url: normalized, remembered: false };
}

/** Load the CURRENT server's saved credentials, or null if there is none. */
export function loadConfig(): CliConfig | null {
  const stored = readStored();
  const entry = stored.current ? stored.servers[stored.current] : undefined;
  if (!stored.current || !entry) return null;
  return { url: stored.current, token: entry.token, savedAt: entry.savedAt, serverHome: stored.serverHome };
}

/**
 * Remember `{ url, token }` (stamping `savedAt`) and, unless `makeCurrent` is
 * false, make it the current server. Other servers and `serverHome` are kept.
 */
export function saveConfig(
  cfg: { url: string; token: string },
  options: { makeCurrent?: boolean } = {},
): ServerEntry & { url: string } {
  const url = normalizeServerUrl(cfg.url);
  const entry = { token: cfg.token, savedAt: new Date().toISOString() };
  edit((stored) => {
    stored.servers[url] = entry;
    if (options.makeCurrent ?? true) stored.current = url;
  });
  return { url, ...entry };
}

/** Every remembered server, and which one is current. */
export function listServers(): { current?: string; servers: Array<{ url: string; savedAt: string; current: boolean }> } {
  const stored = readStored();
  return {
    current: stored.current,
    servers: Object.entries(stored.servers).map(([url, e]) => ({
      url,
      savedAt: e.savedAt,
      current: url === stored.current,
    })),
  };
}

/**
 * The choices `lastlight use` offers when run with no server on a terminal:
 * every remembered server, the current one first-selected and marked. Pure, so
 * the picker's contents are testable without a TTY.
 */
export function serverPickerOptions(
  servers: Array<{ url: string; savedAt: string; current: boolean }>,
  describeAge: (iso: string) => string,
): { initialValue: string | undefined; options: Array<{ value: string; label: string; hint?: string }> } {
  return {
    initialValue: servers.find((s) => s.current)?.url,
    options: servers.map((s) => {
      const hint = [s.current ? "current" : "", s.savedAt ? `saved ${describeAge(s.savedAt)}` : ""].filter(Boolean).join(" · ");
      return { value: s.url, label: s.url, ...(hint ? { hint } : {}) };
    }),
  };
}

/** Make a remembered server current. Throws when `input` names none. */
export function useServer(input: string): string {
  const stored = readStored();
  const match = matchServer(Object.keys(stored.servers), input);
  if (!match.remembered) {
    const known = Object.keys(stored.servers);
    const shortName = !HAS_SCHEME.test(input.trim()) && !input.includes(".");
    throw new Error(
      shortName
        ? `No server you're signed in to matches "${input}"` +
            (known.length ? ` (signed in to: ${known.join(", ")})` : "") +
            ` — sign in with: lastlight login <url>`
        : `Not signed in to ${match.url} — run: lastlight login ${match.url}`,
    );
  }
  edit((s) => {
    s.current = match.url;
  });
  return match.url;
}

/**
 * Forget a server (default: the current one) and its token. Forgetting the
 * current one leaves none current. Returns the URL forgotten, or null when
 * there was nothing to forget.
 */
export function forgetServer(input?: string): string | null {
  const stored = readStored();
  const url = input === undefined
    ? stored.current
    : matchServer(Object.keys(stored.servers), input).url;
  if (!url || !stored.servers[url]) return null;
  edit((s) => {
    delete s.servers[url];
    if (s.current === url) s.current = undefined;
  });
  return url;
}

/** Persist the `serverHome` working directory, preserving credentials. */
export function saveServerHome(home: string): void {
  edit((s) => {
    s.serverHome = home;
  });
}

/**
 * Resolve the working directory for `lastlight server` lifecycle commands.
 * Precedence: explicit override (`--home`) → `LASTLIGHT_HOME` env → saved
 * `serverHome` → built-in default (`~/lastlight`).
 */
export function resolveServerHome(override?: string): string {
  return (
    override ||
    process.env.LASTLIGHT_HOME ||
    readStored().serverHome ||
    defaultServerHome()
  );
}

/**
 * Which precedence tier supplied the resolved server home. Lets callers warn
 * when the working dir came from a *saved* serverHome (not the flag/env or the
 * directory the user is standing in) — the common "it wrote somewhere else"
 * surprise.
 */
export function serverHomeSource(override?: string): "flag" | "env" | "saved" | "default" {
  if (override) return "flag";
  if (process.env.LASTLIGHT_HOME) return "env";
  if (readStored().serverHome) return "saved";
  return "default";
}

/**
 * Read a bearer token's expiry (unix seconds) WITHOUT verifying its signature —
 * the CLI lacks the server secret, it only needs the timestamp to decide when
 * to proactively refresh. Returns null if the token shape is unparseable.
 */
export function tokenExpiry(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

/** Whether a token is already past its expiry (unverified — see tokenExpiry). */
export function tokenIsExpired(token: string): boolean {
  const exp = tokenExpiry(token);
  return exp !== null && Math.floor(Date.now() / 1000) >= exp;
}

/**
 * Resolve the effective instance URL + token the CLI should use for a command.
 * URL: explicit override (`--url`) → `LASTLIGHT_URL` → the current server →
 * built-in default; a URL may name a remembered server by host or part of it.
 * Token: `--token` → `LASTLIGHT_TOKEN` → the token saved for THAT server —
 * never another server's. Throws when a URL is malformed or ambiguous.
 */
export function resolveTarget(override?: { url?: string; token?: string }): {
  url: string;
  token: string;
  /** Whether the URL is a remembered server. */
  remembered: boolean;
} {
  const stored = readStored();
  const raw = override?.url || process.env.LASTLIGHT_URL || stored.current || DEFAULT_URL;
  const { url, remembered } = matchServer(Object.keys(stored.servers), raw);
  const token = override?.token || process.env.LASTLIGHT_TOKEN || stored.servers[url]?.token || "";
  return { url, token, remembered };
}
