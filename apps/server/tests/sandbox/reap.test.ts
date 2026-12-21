import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// reap.ts now logs via the pino LoggerPort instead of console — mock the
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

import { reapSandboxWorkspace, sandboxRoot } from "#src/sandbox/reap.js";

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) {
    execFileSync("chmod", ["-R", "u+rwx", d]);
    rmSync(d, { recursive: true, force: true });
  }
});

function makeState(): { stateDir: string; sandboxDir: string } {
  const stateDir = mkdtempSync(join(tmpdir(), "reap-state-"));
  tmps.push(stateDir);
  const sandboxDir = sandboxRoot(stateDir);
  mkdirSync(sandboxDir, { recursive: true });
  return { stateDir, sandboxDir };
}

function seedWorkspace(sandboxDir: string, taskId: string): string {
  const dir = join(sandboxDir, taskId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "file.txt"), "x");
  return dir;
}

describe("reapSandboxWorkspace", () => {
  const never = () => false;
  const always = () => true;

  it("removes an existing workspace dir", () => {
    const { stateDir, sandboxDir } = makeState();
    const dir = seedWorkspace(sandboxDir, "acme-1-triage-abcd1234");
    const res = reapSandboxWorkspace({ taskId: "acme-1-triage-abcd1234", stateDir, isLive: never });
    expect(res.removed).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it("removes a workspace the agent left with directories it cannot write or search", () => {
    const { stateDir, sandboxDir } = makeState();
    const dir = seedWorkspace(sandboxDir, "acme-9-pr-fix");
    mkdirSync(join(dir, "repo", "build", "inner"), { recursive: true });
    writeFileSync(join(dir, "repo", "build", "inner", "blob"), "x".repeat(4096));
    execFileSync("chmod", ["000", join(dir, "repo", "build", "inner")]);
    execFileSync("chmod", ["500", join(dir, "repo", "build")]);
    const res = reapSandboxWorkspace({ taskId: "acme-9-pr-fix", stateDir, isLive: never });
    expect(res.removed).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it("skips when a live container exists", () => {
    const { stateDir, sandboxDir } = makeState();
    const dir = seedWorkspace(sandboxDir, "acme-2-pr-review");
    const res = reapSandboxWorkspace({ taskId: "acme-2-pr-review", stateDir, isLive: always });
    expect(res.removed).toBe(false);
    expect(res.reason).toBe("live-container");
    expect(existsSync(dir)).toBe(true);
  });

  it("refuses a taskId that escapes the sandboxes root", () => {
    const { stateDir } = makeState();
    const res = reapSandboxWorkspace({ taskId: "../../etc", stateDir, isLive: never });
    expect(res.removed).toBe(false);
    expect(res.reason).toBe("escape");
  });

  it("refuses a taskId that resolves to the sandboxes root itself", () => {
    const { stateDir, sandboxDir } = makeState();
    const other = seedWorkspace(sandboxDir, "acme-3-pr-review");
    for (const taskId of ["", ".", "x/.."]) {
      const res = reapSandboxWorkspace({ taskId, stateDir, isLive: never });
      expect(res).toMatchObject({ removed: false, reason: "escape" });
    }
    expect(existsSync(other)).toBe(true);
  });

  it("is a no-op success when the dir is already gone", () => {
    const { stateDir } = makeState();
    const res = reapSandboxWorkspace({ taskId: "never-created", stateDir, isLive: never });
    expect(res.removed).toBe(true);
  });
});
