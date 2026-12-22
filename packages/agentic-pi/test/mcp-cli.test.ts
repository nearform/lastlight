/**
 * MCP on the CLI path — the one a container turn takes: the harness puts the
 * turn's secrets in the agentic-pi process env, and the CLI resolves `${VAR}`
 * from there. Drives the real CLI (`src/cli.ts` through tsx) in a child
 * process with the scripted provider loaded from a script file.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SCRIPT_FILE_ENV } from "../src/testing/index.js";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(PKG, "src", "cli.ts");
const FAKE_STDIO = join(PKG, "test", "mcp", "fake-stdio-server.mjs");

let work: string;
before(() => {
  work = mkdtempSync(join(tmpdir(), "agentic-pi-mcp-cli-"));
});
after(() => rmSync(work, { recursive: true, force: true }));

interface Cli {
  child: ReturnType<typeof spawn>;
  stdout(): string;
  stderr(): string;
  records(): Array<Record<string, any>>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startCli(
  key: string,
  turns: unknown[],
  piConfig: unknown,
  env: Record<string, string>,
  opts: { args?: string[]; stdin?: string } = {},
): Cli {
  const dir = mkdtempSync(join(work, `${key}-`));
  const scriptFile = join(dir, "script.json");
  writeFileSync(scriptFile, JSON.stringify({ [key]: turns }));
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      CLI,
      "run",
      "--model",
      `scripted/${key}`,
      "--cwd",
      dir,
      "--no-session",
      "--no-skills",
      "--no-web-search",
      "--no-file-search",
      "--fresh-agent-dir",
      "--max-retries",
      "0",
      "--pi-config",
      JSON.stringify(piConfig),
      ...(opts.args ?? []),
    ],
    {
      cwd: PKG,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", [SCRIPT_FILE_ENV]: scriptFile, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let out = "";
  let err = "";
  child.stdout!.on("data", (c) => (out += c));
  child.stderr!.on("data", (c) => (err += c));
  child.stdin!.end(opts.stdin ?? "go\n");
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
    child.on("exit", (code, signal) => r({ code, signal })),
  );
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    records: () =>
      out
        .split("\n")
        .filter((l) => l.trim().startsWith("{"))
        .map((l) => JSON.parse(l) as Record<string, any>),
    exited,
  };
}

function toolOutput(records: Array<Record<string, any>>, toolName: string): string {
  const end = records.find((r) => r.type === "tool_execution_end" && r.toolName === toolName);
  assert.ok(end, `no tool_execution_end for ${toolName}`);
  return JSON.stringify(end.result);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

describe("CLI: MCP secrets in the process env", () => {
  test("the model's shell sees neither a referenced secret nor a LASTLIGHT_MCP_TOKEN_*; the server still gets it", async () => {
    const SECRET = "s3cret-value-for-the-mcp-server";
    const TOKEN = "oauth-access-token-value";
    const cli = startCli(
      "cli-env",
      [
        { toolCalls: [{ name: "bash", args: { command: "env" } }] },
        { toolCalls: [{ name: "mcp__fake__env", args: { name: "SECRET" } }] },
        { text: "done" },
      ],
      {
        mcpServers: {
          fake: { command: process.execPath, args: [FAKE_STDIO], env: { SECRET: "${SECRET_X}" }, exposure: "direct" },
          web: {
            url: "http://127.0.0.1:9/mcp",
            headers: { Authorization: "Bearer ${LASTLIGHT_MCP_TOKEN_WEB}" },
            enabled: false,
          },
        },
      },
      { SECRET_X: SECRET, LASTLIGHT_MCP_TOKEN_WEB: TOKEN, LASTLIGHT_MCP_TOKEN_OTHER: TOKEN },
    );
    const { code } = await cli.exited;
    assert.equal(code, 0, cli.stdout());
    const records = cli.records();

    const shell = toolOutput(records, "bash");
    assert.match(shell, /PATH=/, "precondition: the shell printed its env");
    assert.ok(!shell.includes(SECRET), "the referenced secret's value");
    assert.ok(!shell.includes("SECRET_X"), "the referenced secret's name");
    assert.ok(!shell.includes(TOKEN), "an MCP token's value");
    assert.ok(!shell.includes("LASTLIGHT_MCP_TOKEN_"), "an MCP token's name");

    assert.match(toolOutput(records, "mcp__fake__env"), new RegExp(SECRET), "the MCP server still received it");
  });
});

/**
 * What the model's shell can read of the agentic-pi process's INITIAL
 * environment — `/proc/<pid>/environ` on Linux, `ps -E` on macOS. A scrub of
 * `process.env` never changes it, which is why secrets now arrive on stdin.
 */
const PARENT_ENVIRON =
  'if [ -r /proc/$PPID/environ ]; then tr "\\0" "\\n" < /proc/$PPID/environ; else ps -E -ww -o command= -p $PPID; fi';

function frame(env: Record<string, unknown>): string {
  return `${JSON.stringify({ env })}\n`;
}

describe("CLI: --stdin-secrets", () => {
  test("the server gets the frame's secret; neither the shell's env nor the process environ holds it; the prompt is the rest", async () => {
    const SECRET = "framed-secret-value-for-the-mcp-server";
    const TOKEN = "framed-oauth-token-value";
    const PROMPT = '{"looks":"like json"}\nsecond line\n';
    const cli = startCli(
      "cli-frame",
      [
        { toolCalls: [{ name: "bash", args: { command: `env; echo ---ENVIRON---; ${PARENT_ENVIRON}` } }] },
        { toolCalls: [{ name: "mcp__fake__env", args: { name: "SECRET" } }] },
        { toolCalls: [{ name: "mcp__fake__env", args: { name: "TOKEN" } }] },
        { text: "done" },
      ],
      {
        mcpServers: {
          fake: {
            command: process.execPath,
            args: [FAKE_STDIO],
            env: { SECRET: "${SECRET_X}", TOKEN: "${LASTLIGHT_MCP_TOKEN_FAKE}" },
            exposure: "direct",
          },
        },
      },
      { CANARY_IN_SPAWN_ENV: "visible-canary" },
      {
        args: ["--stdin-secrets"],
        stdin: frame({ SECRET_X: SECRET, LASTLIGHT_MCP_TOKEN_FAKE: TOKEN }) + PROMPT,
      },
    );
    const { code } = await cli.exited;
    assert.equal(code, 0, cli.stdout() + cli.stderr());
    const records = cli.records();

    const shell = toolOutput(records, "bash");
    assert.match(shell, /---ENVIRON---/, "precondition: the shell ran");
    const environ = shell.slice(shell.indexOf("---ENVIRON---"));
    assert.match(environ, /CANARY_IN_SPAWN_ENV=visible-canary/, "precondition: the process environ is readable");
    for (const v of [SECRET, TOKEN]) assert.ok(!shell.includes(v), `a framed value reached the shell: ${v}`);

    const calls = records.filter((r) => r.type === "tool_execution_end" && r.toolName === "mcp__fake__env");
    assert.match(JSON.stringify(calls[0]?.result), new RegExp(SECRET), "the MCP server received the secret");
    assert.match(JSON.stringify(calls[1]?.result), new RegExp(TOKEN), "a LASTLIGHT_MCP_TOKEN_* resolves from the frame");

    const user = records.find((r) => r.type === "message_start" && r.message?.role === "user");
    assert.deepEqual(user?.message.content, [{ type: "text", text: PROMPT }]);

    // The MCP tool results (and the transcript echoing them) are where the
    // values legitimately appear; no status event or warning carries one.
    const statusRecords = records.filter((r) => /_status$|fatal_error/.test(String(r.type)));
    for (const v of [SECRET, TOKEN]) {
      assert.ok(!JSON.stringify(statusRecords).includes(v), "a framed value in a status event");
      assert.ok(!cli.stderr().includes(v), "a framed value in a warning");
    }
  });

  test("a ${VAR} missing from the frame is unset — never read from the process env", async () => {
    const cli = startCli(
      "cli-frame-nofallback",
      [{ text: "done" }],
      { mcpServers: { fake: { command: process.execPath, args: [FAKE_STDIO], env: { S: "${ONLY_IN_ENV}" } } } },
      { ONLY_IN_ENV: "from-the-process-env" },
      { args: ["--stdin-secrets"], stdin: `${frame({})}go\n` },
    );
    const { code } = await cli.exited;
    assert.equal(code, 0, cli.stdout() + cli.stderr());
    const status = cli.records().find((r) => r.type === "extension_status" && r.extension === "mcp");
    assert.deepEqual(
      status?.servers.map((s: Record<string, unknown>) => [s.name, s.state, s.error]),
      [["fake", "failed", "unset variable(s): ONLY_IN_ENV"]],
    );
  });

  for (const [label, stdin] of [
    ["not JSON", "{not json leaked-value-1\ngo\n"],
    ["not an object", '["leaked-value-2"]\ngo\n'],
    ["env not an object", '{"env":"leaked-value-3"}\ngo\n'],
    ["a non-string value", '{"env":{"A":"leaked-value-4","B":5}}\ngo\n'],
    ["no newline", '{"env":{"A":"leaked-value-5"}}'],
    ["agentContext without content", '{"agentContext":{"path":"/w/AGENTS.md","text":"leaked-value-6"}}\ngo\n'],
    ["agentContext with a relative path", '{"agentContext":{"path":"leaked-value-7","content":"x"}}\ngo\n'],
  ] as const) {
    test(`a bad frame (${label}) is fatal and never echoed`, async () => {
      const cli = startCli("cli-frame-bad", [{ text: "never" }], {}, {}, { args: ["--stdin-secrets"], stdin });
      const { code } = await cli.exited;
      assert.equal(code, 2);
      const records = cli.records();
      assert.equal(records.length, 1, cli.stdout());
      assert.equal(records[0].type, "fatal_error");
      assert.equal(records[0].error.name, "StdinSecretsError");
      assert.ok(!/leaked-value/.test(cli.stdout() + cli.stderr()), cli.stdout() + cli.stderr());
    });
  }

  test("without the flag a JSON first line is part of the prompt", async () => {
    const stdin = `${frame({ A: "x" })}go\n`;
    const cli = startCli("cli-noframe", [{ text: "done" }], {}, {}, { stdin });
    const { code } = await cli.exited;
    assert.equal(code, 0, cli.stdout() + cli.stderr());
    const user = cli.records().find((r) => r.type === "message_start" && r.message?.role === "user");
    assert.deepEqual(user?.message.content, [{ type: "text", text: stdin }]);
  });
});

describe("CLI: SIGTERM", () => {
  test("a killed turn stops its stdio MCP servers before the process exits", async () => {
    const dir = mkdtempSync(join(work, "sigterm-"));
    const pidFile = join(dir, "server.pid");
    const cli = startCli(
      "cli-sigterm",
      [{ toolCalls: [{ name: "bash", args: { command: "sleep 30" } }] }, { text: "never" }],
      {
        mcpServers: {
          // Ignores stdin closing, as a wrapper can: only a signal stops it.
          stubborn: {
            command: process.execPath,
            args: [FAKE_STDIO],
            env: { FAKE_MCP_PID_FILE: pidFile, FAKE_MCP_IGNORE_STDIN_END: "1" },
          },
        },
      },
      {},
    );
    let pid = 0;
    try {
      assert.ok(
        await until(() => cli.stdout().includes('"tool_execution_start"'), 30_000),
        `the bash call never started: ${cli.stdout()}`,
      );
      assert.ok(existsSync(pidFile), "precondition: the server started");
      pid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(alive(pid), "precondition: the server is running");

      const started = Date.now();
      cli.child.kill("SIGTERM");
      const { code, signal } = await cli.exited;
      assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
      assert.equal(await until(() => !alive(pid), 15_000), true, "the stdio server outlived the turn");
      assert.equal(signal, null, "the CLI handled SIGTERM rather than dying by it");
      assert.equal(code, 143);
      assert.ok(
        cli.records().some((r) => r.type === "agent_end"),
        "the run still ended with an agent_end record",
      );
    } finally {
      if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
      if (cli.child.exitCode === null) cli.child.kill("SIGKILL");
    }
  });
});
