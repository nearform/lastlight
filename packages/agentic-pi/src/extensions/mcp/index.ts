/**
 * MCP servers from the harness's PiRunConfig, and nowhere else.
 *
 * pi's MCP extension does the protocol work; this module feeds it. Its
 * `loadConfig` returns no servers, so no `mcp.json` (agent dir or checkout) is
 * read; the servers are registered by an inline extension through
 * `pi.registerMcpServer()`. Their `${VAR}` values are resolved here from the
 * turn's env map and handed to a transport we build — pi's default transport
 * resolves from `process.env`, which concurrent in-process runs share
 * (lastlight #215).
 *
 * pi exposes no per-server state, so status is derived from what we can see:
 * the transport (a `tools/list` answer means connected, with that many tools),
 * the pending namespace pi declares for a codemode/deferred server (it rejects
 * with the failure), and pi's startup report through `ctx.ui.notify`.
 */

import {
  createMcpExtension,
  type ExtensionFactory,
  type McpTransportFactory,
} from "@earendil-works/pi-coding-agent";
import {
  type JsonRpcMessage,
  type McpTransport,
  mcpNamespace,
  StdioTransport,
  StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import { homedir } from "node:os";
import { resolve } from "node:path";

import { resolveTemplate, templateNames } from "../../pi-config.js";

export type McpServerState = "connected" | "failed" | "connecting";

export interface McpServerStatus {
  name: string;
  state: McpServerState;
  tools: number;
  error?: string;
}

export interface McpStatusEvent {
  type: "extension_status";
  extension: "mcp";
  status: "configured" | "skipped";
  /** Set when skipped: every server was refused before it could connect. */
  reason?: "no-usable-servers";
  servers: McpServerStatus[];
}

export interface McpSetup {
  /** Extension factories for the resource loader; empty when nothing was registered. */
  factories: ExtensionFactory[];
  /** Whether any server was handed to pi (so session_start must be emitted). */
  registered: boolean;
  /** Feed every `ctx.ui.notify` message here; failures pi reports only that way. */
  onNotify(message: string): void;
  /** Resolve once every server is connected or failed, or `timeoutMs` passed, or `signal` aborted. */
  settled(timeoutMs: number, signal?: AbortSignal): Promise<void>;
  statusEvent(): McpStatusEvent;
}

export interface McpSetupOptions {
  servers: Record<string, Record<string, unknown>>;
  /** Where `${VAR}` resolves from. */
  env: Readonly<Record<string, string | undefined>>;
  sandbox: "none" | "gondolin";
  /** pi appends server log notifications here; keep it out of the user's agent dir. */
  logPath: string;
  /** Activate codemode when a codemode-exposure server connects (pi's autoEnableCodemode). */
  autoEnableCodemode: boolean;
}

interface Resolved {
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

export function prepareMcp(options: McpSetupOptions): McpSetup {
  const statuses: McpServerStatus[] = [];
  const resolved = new Map<string, Resolved>();
  const toRegister: Array<[string, Record<string, unknown>]> = [];
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const l of listeners) l();
  };
  const set = (name: string, patch: Partial<McpServerStatus>) => {
    const s = statuses.find((x) => x.name === name);
    if (!s) return;
    Object.assign(s, patch);
    if (patch.state !== "failed") delete s.error;
    changed();
  };

  for (const [name, config] of Object.entries(options.servers)) {
    // A disabled entry is the operator switching a server off for this run;
    // it never connects, so it has no state to report.
    if (config.enabled === false) continue;
    const stdio = config.command !== undefined;
    if (stdio && options.sandbox === "gondolin") {
      statuses.push({
        name,
        state: "failed",
        tools: 0,
        error: "stdio MCP servers are refused under --sandbox gondolin: the process would run on the host, outside the VM",
      });
      continue;
    }
    const missing: string[] = [];
    const resolveAll = (rec: unknown): Record<string, string> | undefined => {
      if (!rec) return undefined;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(rec as Record<string, string>)) {
        const r = resolveTemplate(v, options.env);
        for (const m of r.missing) if (!missing.includes(m)) missing.push(m);
        out[k] = r.value;
      }
      return out;
    };
    const entry: Resolved = { env: resolveAll(config.env), headers: resolveAll(config.headers) };
    if (missing.length > 0) {
      // Names only: never a value, never a partial interpolation.
      statuses.push({ name, state: "failed", tools: 0, error: `unset variable(s): ${missing.join(", ")}` });
      continue;
    }
    resolved.set(name, entry);
    statuses.push({ name, state: "connecting", tools: 0 });
    toRegister.push([name, config]);
  }

  const byNamespace = new Map(toRegister.map(([name]) => [mcpNamespace(name), name]));
  const serverFor = (entryName: string) => byNamespace.get(mcpNamespace(entryName));

  const createTransport: McpTransportFactory = (entry, cwd) => {
    const name = serverFor(entry.name);
    const values = name ? resolved.get(name) : undefined;
    if (!name || !values) throw new Error(`MCP server "${entry.name}" was not configured by the harness`);
    const config = entry.config as unknown as Record<string, unknown>;
    // pi's auth provider is deliberately not passed: it reads and refreshes
    // pi's own token store. The harness owns sign-in and sends a bearer header.
    const transport: McpTransport =
      typeof config.url === "string"
        ? new StreamableHttpTransport({ url: config.url, headers: values.headers })
        : new StdioTransport({
            command: expandHome(config.command as string),
            args: (config.args as string[] | undefined)?.map(expandHome),
            cwd: resolve(cwd, expandHome((config.cwd as string | undefined) ?? ".")),
            // pi-mcp would otherwise spawn with {...process.env, ...env}: every
            // provider key, token and other server's secret in this process.
            env: { ...stdioBaseEnv(process.env), ...(values.env ?? {}) },
            inheritEnv: false,
            stderr: "pipe",
          });
    return observe(transport, {
      connected: (tools) => set(name, { state: "connected", tools }),
    });
  };

  const registrar: ExtensionFactory = (pi) => {
    for (const [name, config] of toRegister) {
      try {
        pi.registerMcpServer(name, config as never);
      } catch (err) {
        resolved.delete(name);
        set(name, { state: "failed", error: (err as Error).message });
      }
    }
    // Pending namespaces exist once pi's session_start handler started the connects.
    pi.on("session_start", () => {
      for (const { namespace, ready } of pi.getPendingNamespaces()) {
        const name = byNamespace.get(namespace.name);
        if (!name) continue;
        ready.then(
          () => undefined,
          (err: unknown) => set(name, { state: "failed", error: firstLine(errorText(err)) }),
        );
      }
    });
  };

  const registered = toRegister.length > 0;
  const factories: ExtensionFactory[] = [];
  if (registered) {
    // pi's MCP extension first: the registrar's session_start handler must run
    // after pi's has started the connects.
    factories.push(createMcpFactory(options, createTransport), registrar);
  }

  const onNotify = (message: string) => {
    // pi's startup report: "MCP servers need attention:\n  <name>: failed: <why>".
    for (const line of message.split("\n")) {
      const m = /^\s+([A-Za-z0-9_-]+): (failed(?:: (.*))?|needs sign-in)\s*$/.exec(line);
      if (!m) continue;
      const name = serverFor(m[1]!);
      if (!name) continue;
      const s = statuses.find((x) => x.name === name);
      if (s?.state === "connected") continue;
      set(name, { state: "failed", error: m[2] === "needs sign-in" ? "the server needs a sign-in" : (m[3] ?? "failed") });
    }
    const loadFailure = /^MCP failed to load: (.*)/.exec(message);
    if (loadFailure) {
      for (const s of statuses) if (s.state === "connecting") set(s.name, { state: "failed", error: loadFailure[1] });
    }
  };

  const allSettled = () => statuses.every((s) => s.state !== "connecting");

  return {
    factories,
    registered,
    onNotify,
    settled(timeoutMs, signal) {
      if (allSettled() || signal?.aborted) return Promise.resolve();
      return new Promise<void>((done) => {
        const finish = () => {
          clearTimeout(timer);
          listeners.delete(check);
          signal?.removeEventListener("abort", finish);
          done();
        };
        const check = () => {
          if (allSettled()) finish();
        };
        const timer = setTimeout(finish, timeoutMs);
        listeners.add(check);
        signal?.addEventListener("abort", finish, { once: true });
      });
    },
    statusEvent() {
      return {
        type: "extension_status",
        extension: "mcp",
        status: registered ? "configured" : "skipped",
        ...(registered ? {} : { reason: "no-usable-servers" as const }),
        servers: statuses.map((s) => ({ ...s })),
      };
    },
  };
}

function createMcpFactory(options: McpSetupOptions, createTransport: McpTransportFactory): ExtensionFactory {
  return createMcpExtension({
    loadConfig: () => ({ servers: [], errors: [], autoEnableCodemode: options.autoEnableCodemode }),
    createTransport,
    logPath: options.logPath,
    // The run is headless: a sign-in can never complete, so never open a browser.
    openUrl: () => undefined,
  });
}

/**
 * Watch one transport for the moment the server's tools are known: the final
 * page of a `tools/list` answer, or an `initialize` answer without the tools
 * capability (no list will follow).
 */
function observe(transport: McpTransport, on: { connected(tools: number): void }): McpTransport {
  const listIds = new Set<string | number>();
  const initIds = new Set<string | number>();
  let count = 0;
  transport.onMessage((msg: JsonRpcMessage) => {
    const m = msg as { id?: string | number; result?: Record<string, unknown> };
    if (m.id === undefined || !m.result) return;
    if (initIds.delete(m.id)) {
      const caps = m.result.capabilities as Record<string, unknown> | undefined;
      if (!caps?.tools) on.connected(0);
      return;
    }
    if (listIds.delete(m.id)) {
      count += Array.isArray(m.result.tools) ? m.result.tools.length : 0;
      if (!m.result.nextCursor) {
        on.connected(count);
        count = 0;
      }
    }
  });
  const send: McpTransport["send"] = (message, opts) => {
    const r = message as { id?: string | number; method?: string };
    if (r.id !== undefined && r.method === "tools/list") listIds.add(r.id);
    if (r.id !== undefined && r.method === "initialize") initIds.add(r.id);
    return transport.send(message, opts);
  };
  return Object.assign(Object.create(transport) as McpTransport, {
    start: () => transport.start(),
    send,
    close: () => transport.close(),
    onMessage: (l: Parameters<McpTransport["onMessage"]>[0]) => transport.onMessage(l),
    onError: (l: Parameters<McpTransport["onError"]>[0]) => transport.onError(l),
    onClose: (l: Parameters<McpTransport["onClose"]>[0]) => transport.onClose(l),
    ...(transport.setProtocolVersion ? { setProtocolVersion: (v: string) => transport.setProtocolVersion!(v) } : {}),
  });
}

/** The env vars a harness hands a turn's MCP OAuth bearer tokens in (`LASTLIGHT_MCP_TOKEN_<NAME>`). */
export const MCP_TOKEN_ENV_PREFIX = "LASTLIGHT_MCP_TOKEN_";

/**
 * Names of the env vars that hold MCP secrets for this run: every `${VAR}` the
 * servers' `env` / `headers` reference, plus every `LASTLIGHT_MCP_TOKEN_*` in
 * any of `envs`. None of them may reach the model's shell.
 */
export function mcpSecretNames(
  servers: Record<string, Record<string, unknown>> | undefined,
  ...envs: Array<Readonly<Record<string, string | undefined>> | undefined>
): Set<string> {
  const names = new Set<string>();
  for (const config of Object.values(servers ?? {})) {
    for (const rec of [config.env, config.headers]) {
      if (!rec || typeof rec !== "object") continue;
      for (const v of Object.values(rec as Record<string, unknown>)) {
        if (typeof v === "string") for (const n of templateNames(v)) names.add(n);
      }
    }
  }
  for (const env of envs) {
    for (const k of Object.keys(env ?? {})) if (k.startsWith(MCP_TOKEN_ENV_PREFIX)) names.add(k);
  }
  return names;
}

/**
 * What a stdio server inherits from this process: enough for a `node`, `npx`,
 * `uvx` or `python` launcher to find itself and run, nothing that authorizes
 * anything. Anything else a server needs goes in its own `env`.
 *  - PATH, HOME, USER, LOGNAME, SHELL, TERM: the MCP SDK's default inherited set
 *    (`getDefaultEnvironment`); launchers resolve binaries and caches from them.
 *  - TMPDIR / TMP / TEMP: npx and uvx unpack packages there.
 *  - LANG, LC_ALL, LC_CTYPE, TZ: text decoding and time; they grant nothing.
 *  - SSL_CERT_FILE, SSL_CERT_DIR, NODE_EXTRA_CA_CERTS: a private CA bundle's
 *    path (public data), without which HTTPS behind such a CA fails.
 *  - The Windows names: the SDK's Windows set plus what `npx.cmd` needs to start.
 * Proxy variables are left out on purpose: they often carry credentials. Pass
 * them through a server's `env` when it needs them.
 */
const STDIO_BASE_ENV = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "USERNAME",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "PROGRAMFILES",
  "PROCESSOR_ARCHITECTURE",
]);

export function stdioBaseEnv(from: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(from)) {
    // Upper-cased: Windows names are case-insensitive (`Path`). A value
    // starting "()" is an exported bash function, which the SDK skips too.
    if (STDIO_BASE_ENV.has(k.toUpperCase()) && typeof v === "string" && !v.startsWith("()")) out[k] = v;
  }
  return out;
}

function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? `${homedir()}${p.slice(1)}` : p;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? text;
}
