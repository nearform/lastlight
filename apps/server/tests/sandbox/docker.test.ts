import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawn: vi.fn(),
    // create() runs `docker run` via execFileSync and polls readiness via
    // execFile (promisified). Stub both so create() can be exercised without a
    // real docker daemon.
    execFileSync: vi.fn().mockReturnValue("container-xyz\n"),
    execFile: vi.fn((_cmd: string, _args: string[], opts: unknown, cb?: unknown) => {
      const done = (typeof opts === "function" ? opts : cb) as (e: unknown, r: unknown) => void;
      done(null, { stdout: "", stderr: "" });
    }),
  };
});

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return { ...actual, existsSync: vi.fn().mockReturnValue(true), readFileSync: vi.fn().mockReturnValue("{}") };
});

// docker.ts now logs via the pino LoggerPort instead of console — mock the
// logger module so the suite's stderr stays free of real pino JSON (no
// assertions here depend on the logged content).
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

import { spawn, execFile, execFileSync } from "child_process";
import { DockerSandbox, pkgCacheVolume, repoCacheVolume, TERMINATE_AGENT_SCRIPT, TERMINATE_AGENT_TIMEOUT_MS } from "#src/sandbox/docker.js";
import { pkgCacheFor, repoCacheFor } from "#src/sandbox/index.js";

const mockSpawn = vi.mocked(spawn);
const mockExecFileSync = vi.mocked(execFileSync);
const mockExecFile = vi.mocked(execFile);

function makeFakeChild() {
  const stdin = { write: vi.fn(), end: vi.fn() };
  const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: vi.fn() });
  return child as unknown as ReturnType<typeof spawn> & {
    stdin: typeof stdin;
    stdout: typeof stdout;
    stderr: typeof stderr;
  };
}

describe("DockerSandbox.runAgent — prompt via stdin, not shell arg", () => {
  // Both budgets are resolved from config by the orchestrator (issue #385) —
  // the driver has no default of its own, so every call supplies them.
  const RUN = { timeoutSeconds: 5, gateTimeoutSeconds: 900 };
  let manager: DockerSandbox;
  let fakeChild: ReturnType<typeof makeFakeChild>;

  beforeEach(() => {
    vi.clearAllMocks();
    fakeChild = makeFakeChild();
    mockSpawn.mockReturnValue(fakeChild as unknown as ReturnType<typeof spawn>);

    manager = new DockerSandbox({
      imageName: "test-image",
      env: {},
    });
    (manager as unknown as { activeContainers: Map<string, unknown> })
      .activeContainers.set("task-001", {
        containerId: "abc123",
        containerName: "test-container",
        worktreePath: "/tmp/work",
      });
  });

  it("spawn is called with stdin: 'pipe'", async () => {
    const runPromise = manager.runAgent("task-001", "hello world", RUN);
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    const spawnOpts = mockSpawn.mock.calls[0][2] as { stdio: unknown[] };
    expect(spawnOpts.stdio[0]).toBe("pipe");
  });

  it("prompt is written to child.stdin", async () => {
    const prompt = "Do something dangerous'; rm -rf /; echo '";
    const runPromise = manager.runAgent("task-001", prompt, RUN);
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    expect(fakeChild.stdin.write).toHaveBeenCalledWith(prompt);
    expect(fakeChild.stdin.end).toHaveBeenCalled();
  });

  it("prompt is not embedded in the docker exec args", async () => {
    const prompt = "secret'; rm -rf /;'";
    const runPromise = manager.runAgent("task-001", prompt, RUN);
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    const dockerArgs = (mockSpawn.mock.calls[0][1] as string[]).join(" ");
    expect(dockerArgs).not.toContain(prompt);
    expect(dockerArgs).not.toContain("rm -rf");
  });

  it("docker exec args contain -i flag for stdin", async () => {
    const runPromise = manager.runAgent("task-001", "test prompt", RUN);
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    const dockerArgs = mockSpawn.mock.calls[0][1] as string[];
    expect(dockerArgs).toContain("-i");
  });

  it("agentic-pi command runs in --sandbox none mode and does not embed the prompt", async () => {
    const runPromise = manager.runAgent("task-001", "test prompt", RUN);
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    const dockerArgs = mockSpawn.mock.calls[0][1] as string[];
    const shCmd = dockerArgs[dockerArgs.length - 1];
    expect(shCmd).toContain("agentic-pi run");
    expect(shCmd).toContain("--sandbox none");
    expect(shCmd).not.toContain("--no-file-search");
    expect(shCmd).not.toContain("test prompt");
  });

  it("forwards git-identity sandboxEnv via docker exec -e (reaches the agent's git)", async () => {
    const sandboxEnv = {
      GIT_AUTHOR_NAME: "nearform-lastlight[bot]",
      GIT_AUTHOR_EMAIL: "nearform-lastlight[bot]@users.noreply.github.com",
      GIT_COMMITTER_NAME: "nearform-lastlight[bot]",
      GIT_COMMITTER_EMAIL: "nearform-lastlight[bot]@users.noreply.github.com",
    };
    const runPromise = manager.runAgent("task-001", "test prompt", { ...RUN, sandboxEnv });
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    const dockerArgs = mockSpawn.mock.calls[0][1] as string[];
    // Real `-e KEY=VALUE` argv flags — the only channel that reaches the agent
    // process under `--sandbox none` (agentic-pi's --sandbox-env is a no-op there).
    for (const [k, v] of Object.entries(sandboxEnv)) {
      const i = dockerArgs.indexOf("-e");
      expect(i).toBeGreaterThanOrEqual(0);
      expect(dockerArgs).toContain(`${k}=${v}`);
    }
    // Must NOT ride inside the agentic-pi command as --sandbox-env (dropped there).
    const shCmd = dockerArgs[dockerArgs.length - 1];
    expect(shCmd).not.toContain("--sandbox-env");
    expect(shCmd).not.toContain("GIT_AUTHOR_NAME");
  });

  it("passes --profile to agentic-pi when a valid profile is given", async () => {
    const runPromise = manager.runAgent("task-001", "test prompt", { ...RUN, profile: "issues-write" });
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    const dockerArgs = mockSpawn.mock.calls[0][1] as string[];
    const shCmd = dockerArgs[dockerArgs.length - 1];
    expect(shCmd).toContain("--profile issues-write");
  });

  it("always passes the run's gate budget to agentic-pi as --gate-timeout (#385)", async () => {
    const runPromise = manager.runAgent("task-001", "test prompt", { ...RUN, gateTimeoutSeconds: 1234 });
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    const shCmd = (mockSpawn.mock.calls[0][1] as string[]).at(-1)!;
    expect(shCmd).toContain("--gate-timeout 1234");
  });

  it("rounds a fractional gate budget UP — never down (#385)", async () => {
    const runPromise = manager.runAgent("task-001", "test prompt", { ...RUN, gateTimeoutSeconds: 90.5 });
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    expect((mockSpawn.mock.calls[0][1] as string[]).at(-1)).toContain("--gate-timeout 91");
  });

  it("refuses to run without a resolved timeout rather than defaulting to a literal (#385)", async () => {
    await expect(
      manager.runAgent("task-001", "test prompt", { gateTimeoutSeconds: 900 } as never),
    ).rejects.toThrow(/timeoutSeconds must be a positive number/);
    await expect(
      manager.runAgent("task-001", "test prompt", { timeoutSeconds: 60 } as never),
    ).rejects.toThrow(/gateTimeoutSeconds must be a positive number/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("passes each staged pi extension as --extension, and the pi config off the shell command", async () => {
    const runPromise = manager.runAgent("task-001", "test prompt", {
      ...RUN,
      extensionPaths: ["/home/agent/workspace/.lastlight-pi/review/one.ts", "/home/agent/workspace/.lastlight-pi/review/two"],
      sandboxEnv: { AGENTIC_PI_PI_CONFIG: JSON.stringify({ toolSearch: true, mcpServers: { d: { headers: { K: "${DOCS_KEY}" } } } }) },
    });
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    const dockerArgs = mockSpawn.mock.calls[0][1] as string[];
    const shCmd = dockerArgs.at(-1)!;
    expect(shCmd).toContain(
      "--extension /home/agent/workspace/.lastlight-pi/review/one.ts --extension /home/agent/workspace/.lastlight-pi/review/two",
    );
    // The (secret-free) config is a `-e` value.
    expect(dockerArgs).toContain(`AGENTIC_PI_PI_CONFIG=${JSON.stringify({ toolSearch: true, mcpServers: { d: { headers: { K: "${DOCS_KEY}" } } } })}`);
  });

  it("sends the pi secrets as the first stdin line with --stdin-secrets — never as -e, argv or the exec's env", async () => {
    const secrets = { DOCS_KEY: "docs-secret-value-xyz", LASTLIGHT_MCP_TOKEN_SENTRY: "oauth-tok\nwith-newline" };
    const runPromise = manager.runAgent("task-001", "test prompt", {
      ...RUN,
      credentialEnv: { ANTHROPIC_API_KEY: "model-key" },
      stdinSecrets: secrets,
    });
    process.nextTick(() => fakeChild.emit("close", 0));
    await runPromise;

    const [, dockerArgs, spawnOpts] = mockSpawn.mock.calls[0] as [string, string[], { env?: Record<string, string> }];
    expect(dockerArgs.at(-1)).toContain("--stdin-secrets");
    const written = fakeChild.stdin.write.mock.calls.map((c) => c[0] as string).join("");
    const nl = written.indexOf("\n");
    expect(JSON.parse(written.slice(0, nl))).toEqual({ env: secrets });
    expect(written.slice(nl + 1)).toBe("test prompt");
    for (const name of Object.keys(secrets)) expect(dockerArgs).not.toContain(name);
    const argv = dockerArgs.join(" ");
    expect(argv).not.toContain("docs-secret-value-xyz");
    expect(argv).not.toContain("oauth-tok");
    expect(spawnOpts.env?.DOCS_KEY).toBeUndefined();
    expect(spawnOpts.env?.LASTLIGHT_MCP_TOKEN_SENTRY).toBeUndefined();
    // The model credential keeps its own channel.
    expect(dockerArgs).toContain("ANTHROPIC_API_KEY");
    expect(spawnOpts.env?.ANTHROPIC_API_KEY).toBe("model-key");
  });

  it("sends the flag and an empty frame for a pi config with no secrets, and neither without one", async () => {
    let p = manager.runAgent("task-001", "test prompt", { ...RUN, stdinSecrets: {} });
    process.nextTick(() => fakeChild.emit("close", 0));
    await p;
    expect((mockSpawn.mock.calls[0][1] as string[]).at(-1)).toContain("--stdin-secrets");
    expect(fakeChild.stdin.write).toHaveBeenCalledWith('{"env":{}}\ntest prompt');

    vi.clearAllMocks();
    p = manager.runAgent("task-001", "test prompt", RUN);
    process.nextTick(() => fakeChild.emit("close", 0));
    await p;
    expect((mockSpawn.mock.calls[0][1] as string[]).at(-1)).not.toContain("--stdin-secrets");
    expect(fakeChild.stdin.write).toHaveBeenCalledWith("test prompt");
  });

  it("sends the agent context in the frame with the flag — with or without pi secrets", async () => {
    const agentContext = { path: "/home/agent/workspace/AGENTS.md", content: "PERSONA\nRULES" };
    let p = manager.runAgent("task-001", "test prompt", { ...RUN, agentContext });
    process.nextTick(() => fakeChild.emit("close", 0));
    await p;
    expect((mockSpawn.mock.calls[0][1] as string[]).at(-1)).toContain("--stdin-secrets");
    expect(fakeChild.stdin.write).toHaveBeenCalledWith(`${JSON.stringify({ agentContext })}\ntest prompt`);

    vi.clearAllMocks();
    p = manager.runAgent("task-001", "test prompt", { ...RUN, agentContext, stdinSecrets: { K: "v" } });
    process.nextTick(() => fakeChild.emit("close", 0));
    await p;
    expect(fakeChild.stdin.write).toHaveBeenCalledWith(`${JSON.stringify({ env: { K: "v" }, agentContext })}\ntest prompt`);
  });

  it("refuses a pi secret whose name is not an env var name, without starting anything", async () => {
    await expect(
      manager.runAgent("task-001", "test prompt", { ...RUN, stdinSecrets: { "BAD NAME": "v" } }),
    ).rejects.toThrow(/Refusing pi secret "BAD NAME"/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("refuses an extension path outside the workspace or with shell characters", async () => {
    for (const bad of ["/etc/passwd", "/home/agent/workspace/../x.ts", "/home/agent/workspace/a;rm -rf.ts"]) {
      await expect(
        manager.runAgent("task-001", "test prompt", { ...RUN, extensionPaths: [bad] }),
      ).rejects.toThrow(/Refusing to pass extension/);
    }
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("rejects when profile is not one of the closed set", async () => {
    // The `as any` simulates a value that reached here already erased to
    // `string` (e.g. an untyped caller) — the runtime guard is the last
    // line of defence once `GitAccessProfile` narrowing is bypassed.
    await expect(
      manager.runAgent("task-001", "test prompt", { ...RUN, profile: "admin" as any }),
    ).rejects.toThrow(/Refusing to pass profile "admin"/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe("DockerSandbox.readUsage — the container's own cgroup, read before rm -f", () => {
  const MARKER =
    '{"type":"lastlight_sandbox_usage","usage_usec":"4500000","memory_peak":"734003200","memory_max":"8589934592"}';

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFileSync.mockReturnValue("container-xyz\n");
  });

  async function created(): Promise<DockerSandbox> {
    const manager = new DockerSandbox({ imageName: "img", env: {} });
    await manager.create({
      taskId: "t-usage",
      worktreePath: "/tmp/work",
      workspaceMount: { type: "bind", hostPath: "/tmp/work" },
    });
    return manager;
  }

  it("execs the cgroup snippet in the sandbox container and parses its marker", async () => {
    const manager = await created();
    mockExecFile.mockImplementationOnce(((_cmd: string, _args: string[], opts: unknown, cb?: unknown) => {
      const done = (typeof opts === "function" ? opts : cb) as (e: unknown, r: unknown) => void;
      done(null, { stdout: `${MARKER}\n`, stderr: "" });
    }) as never);

    expect(await manager.readUsage("t-usage")).toEqual({
      cpuSeconds: 4.5,
      peakMemoryBytes: 734003200,
      memoryLimitBytes: 8589934592,
    });
    const exec = mockExecFile.mock.calls.at(-1)!;
    expect(exec[0]).toBe("docker");
    expect((exec[1] as string[]).slice(0, 2)).toEqual(["exec", expect.stringMatching(/^lastlight-sandbox-t-usage-/)]);
  });

  it("reports nothing — never throws — when the exec fails or the container is gone", async () => {
    const manager = await created();
    mockExecFile.mockImplementationOnce(((_cmd: string, _args: string[], opts: unknown, cb?: unknown) => {
      const done = (typeof opts === "function" ? opts : cb) as (e: unknown, r: unknown) => void;
      done(new Error("No such container"), null);
    }) as never);
    expect(await manager.readUsage("t-usage")).toBeUndefined();
    expect(await manager.readUsage("never-created")).toBeUndefined();
  });
});

describe("DockerSandbox.create — per-owner package cache (issue #107)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFileSync.mockReturnValue("container-xyz\n");
  });

  function dockerRunArgv(): string[] {
    const call = mockExecFileSync.mock.calls.find(
      (c) => Array.isArray(c[1]) && (c[1] as string[])[0] === "run",
    );
    return (call?.[1] as string[]) ?? [];
  }

  async function create(pkgCache?: { owner: string }): Promise<string[]> {
    const manager = new DockerSandbox({ imageName: "img", env: {} });
    await manager.create({
      taskId: "repo-1-pr-review",
      worktreePath: "/tmp/work",
      workspaceMount: { type: "bind", hostPath: "/tmp/work" },
      pkgCache,
    });
    return dockerRunArgv();
  }

  it("mounts the owner's own cache volume and wires npm/pnpm/yarn/uv env", async () => {
    const argv = await create({ owner: "acme" });
    expect(argv).toContain(`${pkgCacheVolume("acme")}:/cache`);
    expect(argv).not.toContain("lastlight_pkg-cache:/cache");
    expect(argv).toContain("npm_config_cache=/cache/npm");
    expect(argv).toContain("npm_config_store_dir=/cache/pnpm");
    expect(argv).toContain("YARN_CACHE_FOLDER=/cache/yarn");
    expect(argv).toContain("UV_CACHE_DIR=/cache/uv");
  });

  it("mounts no cache and points no package manager at /cache without an owner (a fork PR)", async () => {
    const argv = await create(undefined);
    expect(argv.some((a) => a.endsWith(":/cache"))).toBe(false);
    expect(argv.some((a) => a.includes("=/cache/"))).toBe(false);
  });

  it("gives two owners two volumes, one owner one volume however it is cased", () => {
    expect(pkgCacheVolume("acme")).toMatch(/^lastlight_pkg-cache-acme-[0-9a-f]{10}$/);
    expect(pkgCacheVolume("acme")).not.toBe(pkgCacheVolume("other"));
    expect(pkgCacheVolume("a.b")).not.toBe(pkgCacheVolume("a-b"));
    expect(pkgCacheVolume("Acme")).toBe(pkgCacheVolume("acme"));
    expect(pkgCacheVolume("Some.Org_x")).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/);
  });

  it("honours LASTLIGHT_PKG_CACHE_VOLUME_PREFIX", () => {
    const prev = process.env.LASTLIGHT_PKG_CACHE_VOLUME_PREFIX;
    process.env.LASTLIGHT_PKG_CACHE_VOLUME_PREFIX = "my-cache";
    try {
      expect(pkgCacheVolume("acme")).toMatch(/^my-cache-acme-[0-9a-f]{10}$/);
    } finally {
      if (prev === undefined) delete process.env.LASTLIGHT_PKG_CACHE_VOLUME_PREFIX;
      else process.env.LASTLIGHT_PKG_CACHE_VOLUME_PREFIX = prev;
    }
  });
});

describe("pkgCacheFor — which phases may use an owner's package cache", () => {
  it("is the repo's owner for a same-repo phase", () => {
    expect(pkgCacheFor({ owner: "acme", repo: "api" })).toEqual({ owner: "acme" });
  });

  it("is nothing for a fork PR or a phase with no repo", () => {
    expect(pkgCacheFor({ owner: "acme", repo: "api", headFetchRef: "refs/pull/7/head" })).toBeUndefined();
    expect(pkgCacheFor(undefined)).toBeUndefined();
  });
});

describe("DockerSandbox.create — per-repo toolchain cache (#179 §3, #506)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFileSync.mockReturnValue("container-xyz\n");
  });

  function dockerRunArgv(): string[] {
    const call = mockExecFileSync.mock.calls.find(
      (c) => Array.isArray(c[1]) && (c[1] as string[])[0] === "run",
    );
    return (call?.[1] as string[]) ?? [];
  }

  async function create(repoCache?: { owner: string; repo: string }): Promise<string[]> {
    const manager = new DockerSandbox({ imageName: "img", env: {} });
    await manager.create({
      taskId: "t",
      worktreePath: "/tmp/work",
      workspaceMount: { type: "bind", hostPath: "/tmp/work" },
      repoCache,
    });
    return dockerRunArgv();
  }

  it("mounts the repo's own volume and points every toolchain cache into it", async () => {
    const argv = await create({ owner: "acme", repo: "api" });
    expect(argv).toContain(`${repoCacheVolume("acme", "api")}:/repo-cache`);
    expect(argv).toContain("CARGO_HOME=/repo-cache/cargo");
    expect(argv).toContain("GOMODCACHE=/repo-cache/go-mod");
    expect(argv).toContain("GRADLE_USER_HOME=/repo-cache/gradle");
    expect(argv).toContain("MAVEN_OPTS=-Dmaven.repo.local=/repo-cache/m2/repository");
  });

  it("mounts nothing and sets no toolchain env without a repo", async () => {
    const argv = await create(undefined);
    expect(argv.some((a) => a.includes("/repo-cache"))).toBe(false);
    expect(argv.some((a) => /^(CARGO_HOME|GOMODCACHE|GRADLE_USER_HOME|MAVEN_OPTS)=/.test(a))).toBe(false);
  });

  it("gives two repos two volumes, and one repo the same volume however it is cased", () => {
    expect(repoCacheVolume("acme", "api")).not.toBe(repoCacheVolume("acme", "web"));
    // Same slug, different repos: the hash keeps them apart.
    expect(repoCacheVolume("a-b", "c")).not.toBe(repoCacheVolume("a", "b-c"));
    expect(repoCacheVolume("Acme", "API")).toBe(repoCacheVolume("acme", "api"));
  });

  it("produces a name docker accepts for a volume", () => {
    for (const [o, r] of [["acme", "api"], ["Some.Org", "repo_with.dots-and_UNDERSCORES"], ["x".repeat(39), "y".repeat(100)]]) {
      expect(repoCacheVolume(o, r)).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/);
    }
  });
});

describe("repoCacheFor — which phases may use a repo's toolchain cache", () => {
  it("is the pre-cloned repo for a same-repo phase", () => {
    expect(repoCacheFor({ owner: "acme", repo: "api" })).toEqual({ owner: "acme", repo: "api" });
  });

  it("is nothing for a fork PR, whose head would otherwise seed the base repo's cache", () => {
    expect(repoCacheFor({ owner: "acme", repo: "api", headFetchRef: "refs/pull/7/head" })).toBeUndefined();
  });

  it("is nothing for a phase with no repo", () => {
    expect(repoCacheFor(undefined)).toBeUndefined();
  });
});

describe("DockerSandbox.create — the data volume stays out of the sandbox", () => {
  // The harness's data volume holds the state DB, the OAuth credential store,
  // the model gateway's key file and every other run's transcripts and
  // workspaces, and the sandbox agent shares the harness's UID, so file modes
  // cannot keep any of it out. The only part of it a sandbox may see is its
  // own workspace.
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFileSync.mockReturnValue("container-xyz\n");
  });

  function runArgv(): string[] {
    const call = mockExecFileSync.mock.calls.find((c) => Array.isArray(c[1]) && (c[1] as string[])[0] === "run");
    return (call?.[1] as string[]) ?? [];
  }

  /** Every `-v`/`--mount` value on the `docker run`. */
  function mounts(argv: string[]): string[] {
    return argv.flatMap((a, i) => (a === "-v" || a === "--mount") && i + 1 < argv.length ? [argv[i + 1]] : []);
  }

  it("volume mode: mounts the workspace subpath and no other part of the data volume", async () => {
    const manager = new DockerSandbox({ imageName: "img", env: {} });
    await manager.create({
      taskId: "t",
      worktreePath: "/app/data/sandboxes/t",
      workspaceMount: { type: "volume-subpath", volume: "lastlight_agent-data", subpath: "sandboxes/t" },
    });
    const dataMounts = mounts(runArgv()).filter((m) => m.includes("lastlight_agent-data"));
    expect(dataMounts).toEqual([
      "type=volume,source=lastlight_agent-data,target=/home/agent/workspace,volume-subpath=sandboxes/t",
    ]);
  });

  it("bind mode: mounts the workspace path only, and nothing at /data", async () => {
    const manager = new DockerSandbox({ imageName: "img", env: {} });
    await manager.create({ taskId: "t", worktreePath: "/tmp/work", workspaceMount: { type: "bind", hostPath: "/tmp/work" } });
    const all = mounts(runArgv());
    expect(all).toContain("/tmp/work:/home/agent/workspace");
    expect(all.filter((m) => /(^|[:=])\/data(\/|,|$)/.test(m))).toEqual([]);
  });
});

describe("DockerSandbox.claudeCodePort", () => {
  let manager: DockerSandbox;
  let fakeChild: ReturnType<typeof makeFakeChild>;

  beforeEach(() => {
    vi.clearAllMocks();
    fakeChild = makeFakeChild();
    mockSpawn.mockReturnValue(fakeChild as unknown as ReturnType<typeof spawn>);
    manager = new DockerSandbox({ imageName: "test-image", env: {} });
    (manager as unknown as { activeContainers: Map<string, unknown> }).activeContainers.set("task-001", {
      containerId: "abc123",
      containerName: "test-container",
      worktreePath: "/tmp/work",
    });
  });

  it("execs argv as agent, stdin piped, resolving with the exit code", async () => {
    const port = manager.claudeCodePort("task-001");
    const p = port.exec(["tmux", "load-buffer", "-"], { stdin: "/exit", cwd: "/home/agent/workspace/repo" });
    process.nextTick(() => {
      fakeChild.stdout.emit("data", "ok");
      fakeChild.emit("close", 3);
    });
    await expect(p).resolves.toEqual({ code: 3, stdout: "ok", stderr: "" });
    expect(mockSpawn.mock.calls[0][1]).toEqual([
      "exec", "-i", "--user", "agent", "-w", "/home/agent/workspace/repo", "test-container", "tmux", "load-buffer", "-",
    ]);
    expect(fakeChild.stdin.write).toHaveBeenCalledWith("/exit");
  });

  it("passes a credential as a bare -e NAME, its value only in the docker CLI's env", async () => {
    const port = manager.claudeCodePort("task-001");
    const p = port.exec(["tmux", "new-session"], { credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-SECRET" } });
    process.nextTick(() => fakeChild.emit("close", 0));
    await p;
    const [, args, spawnOpts] = mockSpawn.mock.calls[0];
    expect(args).toEqual(["exec", "-i", "--user", "agent", "-e", "CLAUDE_CODE_OAUTH_TOKEN", "test-container", "tmux", "new-session"]);
    expect(JSON.stringify(args)).not.toContain("SECRET");
    expect(spawnOpts.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-SECRET");
  });

  it("refuses a cwd outside the workspace", () => {
    const port = manager.claudeCodePort("task-001");
    expect(() => port.exec(["true"], { cwd: "/etc" })).toThrow(/workspace/);
  });

  it("streams stdout lines until stopped", async () => {
    const port = manager.claudeCodePort("task-001");
    const lines: string[] = [];
    const s = port.stream(["tail", "-F", "x"], (l) => lines.push(l));
    fakeChild.stdout.emit("data", "a\nb");
    fakeChild.stdout.emit("data", "c\n");
    s.stop();
    expect(lines).toEqual(["a", "bc"]);
    expect(fakeChild.kill).toHaveBeenCalled();
  });
});

describe("DockerSandbox — abort signal (#435)", () => {
  const RUN = { timeoutSeconds: 5, gateTimeoutSeconds: 900 };
  let manager: DockerSandbox;
  let fakeChild: ReturnType<typeof makeFakeChild>;

  beforeEach(() => {
    vi.clearAllMocks();
    fakeChild = makeFakeChild();
    mockSpawn.mockReturnValue(fakeChild as unknown as ReturnType<typeof spawn>);
    manager = new DockerSandbox({ imageName: "test-image", env: {} });
    (manager as unknown as { activeContainers: Map<string, unknown> }).activeContainers.set("task-001", {
      containerId: "abc123",
      containerName: "test-container",
      worktreePath: "/tmp/work",
    });
  });

  /** Each spawn gets its own child: [0] the agent's exec, [1] the in-container TERM exec. */
  function spawnChildren(term: (child: ReturnType<typeof makeFakeChild>) => void) {
    const children: ReturnType<typeof makeFakeChild>[] = [];
    mockSpawn.mockImplementation(() => {
      const c = makeFakeChild();
      children.push(c);
      if (children.length === 2) term(c);
      return c as unknown as ReturnType<typeof spawn>;
    });
    return children;
  }
  const termExited = (c: ReturnType<typeof makeFakeChild>) => process.nextTick(() => c.emit("close", 0));

  function expectTermExec(): void {
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    const [cmd, args] = mockSpawn.mock.calls[1] as unknown as [string, string[]];
    expect(cmd).toBe("docker");
    expect(args.slice(0, 5)).toEqual(["exec", "--user", "agent", "test-container", "sh"]);
    expect(args.at(-1)).toBe(TERMINATE_AGENT_SCRIPT);
  }

  it("TERMs agentic-pi in the container, then kills the exec, when the signal aborts", async () => {
    const children = spawnChildren(termExited);
    const controller = new AbortController();
    const p = manager.runAgent("task-001", "go", { ...RUN, signal: controller.signal });
    controller.abort(new Error("run cancelled"));
    await expect(p).rejects.toThrow(/sandbox agent aborted: run cancelled/);
    expectTermExec();
    expect(children[0].kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("TERMs agentic-pi in the container, then kills the exec, on timeout", async () => {
    vi.useFakeTimers();
    try {
      const children = spawnChildren(termExited);
      const p = manager.runAgent("task-001", "go", { ...RUN, timeoutSeconds: 1 });
      const settled = expect(p).rejects.toThrow(/timed out after 1s/);
      await vi.advanceTimersByTimeAsync(1000);
      await settled;
      expectTermExec();
      expect(children[0].kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("still kills the exec when the TERM exec fails to spawn, errors, or hangs", async () => {
    // Throws synchronously.
    let calls = 0;
    const agent = makeFakeChild();
    mockSpawn.mockImplementation(() => {
      calls++;
      if (calls === 2) throw new Error("docker gone");
      return agent as unknown as ReturnType<typeof spawn>;
    });
    let controller = new AbortController();
    let p = manager.runAgent("task-001", "go", { ...RUN, signal: controller.signal });
    controller.abort();
    await expect(p).rejects.toThrow(/aborted/);
    expect(agent.kill).toHaveBeenCalledWith("SIGKILL");

    // Emits an error.
    vi.clearAllMocks();
    let children = spawnChildren((c) => process.nextTick(() => c.emit("error", new Error("ENOENT"))));
    controller = new AbortController();
    p = manager.runAgent("task-001", "go", { ...RUN, signal: controller.signal });
    controller.abort();
    await expect(p).rejects.toThrow(/aborted/);
    expect(children[0].kill).toHaveBeenCalledWith("SIGKILL");

    // Never exits: bounded by its own timeout, then the kill goes ahead.
    vi.clearAllMocks();
    vi.useFakeTimers();
    try {
      children = spawnChildren(() => {});
      controller = new AbortController();
      p = manager.runAgent("task-001", "go", { ...RUN, signal: controller.signal });
      const settled = expect(p).rejects.toThrow(/aborted/);
      controller.abort();
      expect(children[0].kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(TERMINATE_AGENT_TIMEOUT_MS);
      await settled;
      expect(children[1].kill).toHaveBeenCalledWith("SIGKILL");
      expect(children[0].kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the timeout, not the exit code, when the agent exits on the TERM", async () => {
    const children = spawnChildren((c) => process.nextTick(() => {
      children[0].emit("close", 143);
      c.emit("close", 0);
    }));
    const controller = new AbortController();
    const p = manager.runAgent("task-001", "go", { ...RUN, signal: controller.signal });
    controller.abort(new Error("run cancelled"));
    await expect(p).rejects.toThrow(/sandbox agent aborted: run cancelled/);
  });

  it("never spawns an agent whose signal has already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(manager.runAgent("task-001", "go", { ...RUN, signal: controller.signal })).rejects.toThrow(/aborted/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("kills a command on abort and reports exit 130", async () => {
    const controller = new AbortController();
    const p = manager.runCommand("task-001", "sleep 30", { timeoutSeconds: 60, signal: controller.signal });
    controller.abort();
    expect(fakeChild.kill).toHaveBeenCalledWith("SIGKILL");
    fakeChild.emit("close", null);
    await expect(p).resolves.toMatchObject({ exitCode: 130, timedOut: false });
  });

  it("detaches from the signal once the agent finishes on its own", async () => {
    const controller = new AbortController();
    const p = manager.runAgent("task-001", "go", { ...RUN, signal: controller.signal });
    process.nextTick(() => fakeChild.emit("close", 0));
    await p;
    controller.abort();
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });
});
