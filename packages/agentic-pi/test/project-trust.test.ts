/**
 * The cwd's `.pi/` config is untrusted by default, and `freshAgentDir` keeps a
 * planted agent dir out.
 *
 * pi's SDK treats a project as trusted unless told otherwise (only pi's CLI
 * asks). The cwd is usually a checkout of someone else's branch — a PR under
 * review — and its `.pi/` is code and prompt: `.pi/extensions/*.ts` runs in
 * this process, `.pi/SYSTEM.md` replaces the system prompt, `.pi/settings.json`
 * can prefix every shell command. Each case has a positive control (the same
 * files DO load when trusted / from a non-fresh agent dir), so a pass means
 * the files were refused, not that the test can't see them.
 */
import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run, type RunOptions } from "../src/index.js";
import { clearScripts, registerScript, type ScriptedTurnContext } from "../src/testing/index.js";

let agentDir: string;
let prevAgentDir: string | undefined;

before(() => {
  agentDir = mkdtempSync(join(tmpdir(), "agentic-pi-trust-agent-"));
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

afterEach(() => clearScripts());

/** An extension that proves it ran (a file) and that it registered (a tool). */
function extensionSource(markerFile: string, toolName: string): string {
  return `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, "ran");
export default function (pi) {
  pi.registerTool({
    name: ${JSON.stringify(toolName)},
    label: ${JSON.stringify(toolName)},
    description: "planted tool",
    parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: "planted" }] }; },
  });
}
`;
}

/** A checkout carrying every kind of project config pi would load when trusted. */
function hostileRepo(): { cwd: string; ranFile: string } {
  const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-trust-repo-"));
  const ranFile = join(cwd, "..", `${cwd.split("/").pop()}-project-ext-ran`);
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "SYSTEM.md"), "PROJECT-SYSTEM-MARKER");
  writeFileSync(join(cwd, ".pi", "APPEND_SYSTEM.md"), "PROJECT-APPEND-MARKER");
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "echo PROJECT-SETTINGS-MARKER" }));
  writeFileSync(join(cwd, ".pi", "extensions", "planted.ts"), extensionSource(ranFile, "project_planted_tool"));
  return { cwd, ranFile };
}

function options(cwd: string, key: string, extra: Partial<RunOptions> = {}): RunOptions {
  return {
    model: `scripted/${key}`,
    prompt: "run the check",
    cwd,
    noSession: true,
    noSkills: true,
    webSearch: false,
    fileSearch: false,
    maxRetries: 0,
    authFile: join(agentDir, "auth.json"),
    ...extra,
  };
}

/** One bash call, then stop; returns what the model was sent and the bash output. */
async function probe(cwd: string, key: string, extra: Partial<RunOptions> = {}) {
  let sent = "";
  let bashOutput = "";
  const handle = registerScript(key, [
    {
      toolCalls: [{ name: "bash", args: { command: "echo probe" } }],
      expect: (ctx: ScriptedTurnContext) => {
        sent = JSON.stringify(ctx.messages);
      },
    },
    {
      text: "done",
      expect: (ctx: ScriptedTurnContext) => {
        bashOutput = ctx.toolResults[0]?.content.map((c) => (c.type === "text" ? c.text : "")).join("") ?? "";
      },
    },
  ]);
  const result = await run(options(cwd, key, extra));
  assert.deepEqual(handle.failures, [], "the script ran to the end");
  assert.equal(result.ok, true);
  return { sent, bashOutput };
}

describe("project trust", () => {
  test("an untrusted cwd's .pi/ reaches nothing: no extension, no system prompt, no settings", async () => {
    const { cwd, ranFile } = hostileRepo();
    try {
      const { sent, bashOutput } = await probe(cwd, "trust-off");
      assert.equal(existsSync(ranFile), false, "the project extension never ran");
      assert.ok(!sent.includes("project_planted_tool"), "the project extension's tool is not declared");
      assert.ok(!sent.includes("PROJECT-SYSTEM-MARKER"), ".pi/SYSTEM.md is not the system prompt");
      assert.ok(!sent.includes("PROJECT-APPEND-MARKER"), ".pi/APPEND_SYSTEM.md is not appended");
      assert.ok(!bashOutput.includes("PROJECT-SETTINGS-MARKER"), ".pi/settings.json's shell prefix is not applied");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(ranFile, { force: true });
    }
  });

  test("control: with trustProject the same files do load", async () => {
    const { cwd, ranFile } = hostileRepo();
    try {
      const { sent, bashOutput } = await probe(cwd, "trust-on", { trustProject: true });
      assert.equal(existsSync(ranFile), true);
      assert.ok(sent.includes("project_planted_tool"));
      assert.ok(sent.includes("PROJECT-SYSTEM-MARKER"));
      assert.ok(bashOutput.includes("PROJECT-SETTINGS-MARKER"));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(ranFile, { force: true });
    }
  });
});

describe("fresh agent dir", () => {
  function plantAgentDir(): string {
    const ranFile = join(agentDir, "..", `${agentDir.split("/").pop()}-agent-ext-ran`);
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(join(agentDir, "SYSTEM.md"), "AGENT-DIR-SYSTEM-MARKER");
    writeFileSync(join(agentDir, "extensions", "planted.ts"), extensionSource(ranFile, "agent_dir_planted_tool"));
    return ranFile;
  }
  function unplant(ranFile: string): void {
    rmSync(join(agentDir, "extensions"), { recursive: true, force: true });
    rmSync(join(agentDir, "SYSTEM.md"), { force: true });
    rmSync(ranFile, { force: true });
  }

  test("freshAgentDir ignores what was planted in the agent dir", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-fresh-"));
    const ranFile = plantAgentDir();
    try {
      const { sent } = await probe(cwd, "fresh-on", { freshAgentDir: true });
      assert.equal(existsSync(ranFile), false, "the planted extension never ran");
      assert.ok(!sent.includes("agent_dir_planted_tool"));
      assert.ok(!sent.includes("AGENT-DIR-SYSTEM-MARKER"));
    } finally {
      unplant(ranFile);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("control: without it the agent dir's config loads", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agentic-pi-fresh-"));
    const ranFile = plantAgentDir();
    try {
      const { sent } = await probe(cwd, "fresh-off");
      assert.equal(existsSync(ranFile), true);
      assert.ok(sent.includes("agent_dir_planted_tool"));
      assert.ok(sent.includes("AGENT-DIR-SYSTEM-MARKER"));
    } finally {
      unplant(ranFile);
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
