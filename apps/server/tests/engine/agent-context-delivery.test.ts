/**
 * Agent-context delivery — one composition, handed to agentic-pi as TEXT on
 * every backend (issue #180 for the composition).
 *
 * The run's persona + hard rules travel in `RunAgentOpts.agentContext` (the
 * in-process `run({ agentContext })`, the container backends' stdin frame),
 * with the sandbox path of the workspace root's `AGENTS.md` as its notional
 * location. The harness never writes the file: the workspace root is writable
 * by the agent, and a write there would follow whatever link was planted in its
 * place. These tests pin WHAT is handed over and that nothing lands on disk.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, lstatSync, readFileSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { executeAgent } from "#src/engine/agent-executor.js";
import { FakeSandbox, type ProvisionResult, type PrePopulateSpec, type SandboxEvent } from "#src/sandbox/sandbox.js";
import { configureWorkflowAssets, loadAgentContext } from "#src/workflows/loader.js";

/** Minimal successful stream — the `session` event fires from inside
 *  `runAgent`, i.e. while the fake workspace still exists. */
function successEvents(): SandboxEvent[] {
  return [
    { type: "session", id: "sess-ctx" },
    { type: "agent_end", messages: [] },
  ];
}

/** A workspace whose root already holds an `AGENTS.md` symlink, as one left by an earlier phase. */
class PlantedSandbox extends FakeSandbox {
  constructor(private readonly target: string) {
    super({ events: successEvents() });
  }
  override async provision(pre?: PrePopulateSpec): Promise<ProvisionResult> {
    const prov = await super.provision(pre);
    symlinkSync(this.target, join(prov.hostWorkspaceDir, "AGENTS.md"));
    return prov;
  }
}

describe("agent-context delivery", () => {
  let stateDir: string;
  let sessionsDir: string;
  let contextRoot: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ll-ctx-delivery-"));
    sessionsDir = join(stateDir, "agent-sessions");
    contextRoot = mkdtempSync(join(tmpdir(), "ll-ctx-operator-"));
    mkdirSync(join(contextRoot, "agent-context"), { recursive: true });
    writeFileSync(join(contextRoot, "agent-context", "security.md"), "OPERATOR SECURITY RULES");
    configureWorkflowAssets({ builtInRoot: contextRoot });
  });

  afterEach(() => {
    configureWorkflowAssets();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(contextRoot, { recursive: true, force: true });
  });

  /** Run one agent turn; report whether the workspace held an `AGENTS.md` entry while it was live. */
  async function runOnce(fake: FakeSandbox, config: Parameters<typeof executeAgent>[1]): Promise<{ onDisk: boolean }> {
    let onDisk = false;
    await executeAgent("do the thing", { stateDir, sessionsDir, ...config }, {
      sandboxFactory: fake.asFactory(),
      onSessionId: () => {
        onDisk = existsSync(join(fake.hostWorkspaceDir, "AGENTS.md"));
      },
    });
    return { onDisk };
  }

  for (const backend of ["none", "gondolin", "docker", "smol", "kubernetes"] as const) {
    it(`${backend}: hands the run's composed context to the agent as text, and writes no AGENTS.md`, async () => {
      const composed = "OPERATOR SECURITY RULES\n\n---\n\nREPO CONVENTIONS";
      const fake = new FakeSandbox({ events: successEvents() });

      const { onDisk } = await runOnce(fake, { sandbox: backend, agentContext: composed });

      expect(fake.receivedAgentOpts?.agentContext).toEqual({
        path: fake.sandboxPathFor("AGENTS.md"),
        content: composed,
      });
      // FakeSandbox hands back a REAL host dir on every backend, so a write
      // would have succeeded here: `false` is the harness not writing.
      expect(onDisk).toBe(false);
    });
  }

  it("falls back to the module-level composition when the run supplied none", async () => {
    const fake = new FakeSandbox({ events: successEvents() });

    await runOnce(fake, { sandbox: "none" });

    // Byte-identical to what every run delivered before the seam existed.
    expect(fake.receivedAgentOpts?.agentContext?.content).toBe(loadAgentContext());
    expect(fake.receivedAgentOpts?.agentContext?.content).toBe("OPERATOR SECURITY RULES");
  });

  it("an empty context is no context", async () => {
    configureWorkflowAssets({ builtInRoot: mkdtempSync(join(tmpdir(), "ll-ctx-empty-")) });
    const fake = new FakeSandbox({ events: successEvents() });

    await runOnce(fake, { sandbox: "docker" });

    expect(fake.receivedAgentOpts?.agentContext).toBeUndefined();
  });

  it("leaves an AGENTS.md symlink planted in the workspace root alone — never written through", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ll-ctx-outside-"));
    const target = join(outside, "harness-file");
    writeFileSync(target, "HARNESS STATE");
    try {
      const fake = new PlantedSandbox(target);
      let linkStillThere = false;
      await executeAgent("do the thing", { stateDir, sessionsDir, sandbox: "docker" }, {
        sandboxFactory: fake.asFactory(),
        onSessionId: () => {
          linkStillThere = lstatSync(join(fake.hostWorkspaceDir, "AGENTS.md")).isSymbolicLink();
        },
      });

      expect(readFileSync(target, "utf8")).toBe("HARNESS STATE");
      expect(linkStillThere).toBe(true);
      expect(fake.receivedAgentOpts?.agentContext?.content).toBe("OPERATOR SECURITY RULES");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
