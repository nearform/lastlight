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

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DockerSandbox, type WorkspaceMount } from "#src/sandbox/docker.js";

const mockExecFileSync = vi.mocked(execFileSync);

/**
 * The workspace is agent-written, so nothing inside it may add a container
 * mount. A `.git` FILE whose `gitdir:` points at the sandboxes root (every
 * run's workspace) used to become a `-v <root>:<root>` bind on the next phase.
 */
describe("DockerSandbox.create — a .git pointer file adds no mount", () => {
  let root: string;
  let sandboxes: string;
  let workDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFileSync.mockReturnValue("container-xyz\n");
    root = mkdtempSync(join(tmpdir(), "ll-gitdir-mount-"));
    sandboxes = join(root, "sandboxes");
    workDir = join(sandboxes, "task-1");
    mkdirSync(join(sandboxes, "other-run", "secret"), { recursive: true });
    mkdirSync(join(sandboxes, "x", "y"), { recursive: true });
    mkdirSync(workDir, { recursive: true });
    // Resolves (gitdir/../..) to the sandboxes root itself.
    writeFileSync(join(workDir, ".git"), "gitdir: ../x/y\n");
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function mountArgs(): string[] {
    const call = mockExecFileSync.mock.calls.find((c) => Array.isArray(c[1]) && (c[1] as string[])[0] === "run");
    const argv = (call?.[1] as string[]) ?? [];
    const mounts: string[] = [];
    argv.forEach((a, i) => {
      if (a === "-v" || a === "--volume" || a === "--mount") mounts.push(argv[i + 1]);
    });
    return mounts;
  }

  const modes: Array<[string, () => WorkspaceMount]> = [
    ["bind", () => ({ type: "bind", hostPath: workDir })],
    ["volume-subpath", () => ({ type: "volume-subpath", volume: "lastlight_agent-data", subpath: "sandboxes/task-1" })],
  ];

  for (const [name, mount] of modes) {
    it(`mounts only the workspace and the package cache (${name} mode)`, async () => {
      const manager = new DockerSandbox({ imageName: "img", env: {} });
      await manager.create({ taskId: "task-1", worktreePath: workDir, workspaceMount: mount(), pkgCache: { owner: "acme" } });
      const mounts = mountArgs();
      expect(mounts).toHaveLength(2);
      expect(mounts.some((m) => m.includes("/cache"))).toBe(true);
      expect(mounts.some((m) => m.includes(".git") || m.startsWith(`${sandboxes}:`) || m.includes("/x/y"))).toBe(false);
    });
  }
});
