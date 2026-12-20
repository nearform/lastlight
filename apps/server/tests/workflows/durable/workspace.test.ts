/**
 * A durable run's workspace kept rebuildable (#435 decision 17, Phase 1 PR 3
 * slice 3d), on real git: the orchestrator's post-provision hook, and the
 * lifecycle a parked run goes through when its workspace is reaped.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeAgent } from "#src/engine/agent-executor.js";
import { FakeSandbox } from "#src/sandbox/sandbox.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { readManifest } from "#src/workflows/durable/checkpoint.js";
import { parkCheckpoints, runWorkspace } from "#src/workflows/durable/workspace.js";
import type { DurableStep } from "lastlight-workflow-engine/durable";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_GLOBAL: "/dev/null",
  // The suite's fast, host-isolated system config (vitest.config.ts).
  GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM ?? "/dev/null",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8" }).trimEnd();
const noopLog = { debug() {}, info() {}, warn() {}, error() {} } as never;

let root: string;
let origin: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ll-ws-"));
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "a.txt"), "a1\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "base");
  origin = join(root, "origin.git");
  git(root, "clone", "-q", "--bare", seed, origin);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The workspace's harness-only state dir (`ProvisionResult.hostStateDir`). */
const stateOf = () => join(root, "harness-state");

/** What the executor's pre-clone leaves behind. */
const preClone = (name: string) => {
  const dir = join(root, name);
  git(root, "clone", "-q", "--depth", "1", `file://${origin}`, dir);
  return dir;
};

describe("the orchestrator's post-provision hook", () => {
  it("runs with the checkout's host path after provisioning and before the turn", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ll-ws-state-"));
    try {
      const fake = new FakeSandbox({ events: [{ type: "agent_end", messages: [] }] });
      const order: string[] = [];
      await executeAgent("go", { sandbox: "none", stateDir, sessionsDir: join(stateDir, "s") }, {
        sandboxFactory: fake.asFactory(),
        afterProvision: async ({ hostAgentCwd, backend }) => {
          order.push(`hook:${backend}:${existsSync(hostAgentCwd)}:${fake.receivedAgentOpts ? "late" : "early"}`);
        },
      });
      expect(order).toEqual(["hook:none:true:early"]);
      expect(fake.receivedAgentOpts).toBeDefined();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("a failing hook fails the call as a provision failure does, and still disposes the sandbox", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ll-ws-state-"));
    try {
      const fake = new FakeSandbox({ events: [{ type: "agent_end", messages: [] }] });
      // As a provision failure: the call rejects, and the durable step fails.
      await expect(
        executeAgent("go", { sandbox: "none", stateDir, sessionsDir: join(stateDir, "s") }, {
          sandboxFactory: fake.asFactory(),
          afterProvision: async () => {
            throw new Error("checkpoint is corrupt");
          },
        }),
      ).rejects.toThrow(/checkpoint is corrupt/);
      expect(fake.receivedAgentOpts).toBeUndefined();
      expect(fake.disposed).toBe(true);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("runWorkspace", () => {
  it("a parked run whose workspace is reaped resumes on its own edits", async () => {
    const store = new MemoryBlobStore();
    const ws = runWorkspace({ store, runId: "wr-1", log: noopLog });

    // First provision: the manifest is stamped with the base, no checkpoint yet.
    const work = preClone("work");
    await ws.afterProvision({ hostAgentCwd: work, hostStateDir: stateOf(), backend: "docker" });
    expect(readManifest(work, stateOf())).toMatchObject({ runId: "wr-1", checkpoint: null });

    // A step edits the checkout; the run checkpoints at its park point.
    writeFileSync(join(work, "a.txt"), "edited by the architect\n");
    writeFileSync(join(work, "plan.md"), "# plan\n");
    const id = await ws.checkpoint();
    expect(id).toBeTruthy();
    expect(await ws.latest()).toBe(id);

    // Same workspace, next step: current, untouched.
    await ws.afterProvision({ hostAgentCwd: work, hostStateDir: stateOf(), backend: "docker" });
    expect(readManifest(work, stateOf())?.checkpoint).toBe(id);

    // Reaped while parked; the next step's pre-clone is fresh.
    rmSync(work, { recursive: true, force: true });
    const rebuilt = preClone("work");
    expect(readFileSync(join(rebuilt, "a.txt"), "utf-8")).toBe("a1\n");
    await ws.afterProvision({ hostAgentCwd: rebuilt, hostStateDir: stateOf(), backend: "docker" });
    expect(readFileSync(join(rebuilt, "a.txt"), "utf-8")).toBe("edited by the architect\n");
    expect(readFileSync(join(rebuilt, "plan.md"), "utf-8")).toBe("# plan\n");
    expect(readManifest(rebuilt, stateOf())).toMatchObject({ runId: "wr-1", checkpoint: id });
  });

  it("another run's leftover checkout is taken over, not restored into", async () => {
    const store = new MemoryBlobStore();
    const dir = preClone("work");
    const first = runWorkspace({ store, runId: "wr-old", log: noopLog });
    await first.afterProvision({ hostAgentCwd: dir, hostStateDir: stateOf(), backend: "docker" });
    await runWorkspace({ store, runId: "wr-new", log: noopLog }).afterProvision({ hostAgentCwd: dir, hostStateDir: stateOf(), backend: "docker" });
    expect(readManifest(dir, stateOf())).toMatchObject({ runId: "wr-new", checkpoint: null });
  });

  it("is a no-op on kubernetes and for a workspace with no checkout", async () => {
    const store = new MemoryBlobStore();
    const ws = runWorkspace({ store, runId: "wr-1", log: noopLog });
    const bare = mkdtempSync(join(root, "nogit-"));
    await ws.afterProvision({ hostAgentCwd: bare, hostStateDir: stateOf(), backend: "docker" });
    await ws.afterProvision({ hostAgentCwd: "/pod/only/path", backend: "kubernetes" });
    expect(await ws.checkpoint()).toBeNull();
    expect(await store.list("runs/wr-1/")).toEqual([]);
  });

  it("treats a checkout path the agent swapped for a link as no checkout: no git, no manifest, no checkpoint", async () => {
    const store = new MemoryBlobStore();
    const other = preClone("other-workspace");
    const ws = runWorkspace({ store, runId: "wr-1", log: noopLog });
    const linked = join(root, "linked");
    symlinkSync(other, linked);
    await ws.afterProvision({ hostAgentCwd: linked, hostStateDir: stateOf(), backend: "docker" });
    expect(await ws.checkpoint(linked)).toBeNull();
    expect(existsSync(join(other, ".git", "lastlight-manifest.json"))).toBe(false);
    expect(existsSync(stateOf())).toBe(false);
    expect(await store.list("runs/wr-1/")).toEqual([]);
  });

  it("never checkpoints or restores a checkout while a sandbox of the run still holds it", async () => {
    const store = new MemoryBlobStore();
    const ws = runWorkspace({ store, runId: "wr-1", log: noopLog });
    const work = preClone("work");
    const release = await ws.acquire({ hostAgentCwd: work, hostStateDir: stateOf(), backend: "docker" });
    writeFileSync(join(work, "a.txt"), "edited while the sandbox is live\n");

    // A park inside the sandbox's lifetime: deferred, the run stays dirty.
    expect(await ws.checkpoint()).toBeNull();
    expect(await ws.latest()).toBeNull();
    expect(ws.dirty()).toBe(true);

    // Once the sandbox is gone the same checkpoint goes ahead.
    release();
    const id = await ws.checkpoint();
    expect(id).toBeTruthy();

    // Lane A provisions a fresh checkout: nothing holds it, so it is rebuilt
    // from the checkpoint, and lane A's sandbox now holds it.
    const other = runWorkspace({ store, runId: "wr-1", log: noopLog });
    const fresh = preClone("fresh");
    const holder = await other.acquire({ hostAgentCwd: fresh, hostStateDir: join(root, "state-2"), backend: "docker" });
    // A newer checkpoint lands (from the first checkout), so `fresh` is stale;
    // lane B provisioned onto it while lane A's sandbox is live is refused.
    writeFileSync(join(work, "b.txt"), "newer\n");
    expect(await ws.checkpoint(work)).toBeTruthy();
    await expect(other.acquire({ hostAgentCwd: fresh, hostStateDir: join(root, "state-2"), backend: "docker" })).rejects.toThrow(/live on it/);
    holder();
  });

  it("parkCheckpoints checkpoints before a park only when a step used the workspace since the last one", async () => {
    const store = new MemoryBlobStore();
    const ws = runWorkspace({ store, runId: "wr-1", log: noopLog });
    const parks: string[] = [];
    const inner: DurableStep = {
      run: (_n, fn) => fn({ signal: new AbortController().signal }),
      waitForSignal: async (name) => (parks.push(name), null),
      sleep: async (name) => void parks.push(name),
    };
    const step = parkCheckpoints(ws)(inner);

    // Nothing provisioned yet (or a replay, which never provisions): no checkpoint.
    await step.waitForSignal("gate", "sig", "1h");
    expect(await ws.latest()).toBeNull();

    const work = preClone("work");
    await ws.afterProvision({ hostAgentCwd: work, hostStateDir: stateOf(), backend: "docker" });
    writeFileSync(join(work, "plan.md"), "# plan\n");
    await step.waitForSignal("gate2", "sig", "1h");
    const first = await ws.latest();
    expect(first).toBeTruthy();
    expect(ws.dirty()).toBe(false);

    // A second park with no new work since: no new checkpoint.
    await step.sleep("nap", "1s");
    expect(await ws.latest()).toBe(first);

    // New work, then a sleep: a new one.
    await ws.afterProvision({ hostAgentCwd: work, hostStateDir: stateOf(), backend: "docker" });
    await step.sleep("nap2", "1s");
    expect(await ws.latest()).not.toBe(first);
    expect(parks).toEqual(["gate", "gate2", "nap", "nap2"]);
  });

  it("parkCheckpoints checkpoints at the start of a gate step's body, before it can flip the row", async () => {
    const store = new MemoryBlobStore();
    const ws = runWorkspace({ store, runId: "wr-1", log: noopLog });
    const order: string[] = [];
    const inner: DurableStep = {
      run: (_n, fn) => fn({ signal: new AbortController().signal }),
      waitForSignal: async () => null,
      sleep: async () => {},
    };
    const step = parkCheckpoints(ws)(inner);
    const work = preClone("work");
    await ws.afterProvision({ hostAgentCwd: work, hostStateDir: stateOf(), backend: "docker" });
    // A non-gate step does not checkpoint.
    await step.run("x", async () => order.push("x"), { kind: "step" });
    expect(await ws.latest()).toBeNull();
    await step.run(
      "approval:plan:request",
      async () => {
        order.push((await ws.latest()) ? "request after checkpoint" : "request before checkpoint");
      },
      { kind: "gate" },
    );
    expect(order).toEqual(["x", "request after checkpoint"]);
  });
});

