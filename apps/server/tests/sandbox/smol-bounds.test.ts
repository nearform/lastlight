/**
 * smol: sandbox stdout lines are length-bounded (as on docker and kubernetes),
 * and an unrestricted-egress machine can't reach private, link-local or
 * metadata addresses. Driven through the real driver with a fake CLI.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: vi.fn(), execFileSync: vi.fn().mockReturnValue("") };
});
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import { execFileSync, spawn } from "child_process";
import { BlockList } from "node:net";
import { SmolSandbox } from "#src/sandbox/smol.js";
import { MAX_SANDBOX_LINE_CHARS, TRUNCATED_LINE_MARKER } from "#src/sandbox/line-splitter.js";
import { RESERVED_CIDRS_V4, publicCidrsV4 } from "#src/sandbox/reserved-ranges.js";

const mockSpawn = vi.mocked(spawn);
const mockExec = vi.mocked(execFileSync);

function makeFakeChild() {
  const stdin = { write: vi.fn(), end: vi.fn() };
  const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  return Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: vi.fn() });
}

describe("smol stdout lines are capped", () => {
  let driver: SmolSandbox;
  let child: ReturnType<typeof makeFakeChild>;

  beforeEach(() => {
    vi.clearAllMocks();
    child = makeFakeChild();
    mockSpawn.mockReturnValue(child as unknown as ReturnType<typeof spawn>);
    driver = new SmolSandbox({ env: {}, allowHosts: [] } as never);
    (driver as unknown as { machines: Map<string, unknown> }).machines.set("t1", {
      machineName: "m1",
      worktreePath: "/tmp/w",
      hostWorkspace: "/tmp/w",
    });
  });

  /** Two chunks past the cap with no newline, then a short line. */
  function flood() {
    const half = "x".repeat(MAX_SANDBOX_LINE_CHARS);
    child.stdout.emit("data", half);
    child.stdout.emit("data", half);
    child.stdout.emit("data", "\nok\n");
    child.emit("close", 0);
  }

  it("runAgent emits a truncated line, never one longer than the cap", async () => {
    const lines: string[] = [];
    const p = driver.runAgent("t1", "p", { timeoutSeconds: 5, gateTimeoutSeconds: 900, onLine: (l: string) => lines.push(l) } as never);
    flood();
    await p;
    expect(lines).toHaveLength(2);
    expect(lines[0]!.endsWith(TRUNCATED_LINE_MARKER)).toBe(true);
    expect(lines[0]!.length).toBe(MAX_SANDBOX_LINE_CHARS + TRUNCATED_LINE_MARKER.length);
    expect(lines[1]).toBe("ok");
  });

  it("runCommand does the same", async () => {
    const lines: string[] = [];
    const p = driver.runCommand("t1", "true", { timeoutSeconds: 5, onLine: (l) => lines.push(l) });
    flood();
    await p;
    expect(lines.map((l) => l.length)).toEqual([MAX_SANDBOX_LINE_CHARS + TRUNCATED_LINE_MARKER.length, 2]);
  });
});

describe("smol unrestricted egress", () => {
  beforeEach(() => vi.clearAllMocks());

  it("the public complement covers no reserved address and leaves no public gap", () => {
    const reserved = new BlockList();
    for (const c of RESERVED_CIDRS_V4) reserved.addSubnet(c.split("/")[0]!, Number(c.split("/")[1]), "ipv4");
    const pub = new BlockList();
    for (const c of publicCidrsV4()) pub.addSubnet(c.split("/")[0]!, Number(c.split("/")[1]), "ipv4");
    for (const ip of ["169.254.169.254", "10.1.2.3", "172.16.0.1", "192.168.1.1", "127.0.0.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255"]) {
      expect(pub.check(ip, "ipv4"), ip).toBe(false);
    }
    for (const ip of ["1.1.1.1", "8.8.8.8", "140.82.112.3", "172.32.0.1", "11.0.0.1", "223.255.255.255", "192.169.0.1"]) {
      expect(pub.check(ip, "ipv4"), ip).toBe(true);
    }
    // Every address is in exactly one of the two lists (sampled across the space).
    for (let i = 0; i < 4096; i++) {
      const n = (i * 1048573) >>> 0;
      const ip = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
      expect(pub.check(ip, "ipv4") !== reserved.check(ip, "ipv4"), ip).toBe(true);
    }
  });

  it("creates the machine with only public CIDRs allowed — no bare --net", async () => {
    const driver = new SmolSandbox({ env: {}, allowHosts: null, imageName: "img" } as never);
    (driver as unknown as { waitForReady: () => Promise<void> }).waitForReady = async () => undefined;
    (driver as unknown as { resolveHostWorkspace: () => Promise<string> }).resolveHostWorkspace = async () => "/tmp/w";
    await driver.create({ taskId: "t1", worktreePath: "/tmp/w" });
    const create = mockExec.mock.calls.find((c) => (c[1] as string[])[1] === "create")![1] as string[];
    const cidrs = create.flatMap((a, i) => (create[i - 1] === "--allow-cidr" ? [a] : []));
    expect(cidrs).toEqual(publicCidrsV4());
    expect(cidrs).not.toContain("0.0.0.0/0");
    expect(create).not.toContain("--allow-host");
  });
});
