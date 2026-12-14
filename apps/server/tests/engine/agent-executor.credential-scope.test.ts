/**
 * Seam: which model credential a container sandbox holds, and where.
 *
 * - The container env carries NO provider key: every process in it inherits
 *   that env, so a key there is readable by the model's shell, repo tests and
 *   every bash/script phase.
 * - Each agent turn gets the credential for ITS OWN model and nothing else, on
 *   `RunAgentOpts.credentialEnv`. A fan-out session resolves per turn.
 * - Commands get no credential at all.
 * - A credential that comes back through the event stream or command output is
 *   masked before the transcript, the result or a log sees it.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeAgent, executeCommand, withAgentSession } from "#src/engine/agent-executor.js";
import { FakeSandbox, type SandboxEvent } from "#src/sandbox/sandbox.js";
import { REDACTED, registerSecret, resetSecretsForTest } from "#src/security/secret-redaction.js";

const ANTHROPIC_KEY = "sk-ant-scope-test-0123456789";
const OPENAI_KEY = "sk-openai-scope-test-0123456789";
const savedEnv = { ...process.env };

let stateDir: string;
let sessionsDir: string;

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY;
  process.env.OPENAI_API_KEY = OPENAI_KEY;
  delete process.env.ANTHROPIC_OAUTH_TOKEN;
  stateDir = mkdtempSync(join(tmpdir(), "ll-cred-scope-"));
  sessionsDir = join(stateDir, "agent-sessions");
  mkdirSync(join(sessionsDir, "projects"), { recursive: true });
});
afterEach(() => {
  process.env = { ...savedEnv };
  resetSecretsForTest();
  rmSync(stateDir, { recursive: true, force: true });
});

function expectNoKeyIn(env: Record<string, string> | undefined) {
  for (const [k, v] of Object.entries(env ?? {})) {
    expect(`${k}=${v}`).not.toContain(ANTHROPIC_KEY);
    expect(`${k}=${v}`).not.toContain(OPENAI_KEY);
  }
}

describe("credential scope (docker)", () => {
  it("hands the turn only its own model's key, and the container env none", async () => {
    const fake = new FakeSandbox({ returnRunResult: { success: true } as any });
    await executeAgent(
      "noop",
      { sandbox: "docker", stateDir, sessionsDir, model: "openai/gpt-5.5" },
      { sandboxFactory: fake.asFactory() },
    );
    expect(fake.receivedAgentOpts?.credentialEnv).toEqual({ OPENAI_API_KEY: OPENAI_KEY });
    expectNoKeyIn(fake.env);
    expectNoKeyIn(fake.receivedAgentOpts?.sandboxEnv);
  });

  it("resolves per turn in a shared session, so each branch gets its own model's key", async () => {
    const fake = new FakeSandbox({ returnRunResult: { success: true } as any });
    const seen: Array<Record<string, string> | undefined> = [];
    await withAgentSession(
      { sandbox: "docker", stateDir, sessionsDir, model: "anthropic/claude-sonnet-5-5" },
      { sandboxFactory: fake.asFactory() },
      async (session) => {
        for (const model of ["anthropic/claude-sonnet-5-5", "openai/gpt-5.5"]) {
          await session.runAgent("noop", { sandbox: "docker", stateDir, sessionsDir, model });
          seen.push(fake.receivedAgentOpts?.credentialEnv);
        }
      },
    );
    expect(seen).toEqual([{ ANTHROPIC_API_KEY: ANTHROPIC_KEY }, { OPENAI_API_KEY: OPENAI_KEY }]);
    expectNoKeyIn(fake.env);
  });

  it("gives a command no credential at all", async () => {
    const fake = new FakeSandbox();
    await executeCommand(
      { kind: "bash", command: "true" },
      { sandbox: "docker", stateDir, sessionsDir, model: "openai/gpt-5.5" },
      { sandboxFactory: fake.asFactory(), writeSession: false },
    );
    expectNoKeyIn(fake.env);
    expectNoKeyIn(fake.receivedCommandOpts?.sandboxEnv);
  });

  it("attaches nothing on an in-process backend, whose model call runs host-side", async () => {
    const fake = new FakeSandbox({ returnRunResult: { success: true } as any });
    await executeAgent(
      "noop",
      { sandbox: "none", stateDir, sessionsDir, model: "openai/gpt-5.5" },
      { sandboxFactory: fake.asFactory() },
    );
    expect(fake.receivedAgentOpts?.credentialEnv).toBeUndefined();
    expectNoKeyIn(fake.env);
  });
});

describe("credential redaction", () => {
  function transcript(): string {
    const projectsDir = join(sessionsDir, "projects");
    if (!existsSync(projectsDir)) return "";
    return readdirSync(projectsDir)
      .flatMap((slug) => readdirSync(join(projectsDir, slug)).map((f) => join(projectsDir, slug, f)))
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => readFileSync(f, "utf8"))
      .join("");
  }

  it("masks a key the agent printed, in the result and the transcript", async () => {
    // The model's shell ran `env`: the key comes back as tool output and as text.
    const leaked = `OPENAI_API_KEY=${OPENAI_KEY}`;
    const events: SandboxEvent[] = [
      { type: "session", id: "sess-leak" },
      {
        type: "message_end",
        message: {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "bash",
          content: [{ type: "text", text: leaked }],
        },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `found ${leaked}` }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
        },
      },
      { type: "agent_end", messages: [] },
    ];
    const fake = new FakeSandbox({ events });
    const result = await executeAgent(
      "noop",
      { sandbox: "docker", stateDir, sessionsDir, model: "openai/gpt-5.5" },
      { sandboxFactory: fake.asFactory() },
    );
    expect(result.output).toBe(`found OPENAI_API_KEY=${REDACTED}`);
    await new Promise((r) => setTimeout(r, 50)); // the shim flushes asynchronously
    const t = transcript();
    expect(t).toContain(REDACTED);
    expect(t).not.toContain(OPENAI_KEY);
  });

  it("masks a key in a failed run's error", async () => {
    registerSecret(OPENAI_KEY);
    const fake = new FakeSandbox({ throwOnRunAgent: new Error(`exit 1: Authorization: Bearer ${OPENAI_KEY}`) });
    const result = await executeAgent(
      "noop",
      { sandbox: "docker", stateDir, sessionsDir, model: "openai/gpt-5.5" },
      { sandboxFactory: fake.asFactory() },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain(REDACTED);
    expect(result.error).not.toContain(OPENAI_KEY);
  });

  it("masks a key in command output", async () => {
    registerSecret(ANTHROPIC_KEY);
    const fake = new FakeSandbox({
      commandResult: { exitCode: 0, stdout: `ANTHROPIC_API_KEY=${ANTHROPIC_KEY}\n`, stderr: "", timedOut: false },
    });
    const result = await executeCommand(
      { kind: "bash", command: "env" },
      { sandbox: "docker", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );
    expect(result.output).not.toContain(ANTHROPIC_KEY);
    expect(result.output).toContain(REDACTED);
    expect(transcript()).not.toContain(ANTHROPIC_KEY);
  });
});
