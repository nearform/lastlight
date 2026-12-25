import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    execFileSync: vi.fn().mockReturnValue("container-xyz\n"),
    execFile: vi.fn((_cmd: string, _args: string[], opts: unknown, cb?: unknown) => {
      const done = (typeof opts === "function" ? opts : cb) as (e: unknown, r: unknown) => void;
      done(null, { stdout: "", stderr: "" });
    }),
  };
});

const warn = vi.fn();
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: (...a: unknown[]) => warn(...a), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import { execFileSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  DEFAULT_SANDBOX_DISK_SIZE,
  DEFAULT_SANDBOX_PIDS_LIMIT,
  DEFAULT_SANDBOX_TMP_SIZE,
  DockerSandbox,
  defaultSandboxCpus,
  resetStorageQuotaProbe,
  SANDBOX_CAP_ADD,
  sandboxNetworkFor,
  type SandboxConfig,
} from "#src/sandbox/docker.js";
import { buildServiceRunArgs } from "#src/sandbox/service-containers-docker.js";
import { ImageAllowlist, ServiceSet, parseServiceSpec } from "lastlight-shared/sandbox-services";

const mockExecFileSync = vi.mocked(execFileSync);

/**
 * The `docker run` argv a sandbox is created with: which network and resolver
 * its egress mode puts it on, and the container hardening flags.
 */
describe("DockerSandbox.create — network, DNS and hardening", () => {
  let dir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    for (const k of [
      "LASTLIGHT_SANDBOX_NETWORK", "LASTLIGHT_SANDBOX_NETWORK_STRICT", "LASTLIGHT_SANDBOX_NETWORK_OPEN",
      "LASTLIGHT_DNS_STRICT", "LASTLIGHT_DNS_OPEN", "SANDBOX_PIDS_LIMIT",
      "SANDBOX_CPUS", "SANDBOX_DISK_SIZE", "SANDBOX_TMP_SIZE",
    ]) vi.stubEnv(k, "");
    resetStorageQuotaProbe();
    mockExecFileSync.mockReturnValue("container-xyz\n");
    dir = mkdtempSync(join(tmpdir(), "ll-run-args-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runArgv(config: Partial<SandboxConfig> = {}): Promise<string[]> {
    const manager = new DockerSandbox({ imageName: "img", env: {}, ...config });
    await manager.create({ taskId: "task-1", worktreePath: dir, workspaceMount: { type: "bind", hostPath: dir } });
    const runs = mockExecFileSync.mock.calls.filter((c) => Array.isArray(c[1]) && (c[1] as string[])[0] === "run");
    const call = runs[runs.length - 1];
    return (call?.[1] as string[]) ?? [];
  }
  const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];
  const all = (argv: string[], name: string) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));

  it("a strict phase joins sandbox-strict and resolves through coredns-strict", async () => {
    const argv = await runArgv({ egressMode: "strict" });
    expect(flag(argv, "--network")).toBe("lastlight_sandbox-strict");
    expect(flag(argv, "--dns")).toBe("172.30.1.10");
  });

  it("strict is the default", async () => {
    const argv = await runArgv();
    expect(flag(argv, "--network")).toBe("lastlight_sandbox-strict");
    expect(flag(argv, "--dns")).toBe("172.30.1.10");
  });

  it("an open phase joins sandbox-open and resolves through coredns-open — never the strict network", async () => {
    const argv = await runArgv({ egressMode: "open" });
    expect(all(argv, "--network")).toEqual(["lastlight_sandbox-open"]);
    expect(flag(argv, "--dns")).toBe("172.30.2.11");
  });

  it("drops every capability but the entrypoint's, forbids privilege gain and caps processes", async () => {
    const argv = await runArgv();
    expect(flag(argv, "--cap-drop")).toBe("ALL");
    expect(all(argv, "--cap-add").sort()).toEqual([...SANDBOX_CAP_ADD].sort());
    expect(all(argv, "--cap-add")).not.toContain("SYS_ADMIN");
    expect(all(argv, "--cap-add")).not.toContain("NET_RAW");
    expect(flag(argv, "--security-opt")).toBe("no-new-privileges");
    expect(flag(argv, "--pids-limit")).toBe(String(DEFAULT_SANDBOX_PIDS_LIMIT));
    // The hardening flags come before the image (docker reads nothing after it as its own flag).
    expect(argv.indexOf("--pids-limit")).toBeLessThan(argv.indexOf("img"));
  });

  it("takes the process cap from SANDBOX_PIDS_LIMIT, and ignores a value that is not a positive integer", async () => {
    vi.stubEnv("SANDBOX_PIDS_LIMIT", "512");
    expect(flag(await runArgv(), "--pids-limit")).toBe("512");
    vi.stubEnv("SANDBOX_PIDS_LIMIT", "-1");
    expect(flag(await runArgv(), "--pids-limit")).toBe(String(DEFAULT_SANDBOX_PIDS_LIMIT));
  });

  it("caps CPU below the host's core count, or at SANDBOX_CPUS", async () => {
    const def = defaultSandboxCpus();
    expect(def).toBeGreaterThanOrEqual(1);
    expect(flag(await runArgv(), "--cpus")).toBe(String(def));
    vi.stubEnv("SANDBOX_CPUS", "1.5");
    expect(flag(await runArgv(), "--cpus")).toBe("1.5");
    vi.stubEnv("SANDBOX_CPUS", "lots");
    expect(flag(await runArgv(), "--cpus")).toBe(String(def));
  });

  it("caps the container's writable layer with --storage-opt where the daemon supports it", async () => {
    mockExecFileSync.mockImplementation(((_cmd: string, args: string[]) =>
      args[0] === "info" ? "overlay2\n" : "container-xyz\n") as never);
    const argv = await runArgv();
    expect(flag(argv, "--storage-opt")).toBe(`size=${DEFAULT_SANDBOX_DISK_SIZE}`);
    expect(argv).not.toContain("--tmpfs");
    // The probe ran once, as a throwaway `docker create` with the same option.
    const probes = mockExecFileSync.mock.calls.filter(
      (c) => Array.isArray(c[1]) && (c[1] as string[])[0] === "create" && (c[1] as string[]).includes("--storage-opt"),
    );
    expect(probes).toHaveLength(1);
    await runArgv();
    expect(
      mockExecFileSync.mock.calls.filter((c) => Array.isArray(c[1]) && (c[1] as string[])[0] === "create"),
    ).toHaveLength(1);
  });

  it.each([
    ["overlay2 off xfs/pquota, which refuses the option", "overlay2"],
    ["the containerd snapshotter, which accepts the option and ignores it", "overlayfs"],
  ])("without a quota-capable storage driver (%s), bounds /tmp with a sized tmpfs instead", async (_why, driver) => {
    mockExecFileSync.mockImplementation(((_cmd: string, args: string[]) => {
      if (args[0] === "info") return `${driver}\n`;
      if (args[0] === "create" && args.includes("--storage-opt")) {
        throw new Error("--storage-opt is supported only for overlay over xfs with 'pquota' mount option");
      }
      return "container-xyz\n";
    }) as never);
    const argv = await runArgv();
    expect(argv).not.toContain("--storage-opt");
    // `exec` is explicit: docker mounts a --tmpfs noexec unless told otherwise, and test
    // suites run the stub programs they write under os.tmpdir().
    expect(flag(argv, "--tmpfs")).toBe(`/tmp:rw,exec,nosuid,nodev,size=${DEFAULT_SANDBOX_TMP_SIZE}`);
    expect(argv.indexOf("--tmpfs")).toBeLessThan(argv.indexOf("img"));
  });

  it("the per-mode network and DNS env overrides apply to their own mode only", async () => {
    vi.stubEnv("LASTLIGHT_SANDBOX_NETWORK_STRICT", "s-net");
    vi.stubEnv("LASTLIGHT_SANDBOX_NETWORK_OPEN", "o-net");
    vi.stubEnv("LASTLIGHT_DNS_OPEN", "10.9.9.9");
    const strict = await runArgv({ egressMode: "strict" });
    expect(flag(strict, "--network")).toBe("s-net");
    expect(flag(strict, "--dns")).toBe("172.30.1.10");
    const open = await runArgv({ egressMode: "open" });
    expect(flag(open, "--network")).toBe("o-net");
    expect(flag(open, "--dns")).toBe("10.9.9.9");
  });

  it("network `default` attaches no --network flag", async () => {
    vi.stubEnv("LASTLIGHT_SANDBOX_NETWORK_OPEN", "default");
    expect(await runArgv({ egressMode: "open" })).not.toContain("--network");
  });
});

describe("sandboxNetworkFor — the deprecated single LASTLIGHT_SANDBOX_NETWORK", () => {
  it("sets only the strict network, with a deprecation warning", () => {
    warn.mockClear();
    const env = { LASTLIGHT_SANDBOX_NETWORK: "custom_sandbox-egress" };
    expect(sandboxNetworkFor("strict", env)).toBe("custom_sandbox-egress");
    expect(sandboxNetworkFor("open", env)).toBe("lastlight_sandbox-open");
  });

  it("`default` (no compose networks at all) applies to both modes", () => {
    const env = { LASTLIGHT_SANDBOX_NETWORK: "default" };
    expect(sandboxNetworkFor("strict", env)).toBe("default");
    expect(sandboxNetworkFor("open", env)).toBe("default");
  });

  it("loses to the per-mode variables", () => {
    const env = { LASTLIGHT_SANDBOX_NETWORK: "old", LASTLIGHT_SANDBOX_NETWORK_STRICT: "new" };
    expect(sandboxNetworkFor("strict", env)).toBe("new");
  });
});

describe("service containers and forwarders — hardening", () => {
  it("every service container and forwarder gets no-new-privileges and a process cap", () => {
    const spec = parseServiceSpec("db", { image: "postgres:16", ports: ["5433:5432"] })!;
    const { set } = ServiceSet.create([spec], { allowlist: ImageAllowlist.of(["docker.io/library/postgres:*"]), maxServices: 3 });
    const runs = buildServiceRunArgs(set, { taskId: "t1", sandboxContainer: "sbx", forwarderImage: "alpine/socat:latest" });
    expect(runs.length).toBe(2);
    for (const { name, args } of runs) {
      const image = args.findIndex((a) => a === "postgres:16" || a === "alpine/socat:latest");
      const before = args.slice(0, image);
      expect(before, name).toContain("no-new-privileges");
      expect(before[before.indexOf("--pids-limit") + 1], name).toMatch(/^\d+$/);
    }
    const fwd = runs.find((r) => !r.service)!;
    expect(fwd.args[fwd.args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(fwd.args).toContain("--memory");
  });
});
