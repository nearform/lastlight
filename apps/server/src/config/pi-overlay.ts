import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import type { SandboxBackend } from "lastlight-workflow-engine";
import { piEnvVarNames, piMcpHosts, type PiConfig, type PiConfigFiles } from "lastlight-shared/pi-config";
import { parseOperatorAllowHosts } from "../sandbox/egress-allowlist.js";

/**
 * The impure half of the operator's `pi:` block: reading the overlay's `pi/`
 * directory, and the refusals that need the backend. The parse itself is pure
 * and lives in `lastlight-shared/pi-config`.
 *
 * ```
 * instance/pi/settings.json         base for pi.settings
 * instance/pi/mcp.json              base for pi.mcp.servers ({ "mcpServers": {…} })
 * instance/pi/extensions/<name>.ts  an extension pi.extensions may name
 * instance/pi/extensions/<name>/index.ts
 * ```
 *
 * Operator-only: read from the overlay root alone, never through the asset
 * layers (`workflow-loader.ts`), so a repo's `.lastlight/` can never supply one.
 */

const EXTENSION_NAME_RE = /^[A-Za-z0-9_-]+$/;

export interface PiOverlayFiles {
  files: PiConfigFiles;
  /** Extension name → absolute host path (the `.ts` file, or the directory holding `index.ts`). */
  extensionFiles: Record<string, string>;
}

function readJson(path: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`Invalid config: ${label} could not be read (${err instanceof Error ? err.message : String(err)}).`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new Error(`Invalid config: ${label} is not valid JSON (${err instanceof Error ? err.message : String(err)}).`);
  }
}

/** Read `<overlay>/pi/`. No overlay, or no `pi/`, reads as nothing. */
export function readPiOverlayFiles(overlayDir: string | undefined): PiOverlayFiles {
  const out: PiOverlayFiles = { files: {}, extensionFiles: {} };
  if (!overlayDir) return out;
  const piDir = join(overlayDir, "pi");
  if (!existsSync(piDir) || !statSync(piDir).isDirectory()) return out;
  const settings = join(piDir, "settings.json");
  if (existsSync(settings)) out.files.settings = readJson(settings, "pi/settings.json");
  const mcp = join(piDir, "mcp.json");
  if (existsSync(mcp)) out.files.mcp = readJson(mcp, "pi/mcp.json");
  const extDir = join(piDir, "extensions");
  if (existsSync(extDir) && statSync(extDir).isDirectory()) {
    for (const entry of readdirSync(extDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".ts")) {
        const name = entry.name.slice(0, -3);
        if (EXTENSION_NAME_RE.test(name)) out.extensionFiles[name] = join(extDir, entry.name);
      } else if (entry.isDirectory() && EXTENSION_NAME_RE.test(entry.name) && existsSync(join(extDir, entry.name, "index.ts"))) {
        out.extensionFiles[entry.name] = join(extDir, entry.name);
      }
    }
  }
  out.files.extensionNames = Object.keys(out.extensionFiles);
  return out;
}

/**
 * The pi capabilities a backend can't honour, refused at load (exit 78):
 *
 * - a **stdio** MCP server on `gondolin` / `none`: the in-process agent would
 *   start it on the harness HOST, beside the App key and every run's state;
 * - **extensions** on `kubernetes`: the pod receives files only through the
 *   skill-bundle tar, which doesn't carry them yet.
 */
export function assertPiSupported(pi: PiConfig, backend: SandboxBackend): void {
  if (backend === "gondolin" || backend === "none") {
    const stdio = Object.entries(pi.mcp.servers).find(([, s]) => s.enabled !== false && s.command !== undefined);
    if (stdio) {
      throw new Error(
        `Invalid config: pi.mcp.servers.${stdio[0]} is a stdio server, which the ${backend} backend would start on the ` +
          `harness host: use an http server, or the docker / smol / kubernetes backend.`,
      );
    }
  }
  if (backend === "kubernetes" && pi.extensions.length > 0) {
    throw new Error(
      `Invalid config: pi.extensions is not supported on the kubernetes backend yet (the pod cannot receive ` +
        `extension files): remove ${pi.extensions.join(", ")}.`,
    );
  }
}

/** `localhost`, `127.0.0.1` (any `127.x`) and `[::1]`, as a URL's hostname spells them. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * The egress hosts the MCP servers need, validated like
 * `sandbox.egress.allowHosts` (no IPs, no internal or metadata names), each
 * error naming the server's key.
 *
 * A LOOPBACK URL (`localhost`, `127.0.0.1`, `[::1]`) is accepted and joins no
 * allowlist: it is a server on the harness host itself (a local dev server, the
 * e2e fakes), reachable from the in-process backends and never through the
 * egress firewall. Every other IP literal is still refused.
 */
export function piMcpEgressHosts(pi: PiConfig): string[] {
  const out: string[] = [];
  for (const { host, path } of piMcpHosts(pi)) {
    if (isLoopbackHost(host)) continue;
    for (const h of parseOperatorAllowHosts([host], path)) if (!out.includes(h)) out.push(h);
  }
  return out;
}

/** The `${VAR}` names the MCP servers reference that the harness env doesn't set. */
export function unsetPiEnvVars(pi: PiConfig, env: NodeJS.ProcessEnv): string[] {
  return piEnvVarNames(pi).filter((n) => !env[n]);
}
