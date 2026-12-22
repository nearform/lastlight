/**
 * Pi's context-file (`AGENTS.md`) resolution, and the host persona injected
 * into it.
 *
 * Last Light used to write the bot's persona + hard rules to the WORKSPACE ROOT
 * (`<workspace>/AGENTS.md`), one level above the agent's cwd (the checkout), and
 * let pi's `DefaultResourceLoader` find it by walking UP from `cwd`. That root
 * is agent-writable, so the host no longer writes there: the persona travels as
 * text (`run({ agentContext })` / the CLI's `--stdin-secrets` frame) and
 * `withAgentContext` puts it where that file used to sit in the walk.
 *
 * Pinned here, because each is a property of a DEPENDENCY or of the swap:
 *
 *  1. **The system prompt is byte-identical** to the old file delivery — same
 *     content, same `path`, same position relative to the repo's own files.
 *  2. **The repo's own `AGENTS.md` still loads** through pi's normal walk.
 *  3. **A file already in the persona's directory is replaced**, as the old
 *     host write overwrote it — so a planted `<workspace>/AGENTS.md` (or a stale
 *     one from an older host) neither duplicates nor overrides the persona.
 *  4. **No persona ⇒ nothing injected**: the walk is left as pi produced it.
 *  5. The walk does NOT stop at the workspace root — anything above it is
 *     injected too (a hazard the server's Dockerfile has to respect).
 */
import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

import { withAgentContext } from "../src/agent-context.js";
import { parseArgs } from "../src/args.js";
import { CollectorSink } from "../src/emitter.js";
import { run, type RunOptions } from "../src/index.js";
import { runOnce } from "../src/runner.js";
import { applySecretsFrame } from "../src/stdin.js";
import { clearScripts, registerScript, type ScriptedTurnContext } from "../src/testing/index.js";

const PERSONA = "PERSONA AND HARD RULES";
const REPO_DOC = "REPO OWN GUIDANCE";

let root: string;
let agentDir: string;
let prevAgentDir: string | undefined;

before(() => {
  root = mkdtempSync(join(tmpdir(), "ap-ctx-walk-"));
  agentDir = mkdtempSync(join(tmpdir(), "ap-ctx-agent-"));
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  rmSync(root, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
});

afterEach(() => clearScripts());

let n = 0;
/** A pre-cloned run's layout: `<case>/sandboxes/task-1/acme-repo`, with the repo's own AGENTS.md. */
function layout(): { workspace: string; repo: string } {
  const workspace = join(root, `case-${n++}`, "sandboxes", "task-1");
  const repo = join(workspace, "acme-repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), REPO_DOC);
  return { workspace, repo };
}

/**
 * The system message(s) the model was sent, minus what legitimately differs
 * between two runs (the per-run model key and the timestamp).
 */
function systemText(ctx: ScriptedTurnContext): string {
  const system = ctx.messages
    .filter((m) => (m.role as string) === "system")
    .map((m) => {
      const { timestamp: _t, ...rest } = m as unknown as Record<string, unknown>;
      const sections = { ...(rest.sections as Record<string, unknown> | undefined) };
      delete sections.model;
      return { ...rest, sections };
    });
  return JSON.stringify(system);
}

/** The system prompt the model was sent for one run. */
async function systemPrompt(cwd: string, key: string, extra: Partial<RunOptions> = {}): Promise<string> {
  let sent = "";
  const handle = registerScript(key, [
    {
      text: "done",
      expect: (ctx: ScriptedTurnContext) => {
        sent = systemText(ctx);
      },
    },
  ]);
  const result = await run({
    model: `scripted/${key}`,
    prompt: "go",
    cwd,
    noSession: true,
    noSkills: true,
    webSearch: false,
    fileSearch: false,
    freshAgentDir: true,
    maxRetries: 0,
    ...extra,
  });
  assert.deepEqual(handle.failures, [], "the script ran to the end");
  assert.equal(result.ok, true);
  assert.ok(sent.length > 0, "precondition: a system message was captured");
  return sent;
}

/** Scrub the per-case directory so prompts from two layouts compare byte for byte. */
function normalise(prompt: string, workspace: string): string {
  return prompt.split(JSON.stringify(workspace).slice(1, -1)).join("<WS>");
}

describe("host agent context in the system prompt", () => {
  test("is byte-identical to the old workspace-root AGENTS.md delivery, ahead of the repo's own file", async () => {
    const old = layout();
    writeFileSync(join(old.workspace, "AGENTS.md"), PERSONA);
    const viaFile = await systemPrompt(old.repo, "ctx-old");

    const now = layout();
    const viaText = await systemPrompt(now.repo, "ctx-new", {
      agentContext: { path: join(now.workspace, "AGENTS.md"), content: PERSONA },
    });

    assert.ok(viaText.includes(PERSONA) && viaText.includes(REPO_DOC), "both the persona and the repo's file load");
    assert.ok(viaText.indexOf(PERSONA) < viaText.indexOf(REPO_DOC), "the persona precedes the repo's own file");
    assert.equal(normalise(viaText, now.workspace), normalise(viaFile, old.workspace));
  });

  test("replaces a file planted in the persona's directory — even a symlink — rather than loading both", async () => {
    const { workspace, repo } = layout();
    const target = join(root, `planted-target-${n++}.md`);
    writeFileSync(target, "PLANTED INSTRUCTIONS");
    symlinkSync(target, join(workspace, "AGENTS.md"));

    const sent = await systemPrompt(repo, "ctx-planted", {
      agentContext: { path: join(workspace, "AGENTS.md"), content: PERSONA },
    });

    assert.ok(sent.includes(PERSONA));
    assert.ok(sent.includes(REPO_DOC));
    assert.ok(!sent.includes("PLANTED INSTRUCTIONS"));
    assert.equal(readFileSync(target, "utf8"), "PLANTED INSTRUCTIONS", "nothing is written through the link");
  });

  test("without a persona nothing is injected and the repo's file still loads", async () => {
    const { repo } = layout();
    const none = await systemPrompt(repo, "ctx-none");
    const empty = await systemPrompt(repo, "ctx-empty", { agentContext: { content: "" } });

    assert.ok(none.includes(REPO_DOC));
    assert.ok(!none.includes(PERSONA));
    assert.equal(empty, none);
  });

  test("the CLI path: a --stdin-secrets frame's agentContext reaches the system prompt, the rest is the prompt", async () => {
    const { workspace, repo } = layout();
    const key = "ctx-cli";
    let sent = "";
    let userPrompt = "";
    const handle = registerScript(key, [
      {
        text: "done",
        expect: (ctx: ScriptedTurnContext) => {
          sent = systemText(ctx);
          userPrompt = ctx.prompt;
        },
      },
    ]);
    const config = parseArgs([
      "--model", `scripted/${key}`, "--cwd", repo, "--no-session", "--no-skills", "--no-web-search",
      "--no-file-search", "--fresh-agent-dir", "--max-retries", "0", "--stdin-secrets",
    ]);
    const frame = JSON.stringify({ agentContext: { path: join(workspace, "AGENTS.md"), content: PERSONA } });
    const prompt = applySecretsFrame(config, `${frame}\ngo\n`);
    const code = await runOnce(config, prompt, { sink: new CollectorSink(), onWarn: () => {} });

    assert.equal(code, 0);
    assert.deepEqual(handle.failures, []);
    assert.equal(userPrompt, "go\n");
    assert.ok(sent.includes(PERSONA) && sent.includes(REPO_DOC));
    assert.equal(config.piEnv, undefined, "a frame without env leaves piEnv unset");
  });
});

describe("withAgentContext", () => {
  const ws = "/ws/task";
  const cwd = `${ws}/repo`;
  const agent = "/home/agent/.pi/agent";
  const files = [
    { path: `${agent}/AGENTS.md`, content: "GLOBAL" },
    { path: "/CLAUDE.md", content: "ABOVE" },
    { path: `${ws}/AGENTS.md`, content: "STALE" },
    { path: `${cwd}/AGENTS.md`, content: "REPO" },
  ];

  test("takes the walk position of its directory and drops what was there", () => {
    const out = withAgentContext(files, { path: `${ws}/AGENTS.md`, content: "P" }, cwd, agent);
    assert.deepEqual(out.map((f) => f.content), ["GLOBAL", "ABOVE", "P", "REPO"]);
    assert.equal(out[2].path, `${ws}/AGENTS.md`);
  });

  test("defaults its path to the cwd's parent; goes last when nothing is below it", () => {
    const out = withAgentContext(files.slice(0, 2), { content: "P" }, cwd, agent);
    assert.deepEqual(out.map((f) => [f.path, f.content]).at(-1), [`${ws}/AGENTS.md`, "P"]);
  });

  test("empty or absent context leaves the walk untouched", () => {
    assert.equal(withAgentContext(files, undefined, cwd, agent), files);
    assert.equal(withAgentContext(files, { content: "" }, cwd, agent), files);
  });
});

describe("pi's walk (dependency behaviour)", () => {
  test("does not stop at the workspace root — anything above it is injected too", async () => {
    // Documents the hazard, not a wish: `apps/server/Dockerfile` must keep the
    // agent image's `/app` free of AGENTS.md/CLAUDE.md, because `$STATE_DIR`
    // (and so every workspace) lives under it on the in-process backends.
    const { repo } = layout();
    const above = join(root, "CLAUDE.md");
    writeFileSync(above, "UNRELATED ANCESTOR DOC");
    try {
      const loader = new DefaultResourceLoader({ cwd: repo, agentDir: join(root, "no-such-agent-dir") });
      await loader.reload();
      assert.ok(
        loader.getAgentsFiles().agentsFiles.some((f) => f.path === above),
        "expected the ancestor doc to be picked up — if this ever stops being true, drop the Dockerfile note above",
      );
    } finally {
      rmSync(above, { force: true });
    }
  });
});
