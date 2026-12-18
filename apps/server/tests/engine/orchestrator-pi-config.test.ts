/**
 * The workflow's pi config (frozen at dispatch as `piConfig`) reaches each
 * agent turn: `${VAR}` values and OAuth tokens resolved per turn, extensions
 * staged into the workspace, all routed per backend — in-process as `run()`
 * options (`piConfig` / `piEnv`), containers as `AGENTIC_PI_PI_CONFIG` (no
 * secrets) + `credentialEnv` (the secrets) + `--extension` paths. Driven through
 * the real orchestrator against a FakeSandbox that records what it was given.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import { getPiConfig, loadConfig, resetRuntimeConfigForTests, type SandboxBackend } from "#src/config/config.js";
import { runSandboxedAgent } from "#src/engine/executors/orchestrator.js";
import { frozenPiConfigFor, readFrozenPiConfig, withDroppedServers } from "#src/engine/executors/pi-turn.js";
import { setMcpTokenProvider, type McpTokenProvider } from "#src/engine/mcp-token-provider.js";
import { FakeSandbox, type SandboxEvent } from "#src/sandbox/sandbox.js";
import { redactSecrets, resetSecretsForTest } from "#src/security/secret-redaction.js";

const end: SandboxEvent[] = [
  { type: "session", id: "sess-pi" },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    },
  },
  { type: "agent_end", messages: [] },
];

const DOCS_SECRET = "docs-secret-value-0001";
const TOKEN = "oauth-access-token-0002";

const CONFIG = `
sandbox:
  backend: docker
pi:
  toolSearch: true
  mcp:
    servers:
      docs: { url: 'https://docs.example.com/mcp', headers: { X-Key: '\${DOCS_KEY}' } }
      sentry: { url: 'https://mcp.sentry.dev/mcp', oauth: { scope: read } }
  extensions: [tools]
`;

describe("the frozen pi config reaches the agent turn", () => {
  let stateDir: string;
  let overlay: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ll-pi-"));
    overlay = mkdtempSync(join(tmpdir(), "ll-pi-overlay-"));
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS", "LASTLIGHT_SANDBOX"]) vi.stubEnv(k, "");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlay);
    vi.stubEnv("DOCS_KEY", DOCS_SECRET);
    writeFileSync(join(overlay, "config.yaml"), CONFIG);
    mkdirSync(join(overlay, "pi/extensions"), { recursive: true });
    writeFileSync(join(overlay, "pi/extensions/tools.ts"), "export default function tools() {}\n");
    loadConfig();
  });
  afterEach(() => {
    setMcpTokenProvider(undefined);
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
    resetSecretsForTest();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(overlay, { recursive: true, force: true });
  });

  async function turn(backend: SandboxBackend, opts: { events?: SandboxEvent[]; frozen?: unknown } = {}) {
    const fake = new FakeSandbox({ events: opts.events ?? end });
    const piConfig = "frozen" in opts ? opts.frozen : frozenPiConfigFor(getPiConfig(), "pr-review");
    const result = await runSandboxedAgent("do it", {
      config: {
        sandbox: backend,
        stateDir,
        sessionsDir: join(stateDir, "agent-sessions"),
        telemetry: { workflowName: "pr-review", phaseName: "review" },
        ...(piConfig !== undefined ? { piConfig } : {}),
      },
      taskId: "t-pi",
      stateDir,
      backend,
      env: {},
      sandboxFactory: fake.asFactory(),
      afterProvision: async () => {},
    });
    // The workspace is removed on dispose; what was staged is checked through the record.
    const stagedOnDisk = fake.stagedPiExtensions ?? [];
    expect(result.success, result.error).toBe(true);
    return { fake, opts: fake.receivedAgentOpts!, result, stagedOnDisk };
  }

  it("in-process: piConfig + piEnv as run() options, nothing in the sandbox env", async () => {
    setMcpTokenProvider(async () => TOKEN);
    const { opts, stagedOnDisk } = await turn("none");
    expect(opts.piConfig?.toolSearch).toBe(true);
    expect(Object.keys(opts.piConfig?.mcpServers ?? {})).toEqual(["docs", "sentry"]);
    expect(opts.piConfig?.mcpServers?.docs?.headers).toEqual({ "X-Key": "${DOCS_KEY}" });
    expect(opts.piConfig?.extensionPaths).toEqual(stagedOnDisk);
    expect(stagedOnDisk).toHaveLength(1);
    expect(stagedOnDisk[0]).toMatch(/\.lastlight-pi\/review\/tools\.ts$/);
    expect(opts.piEnv).toEqual({ DOCS_KEY: DOCS_SECRET, LASTLIGHT_MCP_TOKEN_SENTRY: TOKEN });
    expect(opts.sandboxEnv).not.toHaveProperty("AGENTIC_PI_PI_CONFIG");
    expect(opts.credentialEnv).toBeUndefined();
    expect(opts.piExtensionPaths).toBeUndefined();
  });

  it("containers: AGENTIC_PI_PI_CONFIG without secrets, the secrets in credentialEnv, extensions as paths", async () => {
    setMcpTokenProvider(async () => TOKEN);
    const { opts, stagedOnDisk } = await turn("docker");
    const json = opts.sandboxEnv.AGENTIC_PI_PI_CONFIG!;
    expect(JSON.parse(json)).toEqual({
      toolSearch: true,
      mcpServers: {
        docs: { url: "https://docs.example.com/mcp", headers: { "X-Key": "${DOCS_KEY}" } },
        sentry: { url: "https://mcp.sentry.dev/mcp", headers: { Authorization: "Bearer ${LASTLIGHT_MCP_TOKEN_SENTRY}" } },
      },
    });
    expect(opts.credentialEnv).toEqual({ DOCS_KEY: DOCS_SECRET, LASTLIGHT_MCP_TOKEN_SENTRY: TOKEN });
    expect(opts.piExtensionPaths).toEqual(stagedOnDisk);
    expect(opts.piConfig).toBeUndefined();
    expect(opts.piEnv).toBeUndefined();
    // No secret anywhere in the sandbox env (it goes on the docker exec argv).
    const env = JSON.stringify(opts.sandboxEnv);
    expect(env).not.toContain(DOCS_SECRET);
    expect(env).not.toContain(TOKEN);
  });

  it("stages the overlay's extension file into the workspace", async () => {
    const fake = new FakeSandbox({ events: end });
    let staged: string | undefined;
    // Read the staged copy while the workspace still exists (it is removed on dispose).
    const origRun = fake.runAgent.bind(fake);
    fake.runAgent = async (taskId, prompt, opts, onEvent) => {
      staged = readFileSync(opts.piConfig!.extensionPaths![0]!, "utf8");
      return origRun(taskId, prompt, opts, onEvent);
    };
    await runSandboxedAgent("do it", {
      config: { sandbox: "none", stateDir, telemetry: { phaseName: "review" }, piConfig: frozenPiConfigFor(getPiConfig(), "build") },
      taskId: "t-pi",
      stateDir,
      backend: "none",
      env: {},
      sandboxFactory: fake.asFactory(),
    });
    expect(staged).toBe("export default function tools() {}\n");
  });

  it("registers every resolved value with the redactor", async () => {
    setMcpTokenProvider(async () => TOKEN);
    await turn("docker");
    expect(redactSecrets(`${DOCS_SECRET} ${TOKEN}`)).not.toMatch(/docs-secret|oauth-access/);
  });

  it("asks the provider for each OAuth server with its live client settings and a validity floor", async () => {
    const calls: Parameters<McpTokenProvider>[] = [];
    setMcpTokenProvider(async (...args) => {
      calls.push(args);
      return TOKEN;
    });
    await turn("docker");
    expect(calls).toHaveLength(1);
    const [server, cfg, o] = calls[0]!;
    expect(server).toBe("sentry");
    expect(cfg).toEqual({ url: "https://mcp.sentry.dev/mcp", oauth: { scope: "read" } });
    expect(o.minValiditySeconds).toBeGreaterThan(0);
  });

  it("leaves an OAuth server out with a warning on the turn when no provider is installed", async () => {
    const { opts, result } = await turn("docker");
    expect(Object.keys(JSON.parse(opts.sandboxEnv.AGENTIC_PI_PI_CONFIG!).mcpServers)).toEqual(["docs"]);
    expect(opts.credentialEnv).toEqual({ DOCS_KEY: DOCS_SECRET });
    expect(result.extensions?.mcp?.servers).toEqual([
      { name: "sentry", state: "skipped", tools: 0, error: "oauth: no MCP sign-in provider is installed" },
    ]);
  });

  it("leaves it out too when the provider has no token, or throws", async () => {
    setMcpTokenProvider(async () => undefined);
    let r = await turn("none");
    expect(Object.keys(r.opts.piConfig!.mcpServers!)).toEqual(["docs"]);
    expect(r.result.extensions?.mcp?.servers?.[0]).toMatchObject({ name: "sentry", state: "skipped", error: "oauth: not signed in" });

    setMcpTokenProvider(async () => {
      throw new Error("refresh failed");
    });
    r = await turn("none");
    expect(r.opts.piEnv).not.toHaveProperty("LASTLIGHT_MCP_TOKEN_SENTRY");
    expect(r.result.extensions?.mcp?.servers?.[0]).toMatchObject({ name: "sentry", error: "oauth: refresh failed" });
  });

  it("records the MCP servers agentic-pi reports, beside any the harness left out", async () => {
    const events: SandboxEvent[] = [
      {
        type: "extension_status",
        extension: "mcp",
        status: "configured",
        servers: [{ name: "docs", state: "connected", tools: 3, config: { headers: { "X-Key": "x" } } }],
      },
      ...end,
    ];
    const { result } = await turn("docker", { events });
    expect(result.extensions?.mcp).toEqual({
      status: "configured",
      servers: [
        { name: "docs", state: "connected", tools: 3 },
        { name: "sentry", state: "skipped", tools: 0, error: "oauth: no MCP sign-in provider is installed" },
      ],
    });
  });

  it("gives a turn with no frozen pi config none of it — existing runs are unchanged", async () => {
    for (const backend of ["none", "docker"] as const) {
      const { opts, fake } = await turn(backend, { frozen: undefined });
      expect(opts.sandboxEnv).not.toHaveProperty("AGENTIC_PI_PI_CONFIG");
      expect(opts.piConfig).toBeUndefined();
      expect(opts.piEnv).toBeUndefined();
      expect(opts.piExtensionPaths).toBeUndefined();
      expect(opts.credentialEnv).toBeUndefined();
      expect(fake.stagedPiExtensions).toBeUndefined();
    }
  });

  it("ignores a malformed frozen value rather than guessing", () => {
    expect(readFrozenPiConfig({ run: {}, envVars: "DOCS_KEY", oauthServers: [] })).toBeUndefined();
    expect(readFrozenPiConfig("x")).toBeUndefined();
  });

  it("adds the dropped servers even when agentic-pi reported no mcp status", () => {
    expect(withDroppedServers(undefined, [{ kind: "mcp", name: "s", reason: "r" }])).toEqual({
      mcp: { status: "skipped", reason: "oauth-unavailable", servers: [{ name: "s", state: "skipped", tools: 0, error: "r" }] },
    });
    expect(withDroppedServers(undefined, [{ kind: "extension", name: "e", reason: "r" }])).toBeUndefined();
  });

  it("drops an extension the overlay no longer ships, and runs", async () => {
    rmSync(join(overlay, "pi/extensions/tools.ts"));
    const { opts } = await turn("docker");
    expect(opts.piExtensionPaths).toBeUndefined();
    expect(opts.sandboxEnv.AGENTIC_PI_PI_CONFIG).toBeDefined(); // the rest still arrives
  });
});
