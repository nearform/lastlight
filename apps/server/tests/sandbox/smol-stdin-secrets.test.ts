/**
 * smol: a turn's pi secrets reach `agentic-pi run` as the first line of its
 * stdin (`--stdin-secrets`), never as a `-e`, a `--secret-env`, an argv value
 * or the smolvm CLI's env. Driven through the real driver with a fake spawn.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: vi.fn() };
});
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import { spawn } from "child_process";
import { SmolSandbox } from "#src/sandbox/smol.js";

const mockSpawn = vi.mocked(spawn);

function makeFakeChild() {
  const stdin = { write: vi.fn(), end: vi.fn() };
  const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  return Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: vi.fn() });
}

describe("SmolSandbox.runAgent — pi secrets on stdin", () => {
  const RUN = { timeoutSeconds: 5, gateTimeoutSeconds: 900 };
  let driver: SmolSandbox;
  let child: ReturnType<typeof makeFakeChild>;

  beforeEach(() => {
    vi.clearAllMocks();
    child = makeFakeChild();
    mockSpawn.mockReturnValue(child as unknown as ReturnType<typeof spawn>);
    driver = new SmolSandbox({ env: {}, allowHosts: null } as never);
    (driver as unknown as { machines: Map<string, unknown> }).machines.set("t1", {
      machineName: "m1",
      worktreePath: "/tmp/w",
      hostWorkspace: "/tmp/w",
    });
  });

  async function run(extra: Record<string, unknown>) {
    const p = driver.runAgent("t1", "the prompt", { ...RUN, ...extra });
    process.nextTick(() => child.emit("close", 0));
    await p;
    const [, argv, opts] = mockSpawn.mock.calls[0] as [string, string[], { env: Record<string, string | undefined> }];
    const stdin = child.stdin.write.mock.calls.map((c) => c[0] as string).join("");
    return { argv, env: opts.env, stdin };
  }

  it("writes the frame then the prompt, passes --stdin-secrets, and keeps every secret off argv and env", async () => {
    const secrets = { DOCS_KEY: "docs-secret-smol", LASTLIGHT_MCP_TOKEN_SENTRY: "oauth-tok-smol" };
    const { argv, env, stdin } = await run({ stdinSecrets: secrets, credentialEnv: { ANTHROPIC_API_KEY: "sk-model" } });
    expect(argv).toContain("--stdin-secrets");
    const nl = stdin.indexOf("\n");
    expect(JSON.parse(stdin.slice(0, nl))).toEqual({ env: secrets });
    expect(stdin.slice(nl + 1)).toBe("the prompt");
    const joined = argv.join(" ");
    for (const [k, v] of Object.entries(secrets)) {
      expect(joined).not.toContain(k);
      expect(joined).not.toContain(v);
      expect(env[k]).toBeUndefined();
    }
    // The model credential keeps its own channel.
    expect(argv).toContain("ANTHROPIC_API_KEY=ANTHROPIC_API_KEY");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-model");
  });

  it("frames the agent context with the flag, so nothing is written into the share", async () => {
    const agentContext = { path: "/workspace/AGENTS.md", content: "PERSONA" };
    const { argv, stdin } = await run({ agentContext });
    expect(argv).toContain("--stdin-secrets");
    expect(stdin).toBe(`${JSON.stringify({ agentContext })}\nthe prompt`);
  });

  it("leaves stdin the bare prompt and passes no flag without a pi config", async () => {
    const { argv, stdin } = await run({});
    expect(argv).not.toContain("--stdin-secrets");
    expect(stdin).toBe("the prompt");
  });
});
