import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import type { SandboxBackend } from "lastlight-workflow-engine";
import { isLoopbackHost, piEnvVarNames, piMcpHosts, templateVarRefs, type PiConfig, type PiConfigFiles } from "lastlight-shared/pi-config";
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

export { isLoopbackHost };

const isInProcess = (backend: SandboxBackend): boolean => backend === "gondolin" || backend === "none";

/**
 * The pi capabilities a backend can't honour, refused at load (exit 78):
 *
 * - a **stdio** MCP server on `gondolin` / `none`: the in-process agent would
 *   start it on the harness HOST, beside the App key and every run's state;
 * - a **loopback** HTTP server on `docker` / `smol` / `kubernetes`: there the
 *   MCP client runs in the sandbox, whose `localhost` is its own — shared with
 *   the repo's services and anything the agent starts — so the server's token
 *   would go to whatever listens there;
 * - a **non-443 port** on those backends: the egress firewall tunnels TLS on
 *   443 only, so the server would be unreachable;
 * - **extensions** on `kubernetes`: the pod receives files only through the
 *   skill-bundle tar, which doesn't carry them yet.
 */
export function assertPiSupported(pi: PiConfig, backend: SandboxBackend): void {
  if (!isInProcess(backend)) {
    for (const [name, s] of Object.entries(pi.mcp.servers)) {
      if (s.enabled === false || !s.url) continue;
      const url = new URL(s.url);
      if (isLoopbackHost(url.hostname)) {
        throw new Error(
          `Invalid config: pi.mcp.servers.${name}.url is a loopback URL, which on the ${backend} backend is the ` +
            `sandbox's own localhost (shared with the repo's services), not the harness host: the server's credentials ` +
            `would go to whatever listens there. Use a real hostname, or the gondolin / none backend.`,
        );
      }
      if (url.port !== "" && url.port !== "443") {
        throw new Error(
          `Invalid config: pi.mcp.servers.${name}.url uses port ${url.port}, but the ${backend} backend's egress ` +
            `firewall tunnels TLS on 443 only: serve it on https://…:443.`,
        );
      }
    }
  }
  if (isInProcess(backend)) {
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

/**
 * The egress hosts the MCP servers need, validated like
 * `sandbox.egress.allowHosts` (no IPs, no internal or metadata names), each
 * error naming the server's key.
 *
 * A LOOPBACK URL (`localhost`, `127.0.0.1`, `[::1]`) joins no allowlist: it is
 * a server on the harness host itself (a local dev server, the e2e fakes),
 * accepted only on the in-process backends (`assertPiSupported`). Every other
 * IP literal is still refused.
 *
 * On `gondolin` / `none` the hosts are validated but returned EMPTY: there the
 * MCP client runs in the harness process (pi's MCP extension, host-side), so
 * the VM never dials the server and its allowlist needn't open to it. Only the
 * container backends, where the client runs in the sandbox, add them.
 */
export function piMcpEgressHosts(pi: PiConfig, backend: SandboxBackend): string[] {
  const out: string[] = [];
  for (const { host, path } of piMcpHosts(pi)) {
    if (isLoopbackHost(host)) continue;
    for (const h of parseOperatorAllowHosts([host], path)) if (!out.includes(h)) out.push(h);
  }
  return isInProcess(backend) ? [] : out;
}

/** The `${VAR}` names the MCP servers reference that the harness env doesn't set. */
/**
 * The enabled stdio servers that are given secrets (a `${VAR}` in their `env`)
 * on a backend where they run inside the sandbox. Such a server is a child
 * process running as the agent's own UID, so its environment — the secret
 * included — is readable by the model's shell at `/proc/<pid>/environ`.
 * Allowed (it is common, and the operator's call) but warned about at boot.
 * In-process backends refuse stdio servers outright, so they never appear.
 */
export function stdioServersGivenSecrets(pi: PiConfig, backend: SandboxBackend): string[] {
  if (isInProcess(backend)) return [];
  return Object.entries(pi.mcp.servers)
    .filter(([, s]) => s.enabled !== false && s.command && Object.values(s.env ?? {}).some((v) => templateVarRefs(v).length > 0))
    .map(([name]) => name)
    .sort();
}

/**
 * The enabled MCP servers no `pi.workflows.<name>.mcp.servers` lists. Servers
 * are opt-in per workflow, so such a server reaches no agent turn — almost
 * certainly a missing `workflows` entry. Warned about at boot.
 */
export function unlistedPiServers(pi: PiConfig): string[] {
  const listed = new Set(Object.values(pi.workflows).flatMap((w) => w.mcp?.servers ?? []));
  return Object.entries(pi.mcp.servers)
    .filter(([name, s]) => s.enabled !== false && !listed.has(name))
    .map(([name]) => name)
    .sort();
}

export function unsetPiEnvVars(pi: PiConfig, env: NodeJS.ProcessEnv): string[] {
  return piEnvVarNames(pi).filter((n) => !env[n]);
}
