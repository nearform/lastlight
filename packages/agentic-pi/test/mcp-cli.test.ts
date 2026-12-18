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
  records(): Array<Record<string, any>>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startCli(key: string, turns: unknown[], piConfig: unknown, env: Record<string, string>): Cli {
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
    ],
    {
      cwd: PKG,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", [SCRIPT_FILE_ENV]: scriptFile, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let out = "";
  child.stdout!.on("data", (c) => (out += c));
  child.stderr!.resume();
  child.stdin!.end("go\n");
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
    child.on("exit", (code, signal) => r({ code, signal })),
  );
  return {
    child,
    stdout: () => out,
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
