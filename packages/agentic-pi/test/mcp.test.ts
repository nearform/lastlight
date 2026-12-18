/**
 * codemode, MCP servers and extension files from the harness's PiRunConfig,
 * driven through REAL sessions with the scripted provider (no network): a
 * fake stdio MCP server (a child process) and a fake streamable-HTTP one (in
 * this process).
 */
import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { run, type RunOptions, type RunResult } from "../src/index.js";
import { prepareMcp } from "../src/extensions/mcp/index.js";
import { clearScripts, registerScript, type ScriptedTurnContext } from "../src/testing/index.js";

const FAKE_STDIO = fileURLToPath(new URL("./mcp/fake-stdio-server.mjs", import.meta.url));

let agentDir: string;
let prevAgentDir: string | undefined;

before(() => {
  agentDir = mkdtempSync(join(tmpdir(), "agentic-pi-mcp-agent-"));
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

afterEach(() => clearScripts());

function options(cwd: string, key: string, extra: Partial<RunOptions> = {}): RunOptions {
  return {
    model: `scripted/${key}`,
    prompt: "use the tools",
    cwd,
    noSession: true,
    noSkills: true,
    webSearch: false,
    fileSearch: false,
    maxRetries: 0,
    freshAgentDir: true,
    authFile: join(agentDir, "auth.json"),
    ...extra,
  };
}

function text(ctx: ScriptedTurnContext, i = 0): string {
  return ctx.toolResults[i]?.content.map((c) => (c.type === "text" ? c.text : "")).join("") ?? "";
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Wide margin: pi sends SIGTERM, then SIGKILL after 2s. */
async function waitForExit(pid: number, ms = 15_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

interface FakeHttp {
  url: string;
  headers: IncomingHttpHeaders[];
  close(): Promise<void>;
}

/** A streamable-HTTP MCP server answering with plain JSON (no SSE stream). */
async function fakeHttpServer(): Promise<FakeHttp> {
  const headers: IncomingHttpHeaders[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      headers.push(req.headers);
      const msg = JSON.parse(body) as { id?: number; method: string; params?: any };
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: unknown;
      if (msg.method === "initialize") {
        result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-http", version: "1" } };
      } else if (msg.method === "tools/list") {
        result = {
          tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }],
        };
      } else if (msg.method === "tools/call") {
        result = { content: [{ type: "text", text: `http:${msg.params.arguments.text}` }] };
      } else {
        result = {};
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    headers,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

function statusRecords(result: RunResult, extension: string) {
  return result.records.filter((r) => r.type === "extension_status" && r.extension === extension);
}

describe("MCP servers from the pi config", () => {
  test("stdio server via codemode: ${VAR} resolves from piEnv, process.env untouched, child stopped", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-mcp-"));
    const pidFile = join(cwd, "server.pid");
    const KEY = "AGENTIC_PI_TEST_MCP_SECRET";
    assert.equal(process.env[KEY], undefined);
    try {
      let seen = "";
      const handle = registerScript("mcp-stdio", [
        {
          toolCalls: [
            {
              name: "codemode",
              args: { code: 'const r = await tools.mcp__fake__env({ name: "SECRET" });\nreturn r.content[0].text;' },
            },
          ],
        },
        {
          text: "done",
          expect: (ctx) => {
            seen = text(ctx);
          },
        },
      ]);
      const result = await run(
        options(cwd, "mcp-stdio", {
          piConfig: {
            codemode: { enabled: true },
            mcpServers: {
              fake: {
                command: process.execPath,
                args: [FAKE_STDIO],
                env: { SECRET: `\${${KEY}}`, FAKE_MCP_PID_FILE: "${PID_FILE}" },
              },
            },
          },
          piEnv: { [KEY]: "s3cret-from-piEnv", PID_FILE: pidFile },
        }),
      );
      assert.deepEqual(handle.failures, []);
      assert.equal(result.ok, true);
      assert.match(seen, /s3cret-from-piEnv/);
      assert.equal(process.env[KEY], undefined, "the secret never entered process.env");

      assert.deepEqual(result.mcp, {
        status: "configured",
        reason: undefined,
        servers: [{ name: "fake", state: "connected", tools: 3 }],
      });
      assert.equal(statusRecords(result, "mcp").length, 1);
      assert.equal(result.codemode?.status, "configured");
      assert.equal(result.codemode?.activation, "default");

      const pid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(pid > 0);
      assert.equal(await waitForExit(pid), true, "the stdio server did not outlive the run");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a stdio server sees its own env and a minimal base, not this process's or another server's", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-mcp-"));
    const UNRELATED = "AGENTIC_PI_TEST_UNRELATED_SECRET";
    assert.equal(process.env[UNRELATED], undefined);
    process.env[UNRELATED] = "unrelated-value";
    try {
      let seen = "";
      registerScript("mcp-stdio-env", [
        {
          toolCalls: [
            {
              name: "codemode",
              args: {
                code: [
                  "const out = [];",
                  'for (const name of ["A_ONLY", "B_ONLY", "AGENTIC_PI_TEST_UNRELATED_SECRET", "PATH"]) {',
                  "  const r = await tools.mcp__a__env({ name });",
                  '  out.push(name + "=" + (r.content[0].text === "<unset>" ? "<unset>" : r.content[0].text.length > 0 ? r.content[0].text.slice(0, 20) : ""));',
                  "}",
                  'return "[" + out.join(";") + "]";',
                ].join("\n"),
              },
            },
          ],
        },
        {
          text: "done",
          expect: (ctx) => {
            seen = text(ctx);
          },
        },
      ]);
      const result = await run(
        options(cwd, "mcp-stdio-env", {
          piConfig: {
            codemode: { enabled: true },
            mcpServers: {
              a: { command: process.execPath, args: [FAKE_STDIO], env: { A_ONLY: "${A_SECRET}" } },
              b: { command: process.execPath, args: [FAKE_STDIO], env: { B_ONLY: "${B_SECRET}" } },
            },
          },
          piEnv: { A_SECRET: "a-value", B_SECRET: "b-value" },
        }),
      );
      assert.equal(result.ok, true);
      assert.match(seen, /A_ONLY=a-value;/);
      assert.match(seen, /B_ONLY=<unset>;/, "another server's variable");
      assert.match(seen, new RegExp(`${UNRELATED}=<unset>;`), "an unrelated variable of this process");
      assert.match(seen, /PATH=[^<\]]/, "the base env (PATH) is still passed");
    } finally {
      delete process.env[UNRELATED];
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("run() never removes MCP secret names from process.env (other runs share it)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-mcp-"));
    const REF = "AGENTIC_PI_TEST_SHARED_REF";
    const TOKEN = "LASTLIGHT_MCP_TOKEN_AGENTIC_PI_TEST";
    process.env[REF] = "host-value";
    process.env[TOKEN] = "host-token";
    try {
      registerScript("mcp-env-untouched", [{ text: "ok" }]);
      const result = await run(
        options(cwd, "mcp-env-untouched", {
          piConfig: {
            mcpServers: {
              fake: { command: process.execPath, args: [FAKE_STDIO], env: { V: `\${${REF}}`, T: `\${${TOKEN}}` } },
            },
          },
          piEnv: { [REF]: "turn-value", [TOKEN]: "turn-token" },
        }),
      );
      assert.equal(result.ok, true);
      assert.equal(process.env[REF], "host-value");
      assert.equal(process.env[TOKEN], "host-token");
    } finally {
      delete process.env[REF];
      delete process.env[TOKEN];
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("an aborted run() still stops a stdio server that ignores stdin closing", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-mcp-"));
    const pidFile = join(cwd, "server.pid");
    let pid = 0;
    try {
      const handle = registerScript("mcp-abort", [
        { toolCalls: [{ name: "bash", args: { command: "sleep 30" } }] },
        { text: "must never be reached" },
      ]);
      const controller = new AbortController();
      // Abort once the model's `sleep 30` is under way (event-based, not a timer).
      const abortInTool = (async () => {
        while (handle.calls.length === 0) await new Promise((r) => setTimeout(r, 10));
        await new Promise((r) => setTimeout(r, 200));
        controller.abort();
      })();
      const result = await run(
        options(cwd, "mcp-abort", {
          signal: controller.signal,
          piConfig: {
            mcpServers: {
              stubborn: {
                command: process.execPath,
                args: [FAKE_STDIO],
                env: { FAKE_MCP_PID_FILE: pidFile, FAKE_MCP_IGNORE_STDIN_END: "1" },
              },
            },
          },
          piEnv: {},
        }),
      );
      await abortInTool;
      assert.equal(handle.calls.length, 1);
      assert.equal(result.agentEnded, true);
      pid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(pid > 0);
      assert.equal(await waitForExit(pid), true, "the stdio server outlived the aborted run");
    } finally {
      if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("HTTP server with direct exposure: header resolved from piEnv, tool called directly", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-mcp-"));
    const http = await fakeHttpServer();
    try {
      let seen = "";
      registerScript("mcp-http", [
        { toolCalls: [{ name: "mcp__web__echo", args: { text: "hi" } }] },
        {
          text: "done",
          expect: (ctx) => {
            seen = text(ctx);
          },
        },
      ]);
      const result = await run(
        options(cwd, "mcp-http", {
          piConfig: {
            mcpServers: {
              web: { url: http.url, exposure: "direct", headers: { Authorization: "Bearer ${WEB_TOKEN}" } },
            },
          },
          piEnv: { WEB_TOKEN: "tok-123" },
        }),
      );
      assert.equal(result.ok, true);
      assert.equal(seen, "http:hi");
      assert.equal(result.toolErrors, false);
      assert.ok(http.headers.length > 0);
      for (const h of http.headers) assert.equal(h.authorization, "Bearer tok-123");
      assert.deepEqual(result.mcp?.servers, [{ name: "web", state: "connected", tools: 1 }]);
      // codemode was loaded for pi to activate on demand, not switched on.
      assert.equal(result.codemode?.activation, "mcp");
    } finally {
      await http.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a server that cannot start, and one with an unset variable, fail alone — the run goes on", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-mcp-"));
    try {
      registerScript("mcp-fail", [{ text: "fine" }]);
      const result = await run(
        options(cwd, "mcp-fail", {
          piConfig: {
            mcpServers: {
              broken: { command: join(cwd, "no-such-binary") },
              unset: { url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer ${NOT_SET_ANYWHERE}" } },
            },
          },
          piEnv: {},
        }),
      );
      assert.equal(result.ok, true);
      assert.equal(result.finalText, "fine");
      const byName = Object.fromEntries((result.mcp?.servers ?? []).map((s) => [s.name, s]));
      assert.equal(byName.broken?.state, "failed");
      assert.ok(byName.broken?.error);
      assert.equal(byName.unset?.state, "failed");
      assert.equal(byName.unset?.error, "unset variable(s): NOT_SET_ANYWHERE");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("prepareMcp", () => {
  test("variables resolve only from the given map, never process.env", () => {
    assert.ok(process.env.PATH, "precondition: PATH is set in process.env");
    const setup = prepareMcp({
      servers: { s: { command: "x", env: { P: "${PATH}" } } },
      env: {},
      sandbox: "none",
      logPath: join(tmpdir(), "unused-mcp.log"),
      autoEnableCodemode: true,
    });
    assert.deepEqual(setup.statusEvent().servers, [
      { name: "s", state: "failed", tools: 0, error: "unset variable(s): PATH" },
    ]);
    assert.equal(setup.registered, false);
    assert.equal(setup.statusEvent().status, "skipped");
  });

  test("stdio servers are refused under gondolin; http servers are not", () => {
    const setup = prepareMcp({
      servers: { local: { command: "docs-mcp" }, remote: { url: "https://mcp.example.com/mcp" } },
      env: {},
      sandbox: "gondolin",
      logPath: join(tmpdir(), "unused-mcp.log"),
      autoEnableCodemode: true,
    });
    const [local, remote] = setup.statusEvent().servers;
    assert.equal(local?.state, "failed");
    assert.match(local?.error ?? "", /refused under --sandbox gondolin/);
    assert.equal(remote?.state, "connecting");
    assert.equal(setup.registered, true);
  });

  test("a disabled server is neither registered nor reported", () => {
    const setup = prepareMcp({
      servers: { off: { url: "https://mcp.example.com/mcp", enabled: false } },
      env: {},
      sandbox: "none",
      logPath: join(tmpdir(), "unused-mcp.log"),
      autoEnableCodemode: true,
    });
    assert.equal(setup.registered, false);
    assert.deepEqual(setup.statusEvent().servers, []);
  });
});

describe("codemode", () => {
  // pi's system prompt mentions codemode's docs on every run, so look for the
  // tool DECLARATION, not the word.
  const declared = (sent: string, name: string) => sent.includes(`"name":"${name}"`);

  async function probe(key: string, extra: Partial<RunOptions>) {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-codemode-"));
    let sent = "";
    try {
      registerScript(key, [
        {
          text: "ok",
          expect: (ctx) => {
            sent = JSON.stringify(ctx.messages);
          },
        },
      ]);
      const result = await run(options(cwd, key, extra));
      assert.equal(result.ok, true);
      return { sent, result };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  test("off by default: no codemode tool, no codemode/mcp records", async () => {
    const { sent, result } = await probe("cm-off", {});
    assert.ok(!declared(sent, "codemode"), "codemode is not declared");
    assert.equal(statusRecords(result, "codemode").length, 0);
    assert.equal(statusRecords(result, "mcp").length, 0);
    assert.equal(result.codemode, undefined);
    assert.equal(result.mcp, undefined);
  });

  test("enabled: the codemode tool is declared and a record says so", async () => {
    const { sent, result } = await probe("cm-on", { piConfig: { codemode: { enabled: true, mode: "on" } } });
    assert.ok(declared(sent, "codemode"), "codemode is declared");
    assert.deepEqual(result.codemode, {
      status: "configured",
      reason: undefined,
      activation: "default",
      mode: "on",
      inlineBudget: undefined,
      models: true,
      toolSearch: "skipped",
    });
  });

  test("enabled with built-ins off: still declared", async () => {
    const { sent } = await probe("cm-nobuiltin", { noBuiltinTools: true, piConfig: { codemode: { enabled: true } } });
    assert.ok(declared(sent, "codemode"));
  });

  test("a nested tool failure the script catches does not mark the run's tools as errored", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-codemode-"));
    try {
      let seen = "";
      registerScript("cm-nested", [
        {
          toolCalls: [
            {
              name: "codemode",
              args: {
                code: 'try { await tools.read({ path: "definitely-missing.txt" }); return "read ok"; } catch (e) { return "caught"; }',
              },
            },
          ],
        },
        {
          text: "done",
          expect: (ctx) => {
            seen = text(ctx);
          },
        },
      ]);
      const result = await run(options(cwd, "cm-nested", { piConfig: { codemode: { enabled: true } } }));
      assert.match(seen, /caught/);
      const nested = result.records.filter((r) => r.type === "tool_execution_end" && r.parentToolCallId);
      assert.ok(
        nested.some((r) => r.isError === true),
        "precondition: the nested read failed and was reported as an error",
      );
      assert.equal(result.toolErrors, false);
      assert.equal(result.lastToolErrored, false);
      assert.equal(result.exitCode, 0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("extension files", () => {
  test("an extension from extensionPaths registers a tool the model can call", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-ext-"));
    const extDir = mkdtempSync(join(tmpdir(), "agentic-pi-ext-src-"));
    try {
      const file = join(extDir, "harness-tools.ts");
      writeFileSync(
        file,
        `export default function (pi) {
  pi.registerTool({
    name: "harness_tool",
    label: "harness_tool",
    description: "a tool the harness staged",
    parameters: { type: "object", properties: { n: { type: "number" } } },
    async execute(_id, params) { return { content: [{ type: "text", text: "harness says " + (params.n * 2) }] }; },
  });
}
`,
      );
      let seen = "";
      registerScript("ext", [
        { toolCalls: [{ name: "harness_tool", args: { n: 21 } }] },
        {
          text: "done",
          expect: (ctx) => {
            seen = text(ctx);
          },
        },
      ]);
      const result = await run(options(cwd, "ext", { piConfig: { extensionPaths: [file] } }));
      assert.equal(result.ok, true);
      assert.equal(seen, "harness says 42");
      assert.equal(result.toolErrors, false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extDir, { recursive: true, force: true });
    }
  });
});
