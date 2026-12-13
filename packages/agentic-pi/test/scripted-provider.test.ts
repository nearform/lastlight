import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run, type RunOptions } from "../src/index.js";
import {
  SCRIPT_FILE_ENV,
  clearScripts,
  registerScript,
  type ScriptedTurnContext,
} from "../src/testing/index.js";

// Drives REAL agentic-pi sessions (Pi's tool loop, the host edit/bash tools)
// against the scripted provider — no network, no API key.

let agentDir: string;
let prevAgentDir: string | undefined;

before(() => {
  // Isolate from the developer's ~/.pi/agent (extensions, settings, auth).
  agentDir = mkdtempSync(join(tmpdir(), "agentic-pi-scripted-agent-"));
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

afterEach(() => clearScripts());

function baseOptions(cwd: string, model: string, prompt: string): RunOptions {
  return {
    model,
    prompt,
    cwd,
    noSession: true,
    noSkills: true,
    webSearch: false,
    fileSearch: false,
    maxRetries: 0,
    authFile: join(agentDir, "auth.json"),
  };
}

function toolResultText(ctx: ScriptedTurnContext, index = 0): string {
  const r = ctx.toolResults[index];
  assert.ok(r, `expected a tool result at index ${index} on turn ${ctx.turn}`);
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

describe("scripted provider — real agentic-pi session", () => {
  test("edit → bash → final text, with tool results and usage reported", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-scripted-"));
    try {
      writeFileSync(join(cwd, "greeting.txt"), "hello world\n");
      const seen: string[] = [];
      const handle = registerScript(
        "edit-bash",
        [
          {
            text: "Editing the greeting.",
            toolCalls: [
              {
                name: "edit",
                args: { path: "greeting.txt", edits: [{ oldText: "world", newText: "scripted" }] },
              },
            ],
            usage: { input: 1000, output: 50 },
            expect: (ctx) => {
              assert.equal(ctx.prompt, "update the greeting");
              assert.equal(ctx.toolResults.length, 0);
            },
          },
          {
            toolCalls: [{ name: "bash", args: { command: "cat greeting.txt" } }],
            usage: { input: 1200, output: 20, cacheRead: 800 },
            expect: (ctx) => {
              assert.equal(ctx.toolResults[0]?.toolName, "edit");
              assert.equal(ctx.toolResults[0]?.isError, false);
              seen.push(toolResultText(ctx));
            },
          },
          {
            text: "Done: the greeting now says hello scripted.",
            usage: { input: 1300, output: 30 },
            expect: (ctx) => {
              assert.equal(ctx.toolResults[0]?.toolName, "bash");
              seen.push(toolResultText(ctx));
            },
          },
        ],
        // $ per million tokens, so cost accounting is exercised end to end.
        { cost: { input: 1, output: 10, cacheRead: 0.5 } },
      );

      const result = await run(baseOptions(cwd, "scripted/edit-bash", "update the greeting"));

      assert.equal(readFileSync(join(cwd, "greeting.txt"), "utf8"), "hello scripted\n");
      assert.equal(handle.failures.length, 0, JSON.stringify(handle.failures));
      handle.assertConsumed();
      assert.equal(handle.calls.length, 3);
      assert.match(seen[1] ?? "", /hello scripted/);

      assert.equal(result.ok, true);
      assert.equal(result.agentEnded, true);
      assert.equal(result.toolErrors, false);
      assert.equal(result.finalText, "Done: the greeting now says hello scripted.");
      assert.equal(result.stats?.toolCalls, 2);
      assert.deepEqual(result.stats?.tokens, {
        input: 3500,
        output: 100,
        cacheRead: 800,
        cacheWrite: 0,
        total: 4400,
      });
      // 3500 in @ $1/M + 100 out @ $10/M + 800 cacheRead @ $0.5/M
      assert.ok(Math.abs((result.stats?.cost ?? 0) - 0.0049) < 1e-9, `cost ${result.stats?.cost}`);

      const last = result.messages.at(-1) as { role: string; stopReason: string };
      assert.equal(last.role, "assistant");
      assert.equal(last.stopReason, "stop");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("an exhausted script fails loudly, naming the key and turn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-scripted-"));
    try {
      const handle = registerScript("short", [
        { toolCalls: [{ name: "bash", args: { command: "echo hi" } }] },
      ]);

      const result = await run(baseOptions(cwd, "scripted/short", "say hi"));

      assert.equal(handle.failures.length, 1);
      assert.equal(handle.failures[0]?.turn, 1);
      assert.match(handle.failures[0]!.message, /key "short" exhausted/);
      assert.match(handle.failures[0]!.message, /turn 1/);

      const last = result.messages.at(-1) as { stopReason: string; errorMessage?: string };
      assert.equal(last.stopReason, "error");
      assert.match(last.errorMessage ?? "", /key "short" exhausted .* turn 1/);
      assert.throws(() => handle.assertConsumed(), /exhausted/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a failing expect() surfaces as the turn's error", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-scripted-"));
    try {
      const handle = registerScript("strict", [
        {
          text: "unreachable",
          expect: () => {
            throw new Error("wanted a different prompt");
          },
        },
      ]);
      const result = await run(baseOptions(cwd, "scripted/strict", "anything"));
      const last = result.messages.at(-1) as { stopReason: string; errorMessage?: string };
      assert.equal(last.stopReason, "error");
      assert.match(last.errorMessage ?? "", /expect\(\) failed for key "strict" turn 0: wanted a different prompt/);
      assert.equal(handle.failures.length, 1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("sessions on one key bind by prompt match, one per run", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-scripted-"));
    try {
      registerScript("phase", [{ text: "second answer" }], { match: "second" });
      registerScript("phase", [{ text: "first answer" }], { match: /first/ });
      const a = await run(baseOptions(cwd, "scripted/phase", "the first run"));
      const b = await run(baseOptions(cwd, "scripted/phase", "the second run"));
      assert.equal(a.finalText, "first answer");
      assert.equal(b.finalText, "second answer");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a global RegExp match binds every matching run, not just the first", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-scripted-"));
    try {
      const re = /review/g;
      registerScript("g", [{ text: "one" }], { match: re });
      registerScript("g", [{ text: "two" }], { match: re });
      const a = await run(baseOptions(cwd, "scripted/g", "review"));
      const b = await run(baseOptions(cwd, "scripted/g", "review"));
      assert.equal(a.finalText, "one");
      assert.equal(b.finalText, "two");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("options.match applies to a ScriptedSession passed as an object", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-scripted-"));
    try {
      registerScript("obj", { turns: [{ text: "for beta" }] }, { match: "beta" });
      registerScript("obj", { turns: [{ text: "for alpha" }] }, { match: "alpha" });
      const a = await run(baseOptions(cwd, "scripted/obj", "alpha run"));
      const b = await run(baseOptions(cwd, "scripted/obj", "beta run"));
      assert.equal(a.finalText, "for alpha");
      assert.equal(b.finalText, "for beta");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a JSON script file is loaded via AGENTIC_PI_SCRIPT_FILE", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-scripted-"));
    const prev = process.env[SCRIPT_FILE_ENV];
    try {
      const file = join(cwd, "script.json");
      writeFileSync(
        file,
        JSON.stringify({ "from-file": [{ text: "from the file", usage: { input: 7, output: 3 } }] }),
      );
      process.env[SCRIPT_FILE_ENV] = file;
      const result = await run(baseOptions(cwd, "scripted/from-file", "go"));
      assert.equal(result.finalText, "from the file");
      assert.equal(result.stats?.tokens.total, 10);
    } finally {
      if (prev === undefined) delete process.env[SCRIPT_FILE_ENV];
      else process.env[SCRIPT_FILE_ENV] = prev;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
