/**
 * Workspace checkpoints (#435 decision 17, Phase 1 PR 3 slice 3c), on real
 * git: a working clone with every kind of edit is checkpointed, the clone is
 * thrown away, and a fresh shallow clone restored from the checkpoint must
 * read back exactly the same.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import {
  CHECKPOINT_REF,
  CheckpointError,
  loadCheckpoint,
  readManifest,
  restoreCheckpoint,
  saveCheckpoint,
  takeCheckpoint,
  workspaceIsCurrent,
  writeManifest,
} from "#src/workflows/durable/checkpoint.js";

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
const write = (p: string, s: string) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, s);
};

let root: string;
let origin: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ll-cp-"));
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  write(join(seed, "a.txt"), "a1\n");
  write(join(seed, "b.txt"), "b1\n");
  write(join(seed, "gone.txt"), "to delete\n");
  write(join(seed, ".gitignore"), "ignored.log\n.lastlight/\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "base");
  git(seed, "checkout", "-q", "-b", "feature");
  origin = join(root, "origin.git");
  git(root, "clone", "-q", "--bare", seed, origin);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The workspaces' harness-only state dir: beside the checkouts, never in one. */
const stateOf = () => join(root, "harness-state");

/** `--depth 1` from a file:// URL, as the sandbox pre-clone does from GitHub. */
const freshClone = (name: string) => {
  const dir = join(root, name);
  git(root, "clone", "-q", "--depth", "1", "--branch", "feature", `file://${origin}`, dir);
  return dir;
};

/** Everything a restore must reproduce. */
const observe = (dir: string) => ({
  head: git(dir, "rev-parse", "HEAD"),
  branch: git(dir, "symbolic-ref", "--short", "HEAD"),
  status: git(dir, "status", "--porcelain", "--untracked-files=all"),
  a: readFileSync(join(dir, "a.txt"), "utf-8"),
  b: readFileSync(join(dir, "b.txt"), "utf-8"),
  newFile: readFileSync(join(dir, "src/new.ts"), "utf-8"),
  gone: existsSync(join(dir, "gone.txt")),
  artifact: readFileSync(join(dir, ".lastlight/issue-7/plan.md"), "utf-8"),
});

describe("workspace checkpoints", () => {
  it("round-trips a working tree with a local commit, staged, unstaged, untracked and deleted edits", async () => {
    const work = freshClone("work");
    const base = git(work, "rev-parse", "HEAD");
    // A local commit after the base, then uncommitted edits of every kind.
    write(join(work, "a.txt"), "a2 committed\n");
    git(work, "commit", "-q", "-am", "agent commit");
    write(join(work, "a.txt"), "a3 unstaged\n");
    write(join(work, "b.txt"), "b2 staged\n");
    git(work, "add", "b.txt");
    write(join(work, "src/new.ts"), "export const x = 1;\n");
    unlinkSync(join(work, "gone.txt"));
    write(join(work, "ignored.log"), "noise\n");
    write(join(work, ".lastlight/issue-7/plan.md"), "# plan\n");

    const before = observe(work);
    const cp = await takeCheckpoint(work, { id: "park-1", baseCommit: base });
    // Taking a checkpoint touches nothing a step could see.
    expect(observe(work)).toEqual(before);
    expect(cp.meta).toMatchObject({ id: "park-1", baseCommit: base, head: before.head, branch: "feature" });
    expect(git(work, "rev-parse", CHECKPOINT_REF)).toBe(cp.meta.snapshot);

    const store = new MemoryBlobStore();
    await saveCheckpoint(store, "wr-1", cp);
    rmSync(work, { recursive: true, force: true }); // the workspace is reaped while the run is parked

    const rebuilt = freshClone("rebuilt");
    await restoreCheckpoint(rebuilt, stateOf(), "wr-1", await loadCheckpoint(store, "wr-1", "park-1"));
    const after = observe(rebuilt);
    // Staged-ness is not kept (the index is reset to the tip); the content is.
    expect({ ...after, status: undefined }).toEqual({ ...before, status: undefined });
    expect(after.status.split("\n").sort()).toEqual([" D gone.txt", " M a.txt", " M b.txt", "?? src/new.ts"]);
    expect(existsSync(join(rebuilt, "ignored.log"))).toBe(false);
    expect(readManifest(rebuilt, stateOf())).toEqual({ runId: "wr-1", baseCommit: base, checkpoint: "park-1" });
  });

  it("restoring never checks out through an index the agent left in the target checkout", async () => {
    const work = freshClone("work");
    const base = git(work, "rev-parse", "HEAD");
    write(join(work, "a.txt"), "a2\n");
    const cp = await takeCheckpoint(work, { id: "park-1", baseCommit: base });

    // A preserved checkout the agent had: it staged a dependency file the
    // snapshot never tracked. `node_modules` survives the restore's clean, so
    // the file is still there only if the forced checkout never read that index.
    const target = freshClone("target");
    write(join(target, "node_modules/kept.txt"), "dependency\n");
    git(target, "add", "-f", "node_modules/kept.txt");
    write(join(target, ".git/MERGE_HEAD"), `${base}\n`);

    await restoreCheckpoint(target, stateOf(), "wr-1", cp, { allowFileOrigin: true });

    expect(readFileSync(join(target, "node_modules/kept.txt"), "utf-8")).toBe("dependency\n");
    expect(existsSync(join(target, ".git/MERGE_HEAD"))).toBe(false);
    expect(readFileSync(join(target, "a.txt"), "utf-8")).toBe("a2\n");
  });

  it("the manifest decides whether the workspace is current", () => {
    const work = freshClone("work");
    expect(workspaceIsCurrent(work, stateOf(), "wr-1", null)).toBe(false);
    writeManifest(work, stateOf(), { runId: "wr-1", baseCommit: "abc", checkpoint: "c1" });
    expect(workspaceIsCurrent(work, stateOf(), "wr-1", "c1")).toBe(true);
    expect(workspaceIsCurrent(work, stateOf(), "wr-1", "c2")).toBe(false);
    expect(workspaceIsCurrent(work, stateOf(), "wr-2", "c1")).toBe(false);
    expect(git(work, "status", "--porcelain")).toBe(""); // harness state: nothing in the checkout
    expect(existsSync(join(work, ".git", "lastlight-manifest.json"))).toBe(false);
  });

  it("refuses a bundle that was altered in the store", async () => {
    const work = freshClone("work");
    const base = git(work, "rev-parse", "HEAD");
    write(join(work, "a.txt"), "edit\n");
    const store = new MemoryBlobStore();
    await saveCheckpoint(store, "wr-1", await takeCheckpoint(work, { id: "c1", baseCommit: base }));
    await store.put("runs/wr-1/checkpoints/c1/bundle", Buffer.from("not a bundle"));
    await expect(loadCheckpoint(store, "wr-1", "c1")).rejects.toBeInstanceOf(CheckpointError);
  });

  it("fetches the base when the branch moved on and a shallow clone no longer reaches it", async () => {
    const work = freshClone("work");
    const base = git(work, "rev-parse", "HEAD");
    write(join(work, "a.txt"), "parked edit\n");
    const cp = await takeCheckpoint(work, { id: "c1", baseCommit: base });
    // Someone pushes to the branch while the run is parked.
    const other = freshClone("other");
    write(join(other, "b.txt"), "pushed\n");
    git(other, "commit", "-q", "-am", "pushed meanwhile");
    git(other, "push", "-q", "origin", "feature");

    const rebuilt = freshClone("rebuilt");
    expect(() => git(rebuilt, "cat-file", "-e", `${base}^{commit}`)).toThrow();
    // This origin is a local `file:///` mirror, which host git keeps only when asked.
    await restoreCheckpoint(rebuilt, stateOf(), "wr-1", cp, { allowFileOrigin: true });
    expect(git(rebuilt, "rev-parse", "HEAD")).toBe(base);
    expect(readFileSync(join(rebuilt, "a.txt"), "utf-8")).toBe("parked edit\n");
  });

  it("never runs a filter driver, hook or fsmonitor the agent planted in the checkout", async () => {
    const work = freshClone("work");
    const base = git(work, "rev-parse", "HEAD");
    const markers = join(root, "markers");
    mkdirSync(markers, { recursive: true });
    const script = (name: string) => {
      const p = join(root, `${name}.sh`);
      writeFileSync(p, `#!/bin/sh\ntouch "${join(markers, name)}"\ncat\n`, { mode: 0o755 });
      return p;
    };
    git(work, "config", "filter.evil.clean", script("clean"));
    git(work, "config", "filter.evil.smudge", script("smudge"));
    git(work, "config", "core.fsmonitor", script("fsmonitor"));
    write(join(work, ".git", "info", "attributes"), "* filter=evil\n");
    write(join(work, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch "${join(markers, "hook")}"\n`);
    execFileSync("chmod", ["+x", join(work, ".git", "hooks", "post-checkout")]);
    write(join(work, "a.txt"), "edit\n");

    const cp = await takeCheckpoint(work, { id: "c1", baseCommit: base });
    await restoreCheckpoint(work, stateOf(), "wr-1", cp);

    expect(readdirSync(markers)).toEqual([]);
    // The planted keys are gone from the config.
    expect(readFileSync(join(work, ".git", "config"), "utf-8")).not.toMatch(/filter|fsmonitor/);
    expect(readFileSync(join(work, "a.txt"), "utf-8")).toBe("edit\n");
  });

  it("never follows a symlinked .lastlight root, a symlinked subdirectory or a symlinked doc out of the checkout", async () => {
    const host = join(root, "host");
    write(join(host, "secret.md"), "HOST-SECRET\n");
    const linkedRoot = freshClone("linked-root");
    symlinkSync(host, join(linkedRoot, ".lastlight"));
    const cp1 = await takeCheckpoint(linkedRoot, { id: "c1", baseCommit: git(linkedRoot, "rev-parse", "HEAD") });
    expect(cp1.artifacts).toEqual({});

    const linkedInside = freshClone("linked-inside");
    write(join(linkedInside, ".lastlight/issue-7/plan.md"), "# plan\n");
    symlinkSync(host, join(linkedInside, ".lastlight/issue-7/sub"));
    symlinkSync(join(host, "secret.md"), join(linkedInside, ".lastlight/issue-7/leak.md"));
    const cp2 = await takeCheckpoint(linkedInside, { id: "c2", baseCommit: git(linkedInside, "rev-parse", "HEAD") });
    expect(Object.keys(cp2.artifacts)).toEqual(["issue-7/plan.md"]);
  });

  it("refuses a checkout whose .git is a pointer file", async () => {
    const work = freshClone("work");
    const base = git(work, "rev-parse", "HEAD");
    const moved = join(root, "moved-gitdir");
    renameSync(join(work, ".git"), moved);
    writeFileSync(join(work, ".git"), `gitdir: ${moved}\n`);
    await expect(takeCheckpoint(work, { id: "c1", baseCommit: base })).rejects.toBeInstanceOf(CheckpointError);
  });
});

describe("checkpoints of an agent-written checkout", () => {
  it("never appends the checkpoint reflog through a link the agent left in .git/logs", async () => {
    const work = freshClone("work");
    const base = git(work, "rev-parse", "HEAD");
    const victim = join(root, "harness-file");
    writeFileSync(victim, "harness data\n");
    mkdirSync(join(work, ".git", "logs", "refs", "lastlight"), { recursive: true });
    symlinkSync(victim, join(work, ".git", "logs", "refs", "lastlight", "checkpoint"));
    write(join(work, "a.txt"), "changed\n");

    await takeCheckpoint(work, { id: "c1", baseCommit: base });

    expect(readFileSync(victim, "utf-8")).toBe("harness data\n");
  });

  it("refuses a bundle over the size cap before reading it into memory", async () => {
    const work = freshClone("work");
    const base = git(work, "rev-parse", "HEAD");
    writeFileSync(join(work, "big.bin"), randomBytes(64 * 1024)); // incompressible
    await expect(takeCheckpoint(work, { id: "c1", baseCommit: base, maxBundleBytes: 1024 })).rejects.toThrow(
      /bundle is \d+ bytes, over the 1024-byte cap/,
    );
  });
});

describe("the manifest lives outside the checkout", () => {
  const LEGACY = join(".git", "lastlight-manifest.json");
  const gone = (p: string) => {
    expect(() => lstatSync(p)).toThrow(/ENOENT/);
  };

  it("never follows a link planted at the old manifest path, and writes only to the harness state dir", () => {
    const work = freshClone("work");
    const victim = join(root, "victim.db");
    writeFileSync(victim, "precious\n");
    symlinkSync(victim, join(work, LEGACY));

    expect(readManifest(work, stateOf())).toBeNull();
    gone(join(work, LEGACY)); // the link itself is removed, never its target
    writeManifest(work, stateOf(), { runId: "wr-1", baseCommit: "abc", checkpoint: null });
    expect(readFileSync(victim, "utf-8")).toBe("precious\n");
    expect(readManifest(work, stateOf())).toEqual({ runId: "wr-1", baseCommit: "abc", checkpoint: null });
    expect(readdirSync(join(stateOf(), "manifests"))).toHaveLength(1);
    gone(join(work, LEGACY));
  });

  it("never opens a FIFO planted at the old manifest path", () => {
    const work = freshClone("work");
    execFileSync("mkfifo", [join(work, LEGACY)]);
    expect(lstatSync(join(work, LEGACY)).isFIFO()).toBe(true);
    // agent-fs decides on lstat before any open: refused, then unlinked.
    expect(readManifest(work, stateOf())).toBeNull();
    gone(join(work, LEGACY));
  });

  it("moves a pre-upgrade manifest out of .git once", () => {
    const work = freshClone("work");
    writeFileSync(join(work, LEGACY), JSON.stringify({ runId: "wr-1", baseCommit: "abc", checkpoint: "c1" }));
    expect(workspaceIsCurrent(work, stateOf(), "wr-1", "c1")).toBe(true);
    gone(join(work, LEGACY));
    expect(workspaceIsCurrent(work, stateOf(), "wr-1", "c1")).toBe(true);
  });

  it("a checkout re-cloned at the same path does not inherit the old one's manifest", () => {
    const work = freshClone("work");
    writeManifest(work, stateOf(), { runId: "wr-1", baseCommit: "abc", checkpoint: "c1" });
    rmSync(work, { recursive: true, force: true });
    const again = freshClone("work");
    expect(workspaceIsCurrent(again, stateOf(), "wr-1", "c1")).toBe(false);
  });

  it("restores .lastlight/ artifacts over planted links without writing outside the checkout", async () => {
    const work = freshClone("work");
    const base = git(work, "rev-parse", "HEAD");
    write(join(work, ".lastlight/issue-7/plan.md"), "# plan\n");
    write(join(work, ".lastlight/issue-7/sub/note.md"), "note\n");
    const cp = await takeCheckpoint(work, { id: "c1", baseCommit: base });

    // The agent swaps a parent directory and a leaf for links to host paths;
    // `.lastlight/` is git-ignored, so the restore's `git clean` keeps them.
    const hostDir = join(root, "host-dir");
    mkdirSync(hostDir);
    const hostFile = join(root, "host-file");
    writeFileSync(hostFile, "host\n");
    rmSync(join(work, ".lastlight/issue-7/sub"), { recursive: true });
    symlinkSync(hostDir, join(work, ".lastlight/issue-7/sub"));
    rmSync(join(work, ".lastlight/issue-7/plan.md"));
    symlinkSync(hostFile, join(work, ".lastlight/issue-7/plan.md"));

    await restoreCheckpoint(work, stateOf(), "wr-1", cp);

    expect(readdirSync(hostDir)).toEqual([]);
    expect(readFileSync(hostFile, "utf-8")).toBe("host\n");
    expect(lstatSync(join(work, ".lastlight/issue-7/sub")).isDirectory()).toBe(true);
    expect(lstatSync(join(work, ".lastlight/issue-7/plan.md")).isFile()).toBe(true);
    expect(readFileSync(join(work, ".lastlight/issue-7/sub/note.md"), "utf-8")).toBe("note\n");
    expect(readFileSync(join(work, ".lastlight/issue-7/plan.md"), "utf-8")).toBe("# plan\n");
  });
});
