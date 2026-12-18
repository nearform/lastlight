/**
 * Orchestration coverage via the {@link FakeSandbox} adapter.
 *
 * Before the Sandbox port existed, the ~300 lines of skill-staging /
 * artifact-harvest / event-loop / fallback orchestration only ran under the
 * `RUN_SANDBOX_IT` / `RUN_SMOL_IT` integration tests, which skip by default —
 * so `npm test` never exercised them. The FakeSandbox replays canned pi events
 * through the real orchestrator, so these flows now run in CI without Docker or
 * a VM.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { executeAgent, executeCommand } from "#src/engine/agent-executor.js";
import { FakeSandbox, type SandboxEvent } from "#src/sandbox/sandbox.js";
import { QuotaExceededError } from "#src/sandbox/k8s/quota.js";
import { BuildAssetStore } from "#src/state/build-assets.js";
import { configureWorkflowAssets } from "#src/workflows/loader.js";

/** Poll a predicate for up to `timeoutMs` — the agent-path shim flushes its
 * jsonl fire-and-forget (`void shim.flush()`), so the write lands just after
 * executeAgent resolves. */
async function waitFor(pred: () => boolean, timeoutMs = 1000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return pred();
}

/** A canned event stream for a successful agent run (text answer + agent_end). */
function successEvents(sessionId = "sess-fake"): SandboxEvent[] {
  return [
    { type: "session", id: sessionId },
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
      },
    },
    { type: "agent_end", messages: [] },
  ];
}

describe("Sandbox orchestrator (FakeSandbox)", () => {
  let stateDir: string;
  let sessionsDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ll-orch-"));
    sessionsDir = join(stateDir, "agent-sessions");
  });
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

  it("drives a successful agent run end-to-end (provision → run → finalize → dispose)", async () => {
    const fake = new FakeSandbox({ events: successEvents() });
    const seen: string[] = [];

    const result = await executeAgent(
      "do the thing",
      { sandbox: "none", stateDir, sessionsDir },
      { onSessionId: (id) => seen.push(id), sandboxFactory: fake.asFactory() },
    );

    expect(result.success).toBe(true);
    expect(result.output).toBe("done");
    expect(result.stopReason).toBe("success");
    // Per-message usage flowed through the accumulator into the result.
    expect(result.inputTokens).toBe(100);
    expect(result.outputTokens).toBe(20);
    // The lifecycle ran: one provision, disposed afterwards.
    expect(fake.provisionCalls).toBe(1);
    expect(fake.disposed).toBe(true);
    // The session-id notify fired from the replayed `session` event.
    expect(seen).toEqual(["sess-fake"]);
  });

  it("has the turn's transcript, result line included, on disk when it returns", async () => {
    const fake = new FakeSandbox({ events: successEvents() });

    await executeAgent("do the thing", { sandbox: "none", stateDir, sessionsDir }, { sandboxFactory: fake.asFactory() });

    // Read straight away: a write still in flight would leave the result line out
    // (and a cleanup racing it fails with ENOTEMPTY).
    const projects = join(sessionsDir, "projects");
    const files = readdirSync(projects, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const lines = readFileSync(join(projects, files[0]), "utf-8").trim().split("\n");
    expect(JSON.parse(lines.at(-1)!).type).toBe("result");
  });

  describe("command phases with server-mode build assets", () => {
    const ref = { owner: "acme", repo: "app", issueKey: "issue-7" };
    const doc = `.lastlight/${ref.issueKey}/x.json`;
    const config = () => ({
      sandbox: "none" as const,
      stateDir,
      sessionsDir,
      buildAssets: "server" as const,
      buildAssetsDir: join(stateDir, "build-assets"),
      buildAssetsKey: ref,
    });
    const store = () => new BuildAssetStore(join(stateDir, "build-assets"));

    /** Run an agent phase and return `x.json` as that agent saw it. */
    async function docSeenByAgent(): Promise<string> {
      let seen = "";
      class ReadingSandbox extends FakeSandbox {
        override async runAgent(...args: Parameters<FakeSandbox["runAgent"]>) {
          seen = readFileSync(join(this.hostWorkspaceDir, doc), "utf-8");
          return super.runAgent(...args);
        }
      }
      const fake = new ReadingSandbox({ events: successEvents() });
      const result = await executeAgent("read it", config(), { sandboxFactory: fake.asFactory() });
      expect(result.success).toBe(true);
      return seen;
    }

    it.each([
      { kind: "bash" as const, command: `mkdir -p .lastlight/${ref.issueKey} && printf new > ${doc}` },
      {
        kind: "script" as const,
        name: "facts",
        runtime: "js" as const,
        script: `import { mkdirSync, writeFileSync } from "fs";
mkdirSync(".lastlight/${ref.issueKey}", { recursive: true });
writeFileSync("${doc}", "new");`,
      },
    ])("gives the next agent what a $kind phase wrote, over an older stored copy", async (spec) => {
      store().write(ref, "x.json", "old");
      store().write(ref, "architect-plan.md", "plan");

      const result = await executeCommand(spec, config(), { taskId: "t-write" });

      expect(result.error).toBeUndefined();
      expect(store().read(ref, "x.json")).toBe("new");
      // The command phase never had this doc in its workspace.
      expect(store().read(ref, "architect-plan.md")).toBe("plan");
      expect(await docSeenByAgent()).toBe("new");
    });

    it("keeps what a failing command wrote", async () => {
      const result = await executeCommand(
        { kind: "bash", command: `mkdir -p .lastlight/${ref.issueKey} && printf new > ${doc}; exit 3` },
        config(),
        { taskId: "t-fail" },
      );
      expect(result.success).toBe(false);
      expect(store().read(ref, "x.json")).toBe("new");
    });

    it("leaves a newer stored doc alone when the command didn't touch the workspace copy", async () => {
      const opts = { taskId: "t-reused" };
      await executeCommand(
        { kind: "bash", command: `mkdir -p .lastlight/${ref.issueKey} && printf first > ${doc}` },
        config(),
        opts,
      );
      store().write(ref, "x.json", "newer");

      const result = await executeCommand({ kind: "bash", command: `cat ${doc}` }, config(), opts);

      expect(result.output).toBe("first");
      expect(store().read(ref, "x.json")).toBe("newer");
    });
  });

  describe("sandbox resource usage", () => {
    const usage = { cpuSeconds: 42.5, peakMemoryBytes: 734_003_200, memoryLimitBytes: 8_589_934_592 };

    it("folds the sandbox's usage into an agent phase's result, read before dispose", async () => {
      const fake = new FakeSandbox({ events: successEvents(), usage });
      const result = await executeAgent(
        "do the thing",
        { sandbox: "none", stateDir, sessionsDir },
        { sandboxFactory: fake.asFactory() },
      );
      expect(result).toMatchObject(usage);
      expect(fake.usageReadBeforeDispose).toBe(true);
    });

    it("folds it into a command phase's result too", async () => {
      const fake = new FakeSandbox({ usage });
      const result = await executeCommand(
        { kind: "bash", command: "echo hi" },
        { sandbox: "none", stateDir, sessionsDir },
        { sandboxFactory: fake.asFactory() },
      );
      expect(result).toMatchObject(usage);
      expect(fake.usageReadBeforeDispose).toBe(true);
    });

    it("leaves the fields absent when the backend can't measure", async () => {
      const fake = new FakeSandbox({ events: successEvents() });
      const result = await executeAgent(
        "do the thing",
        { sandbox: "none", stateDir, sessionsDir },
        { sandboxFactory: fake.asFactory() },
      );
      expect(result.cpuSeconds).toBeUndefined();
      expect(result.peakMemoryBytes).toBeUndefined();
    });
  });

  it("emits a session jsonl envelope for the dashboard", async () => {
    const fake = new FakeSandbox({ events: successEvents("sess-jsonl") });
    await executeAgent(
      "do the thing",
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    const projectsDir = join(sessionsDir, "projects");
    const jsonlFiles = (): string[] => {
      if (!existsSync(projectsDir)) return [];
      const out: string[] = [];
      for (const slug of readdirSync(projectsDir)) {
        for (const f of readdirSync(join(projectsDir, slug))) {
          if (f.endsWith(".jsonl")) out.push(join(projectsDir, slug, f));
        }
      }
      return out;
    };
    // The shim flushes asynchronously — poll until the envelope carries the answer.
    expect(
      await waitFor(() => {
        const fs = jsonlFiles();
        return fs.length === 1 && readFileSync(fs[0], "utf8").includes("done");
      }),
    ).toBe(true);
  });

  it("carries the phase's command_policy to agentic-pi and mirrors each decision into the session (#403)", async () => {
    const policy = { install: "block", test: "log", reason: "cite CI" } as const;
    const [session, ...rest] = successEvents("sess-policy");
    const fake = new FakeSandbox({
      events: [
        session,
        { type: "command_policy", action: "block", class: "install", pattern: "js-install", command: "npm ci", sessionId: "sess-policy" },
        ...rest,
      ],
    });
    await executeAgent(
      "do the thing",
      { sandbox: "none", stateDir, sessionsDir, commandPolicy: policy, telemetry: { phaseName: "review" } },
      { sandboxFactory: fake.asFactory() },
    );

    // In-process: the run option. Container backends: the same JSON, as env.
    expect(fake.receivedAgentOpts?.commandPolicy).toEqual(policy);
    expect(JSON.parse(fake.receivedAgentOpts!.sandboxEnv.AGENTIC_PI_COMMAND_POLICY)).toEqual(policy);

    const projectsDir = join(sessionsDir, "projects");
    const transcript = (): string => {
      if (!existsSync(projectsDir)) return "";
      return readdirSync(projectsDir)
        .flatMap((slug) => readdirSync(join(projectsDir, slug)).map((f) => join(projectsDir, slug, f)))
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => readFileSync(f, "utf8"))
        .join("");
    };
    expect(await waitFor(() => transcript().includes('"subtype":"command_policy"'))).toBe(true);
    const line = transcript()
      .split("\n")
      .find((l) => l.includes('"subtype":"command_policy"'))!;
    expect(JSON.parse(line)).toMatchObject({
      role: "system",
      action: "block",
      class: "install",
      pattern: "js-install",
      command: "npm ci",
      content: "⛔ Blocked install command (js-install): npm ci",
    });
  });

  it("sets no policy env when the phase declares none", async () => {
    const fake = new FakeSandbox({ events: successEvents() });
    await executeAgent("x", { sandbox: "none", stateDir, sessionsDir }, { sandboxFactory: fake.asFactory() });
    expect(fake.receivedAgentOpts?.commandPolicy).toBeUndefined();
    expect(fake.receivedAgentOpts?.sandboxEnv).not.toHaveProperty("AGENTIC_PI_COMMAND_POLICY");
  });

  it("converges errors onto the single fallback path", async () => {
    const fake = new FakeSandbox({ throwOnRunAgent: new Error("kaboom in the sandbox") });

    const result = await executeAgent(
      "do the thing",
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("error_sandbox");
    expect(result.error).toContain("kaboom in the sandbox");
    // Even on failure the workspace is disposed (the bracket's finally).
    expect(fake.disposed).toBe(true);
  });

  it("maps a QuotaExceededError to stopReason error_quota on the agent path", async () => {
    const fake = new FakeSandbox({ throwOnRunAgent: new QuotaExceededError("exceeded quota: pods") });

    const result = await executeAgent(
      "do the thing",
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("error_quota");
    expect(result.error).toContain("exceeded quota");
  });

  it("maps a provision-time QuotaExceededError to stopReason error_quota on the agent path", async () => {
    // The pod-create rejection happens during provisioning, OUTSIDE the
    // in-callback runAgent try/catch — it must still surface as an error_quota
    // RESULT (not a throw) so the runner flags backpressure and requeues, rather
    // than the run terminal-failing red.
    const fake = new FakeSandbox({ throwOnProvision: new QuotaExceededError("exceeded quota: pods") });

    const result = await executeAgent(
      "do the thing",
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("error_quota");
    expect(result.error).toContain("exceeded quota");
  });

  it("propagates a generic provision throw on the agent path (not backpressure)", async () => {
    const fake = new FakeSandbox({ throwOnProvision: new Error("docker unavailable") });

    await expect(
      executeAgent(
        "do the thing",
        { sandbox: "none", stateDir, sessionsDir },
        { sandboxFactory: fake.asFactory() },
      ),
    ).rejects.toThrow("docker unavailable");
  });

  it("keeps error_sandbox for a generic sandbox throw on the agent path", async () => {
    const fake = new FakeSandbox({ throwOnRunAgent: new Error("boom") });

    const result = await executeAgent(
      "do the thing",
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    expect(result.stopReason).toBe("error_sandbox");
  });

  it("maps a QuotaExceededError to stopReason error_quota on the command path", async () => {
    const fake = new FakeSandbox({ throwOnRunCommand: new QuotaExceededError("exceeded quota: pods") });

    const result = await executeCommand(
      { kind: "bash", command: "echo hi" },
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("error_quota");
    expect(result.error).toContain("exceeded quota");
  });

  it("computes a strict EgressPolicy by default and passes it at construction", async () => {
    const fake = new FakeSandbox({ events: successEvents() });
    await executeAgent(
      "x",
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    expect(fake.egress?.unrestricted).toBe(false);
    // The default allowlist is non-empty and includes github.com.
    expect(fake.egress?.hosts).toContain("github.com");
  });

  it("computes an unrestricted EgressPolicy for an opted-out phase", async () => {
    const fake = new FakeSandbox({ events: successEvents() });
    await executeAgent(
      "x",
      { sandbox: "none", stateDir, sessionsDir, unrestrictedEgress: true },
      { sandboxFactory: fake.asFactory() },
    );

    expect(fake.egress?.unrestricted).toBe(true);
    expect(fake.egress?.hosts).toEqual([]);
  });

  it("stages the phase's skills for real and hands the dirs to runAgent", async () => {
    // A real skill source on disk — staging copies/symlinks it for real.
    const skillSrc = join(stateDir, "skills", "demo");
    mkdirSync(skillSrc, { recursive: true });
    writeFileSync(join(skillSrc, "SKILL.md"), "# demo\n");

    const fake = new FakeSandbox({ events: successEvents() });
    await executeAgent(
      "x",
      {
        sandbox: "none",
        stateDir,
        sessionsDir,
        skillPaths: [skillSrc],
        telemetry: { phaseName: "architect" },
      },
      { sandboxFactory: fake.asFactory() },
    );

    // Staging ran for real: stageSkillBundle only returns paths after it has
    // created the per-phase bundle (symlink), under the phase key.
    expect(fake.stagedSkillDirs).toHaveLength(1);
    expect(fake.stagedSkillDirs![0]).toContain(join(".lastlight-skills", "architect", "demo"));
    // The same staged dirs were forwarded into the agent run.
    expect(fake.receivedAgentOpts?.skillDirs).toEqual(fake.stagedSkillDirs);
    // The agent cwd matches what provision returned.
    expect(fake.receivedAgentOpts?.agentCwd).toBe(fake.agentCwd);
  });

  it("runs a bash command phase and mirrors it to a session jsonl", async () => {
    const fake = new FakeSandbox({
      commandResult: { exitCode: 0, stdout: "hello\n", stderr: "", timedOut: false },
    });

    const result = await executeCommand(
      { kind: "bash", command: "echo hello" },
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    expect(result.success).toBe(true);
    expect(result.output).toBe("hello"); // trailing newline stripped
    expect(fake.receivedCommand).toBe("echo hello");
    expect(fake.receivedCommandOpts?.cwd).toBe(fake.agentCwd);
    expect(fake.disposed).toBe(true);
    // A user-facing session jsonl was written.
    expect(existsSync(join(sessionsDir, "projects"))).toBe(true);
  });

  it("stages a script file into the workspace and runs the mapped path", async () => {
    const fake = new FakeSandbox({
      commandResult: { exitCode: 0, stdout: "", stderr: "", timedOut: false },
    });

    await executeCommand(
      { kind: "script", script: "console.log(1)", runtime: "js", name: "probe" },
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    // The script ran via the sandbox-mapped absolute path under the workspace.
    // (in-process maps to the host workspace path verbatim).
    expect(fake.receivedCommand).toMatch(/^node .*\.lastlight-scripts\/probe\/script\.mjs$/);
    expect(fake.receivedCommand).toContain(
      join(fake.hostWorkspaceDir, ".lastlight-scripts", "probe", "script.mjs"),
    );
  });

  it("stages a durable script FILE with its inputs beside it and runs it with sh, env on the command", async () => {
    // Read the staged files while the command "runs": the fake disposes its workspace after.
    const staged: Record<string, string> = {};
    class Capturing extends FakeSandbox {
      override async runCommand(...args: Parameters<FakeSandbox["runCommand"]>) {
        const dir = join(this.hostWorkspaceDir, ".lastlight-scripts", "units");
        staged.script = readFileSync(join(dir, "units.sh"), "utf8");
        staged.input = readFileSync(join(dir, "inputs", "PRIOR_REVIEW_FILE"), "utf8");
        return super.runCommand(...args);
      }
    }
    const fake = new Capturing({ commandResult: { exitCode: 0, stdout: "", stderr: "", timedOut: false } });
    await executeCommand(
      {
        kind: "file",
        name: "units",
        path: "pr-review/units.sh",
        source: "#!/bin/sh\necho hi\n",
        env: { SITE_TOP: "4" },
        inputs: { PRIOR_REVIEW_FILE: '{"units":[]}' },
      },
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    const dir = join(fake.hostWorkspaceDir, ".lastlight-scripts", "units");
    expect(fake.receivedCommand).toBe(`sh ${join(dir, "units.sh")}`);
    expect(staged).toEqual({ script: "#!/bin/sh\necho hi\n", input: '{"units":[]}' });
    const env = fake.receivedCommandOpts?.sandboxEnv ?? {};
    expect(env.SITE_TOP).toBe("4");
    expect(env.PRIOR_REVIEW_FILE).toBe(join(dir, "inputs", "PRIOR_REVIEW_FILE"));
  });

  it("refuses a script env name that is not UPPER_SNAKE (it names an input file)", async () => {
    const fake = new FakeSandbox({ commandResult: { exitCode: 0, stdout: "", stderr: "", timedOut: false } });
    await expect(
      executeCommand(
        { kind: "file", name: "x", path: "x.sh", source: "", inputs: { "../evil": "x" } },
        { sandbox: "none", stateDir, sessionsDir },
        { sandboxFactory: fake.asFactory() },
      ),
    ).rejects.toThrow(/UPPER_SNAKE/);
  });

  it("on kubernetes, runs a script file's text as the sh -c body; input files fail fast", async () => {
    const fake = new FakeSandbox({ commandResult: { exitCode: 0, stdout: "", stderr: "", timedOut: false } });
    await executeCommand(
      { kind: "file", name: "gate", path: "fix/push-gate.sh", source: "echo gate\n", env: { A: "1" } },
      { sandbox: "kubernetes", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );
    expect(fake.receivedCommand).toBe("echo gate\n");
    expect(fake.receivedCommandOpts?.sandboxEnv?.A).toBe("1");
    await expect(
      executeCommand(
        { kind: "file", name: "units", path: "pr-review/units.sh", source: "", inputs: { PRIOR_REVIEW_FILE: "{}" } },
        { sandbox: "kubernetes", stateDir, sessionsDir },
        { sandboxFactory: fake.asFactory() },
      ),
    ).rejects.toThrow(/cannot stage/);
  });

  it("rejects a type:script phase on the kubernetes backend with a clear error", async () => {
    // k8s has no host-shared workspace to stage the script into the pod (skills +
    // AGENTS.md reach the pod over HTTP init-fetch channels instead), so the
    // host-side writeFileSync would land on the harness FS and the pod would hit
    // a confusing `No such file or directory`. Fail fast with an actionable
    // message instead. FakeSandbox hands back a REAL host dir regardless of
    // backend, so the write WOULD succeed here if attempted — proving the
    // rejection below is the guard firing, not an ENOENT accident.
    const fake = new FakeSandbox({
      commandResult: { exitCode: 0, stdout: "", stderr: "", timedOut: false },
    });

    await expect(
      executeCommand(
        { kind: "script", script: "console.log(1)", runtime: "js", name: "probe" },
        { sandbox: "kubernetes", stateDir, sessionsDir },
        { sandboxFactory: fake.asFactory() },
      ),
    ).rejects.toThrow(/type:script phases are not yet supported on the kubernetes backend/);

    // Fails fast: it never entered the sandbox bracket, so nothing was provisioned.
    expect(fake.provisionCalls).toBe(0);
  });

  it("allows a type:bash phase on the kubernetes backend (the guard is script-only)", async () => {
    // The guard must be narrow: bash phases stage no file (they run the command
    // directly), so they work on k8s exactly as on every other backend.
    const fake = new FakeSandbox({
      commandResult: { exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false },
    });

    const result = await executeCommand(
      { kind: "bash", command: "echo ok" },
      { sandbox: "kubernetes", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    expect(result.success).toBe(true);
    expect(fake.provisionCalls).toBe(1);
  });

  it("forwards config.githubApiBaseUrl into the command env as GITHUB_API_URL", async () => {
    // The eval harness sets githubApiBaseUrl to the fake GitHub URL. Command/
    // script phases (e.g. pr-review's post-review) must receive it so a
    // GitHub-mutating script hits the fake instead of api.github.com.
    const fake = new FakeSandbox({
      commandResult: { exitCode: 0, stdout: "", stderr: "", timedOut: false },
    });

    await executeCommand(
      { kind: "script", script: "console.log(1)", runtime: "js", name: "post" },
      { sandbox: "none", stateDir, sessionsDir, githubApiBaseUrl: "http://127.0.0.1:5599" },
      { sandboxFactory: fake.asFactory() },
    );

    expect(fake.receivedCommandOpts?.sandboxEnv?.GITHUB_API_URL).toBe("http://127.0.0.1:5599");
  });

  it("injects no GITHUB_API_URL when githubApiBaseUrl is unset (prod parity)", async () => {
    const fake = new FakeSandbox({
      commandResult: { exitCode: 0, stdout: "", stderr: "", timedOut: false },
    });

    await executeCommand(
      { kind: "bash", command: "true" },
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    // No base-url override — so the script falls back to api.github.com with its
    // minted token in prod. (sandboxEnv still carries the git identity, below.)
    expect(fake.receivedCommandOpts?.sandboxEnv?.GITHUB_API_URL).toBeUndefined();
  });

  it("threads git identity into command/script phases (so their commits are attributed)", async () => {
    const fake = new FakeSandbox({
      commandResult: { exitCode: 0, stdout: "", stderr: "", timedOut: false },
    });

    await executeCommand(
      { kind: "bash", command: "git commit -am x" },
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory() },
    );

    // Same agentGitIdentityEnv the agent path gets — a deterministic-phase commit
    // must not be left identity-less. Resolves to the botLogin default in tests.
    const env = fake.receivedCommandOpts?.sandboxEnv;
    expect(env?.GIT_AUTHOR_NAME).toBe("last-light[bot]");
    expect(env?.GIT_COMMITTER_NAME).toBe("last-light[bot]");
  });

  describe("AGENTS.md host write (host-shared backends vs kubernetes)", () => {
    let agentContextRoot: string;

    beforeEach(() => {
      agentContextRoot = mkdtempSync(join(tmpdir(), "ll-agent-ctx-"));
      mkdirSync(join(agentContextRoot, "agent-context"), { recursive: true });
      writeFileSync(join(agentContextRoot, "agent-context", "persona.md"), "BE HELPFUL");
      configureWorkflowAssets({ builtInRoot: agentContextRoot });
    });

    afterEach(() => {
      configureWorkflowAssets();
      rmSync(agentContextRoot, { recursive: true, force: true });
    });

    it("writes AGENTS.md to the host workspace on a host-shared backend", async () => {
      const fake = new FakeSandbox({ events: successEvents() });
      // `dispose()` removes the fake host workspace dir once the run
      // completes, so check the write while the sandbox is still live — the
      // "session" event (first in successEvents()) fires from inside
      // sandbox.runAgent(), after writeAgentsMd already ran.
      let sawDuringRun: { exists: boolean; content: string } | undefined;
      await executeAgent(
        "do the thing",
        { sandbox: "none", stateDir, sessionsDir },
        {
          sandboxFactory: fake.asFactory(),
          onSessionId: () => {
            const agentsMdPath = join(fake.hostWorkspaceDir, "AGENTS.md");
            sawDuringRun = {
              exists: existsSync(agentsMdPath),
              content: existsSync(agentsMdPath) ? readFileSync(agentsMdPath, "utf8") : "",
            };
          },
        },
      );

      expect(sawDuringRun?.exists).toBe(true);
      expect(sawDuringRun?.content).toContain("BE HELPFUL");
    });

    it("skips the host AGENTS.md write on the kubernetes backend (no host-visible workspace)", async () => {
      const fake = new FakeSandbox({ events: successEvents() });
      // Same dispose-timing note as above: check DURING the run, not after —
      // `dispose()` removes the whole fake host dir regardless of whether the
      // write happened, so a post-run check would pass trivially either way.
      let sawDuringRun: boolean | undefined;
      await executeAgent(
        "do the thing",
        { sandbox: "kubernetes", stateDir, sessionsDir },
        {
          sandboxFactory: fake.asFactory(),
          onSessionId: () => {
            // FakeSandbox hands back a REAL host dir regardless of backend, so
            // a write would succeed here if attempted — proving `false` below
            // is a deliberate skip, not an ENOENT accident swallowed silently.
            sawDuringRun = existsSync(join(fake.hostWorkspaceDir, "AGENTS.md"));
          },
        },
      );

      expect(sawDuringRun).toBe(false);
    });
  });

  it("skips the session jsonl when writeSession is false", async () => {
    const fake = new FakeSandbox({
      commandResult: { exitCode: 0, stdout: "ok", stderr: "", timedOut: false },
    });

    const result = await executeCommand(
      { kind: "bash", command: "true" },
      { sandbox: "none", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory(), writeSession: false },
    );

    expect(result.success).toBe(true);
    expect(result.sessionId).toBeUndefined();
    expect(existsSync(join(sessionsDir, "projects"))).toBe(false);
  });
});
