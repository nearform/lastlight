/**
 * The harness's own reads and writes inside an agent-written workspace go
 * through `src/sandbox/agent-fs.ts`. One root cause, several call sites: each
 * case plants a symlink, FIFO or oversize file where the harness reads or
 * writes, and asserts by RESULT (the host file outside the workspace is
 * untouched, the FIFO is still a FIFO, the read is capped) — never by timing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainPrNotes, readVerifyScript } from "#src/engine/fix-harvest.js";
import { excludeFromGit, harvestArtifactsOut, harvestChangedArtifactsOut, serverArtifacts, snapshotArtifacts, stageArtifactsIn } from "#src/engine/executors/shared.js";
import { sanitizeAgentGitDir } from "#src/sandbox/host-git.js";
import { executeCommand } from "#src/engine/agent-executor.js";
import { FakeSandbox } from "#src/sandbox/sandbox.js";

let base: string;
let repo: string;
let outside: string;
const SECRET = "finding: host secret line\n";

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "agent-fs-adopt-")));
  repo = join(base, "repo");
  outside = join(base, "host");
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret"), SECRET);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const mkfifo = (p: string) => execFileSync("mkfifo", [p]);
const secretIntact = () => expect(readFileSync(join(outside, "secret"), "utf8")).toBe(SECRET);

describe("fix-harvest reads the gate and journal without following links", () => {
  it("readVerifyScript refuses a symlink and a FIFO, and caps a huge script", () => {
    symlinkSync(join(outside, "secret"), join(repo, ".git", "lastlight-verify.sh"));
    expect(readVerifyScript(repo)).toBeNull();

    rmSync(join(repo, ".git", "lastlight-verify.sh"));
    mkfifo(join(repo, ".git", "lastlight-verify.sh"));
    expect(readVerifyScript(repo)).toBeNull();
    expect(lstatSync(join(repo, ".git", "lastlight-verify.sh")).isFIFO()).toBe(true);

    rmSync(join(repo, ".git", "lastlight-verify.sh"));
    writeFileSync(join(repo, ".git", "lastlight-verify.sh"), "x".repeat(4 * 1024 * 1024));
    const got = readVerifyScript(repo)!;
    expect(got.length).toBeLessThan(9 * 1024);
    expect(got).toMatch(/truncated at 8192 bytes$/);
  });

  it("drainPrNotes neither reads nor deletes through a symlinked .git", () => {
    rmSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(outside, "lastlight-notes"), SECRET);
    symlinkSync(outside, join(repo, ".git"));
    expect(drainPrNotes(repo, { at: "t", runId: "r", workflow: "w", phase: "p" })).toEqual([]);
    expect(readFileSync(join(outside, "lastlight-notes"), "utf8")).toBe(SECRET);
  });

  it("drainPrNotes still reads and drains a regular journal", () => {
    writeFileSync(join(repo, ".git", "lastlight-notes"), "finding: a real note\n");
    expect(drainPrNotes(repo, { at: "t", runId: "r", workflow: "w", phase: "p" }).map((n) => n.text)).toEqual(["a real note"]);
    expect(existsSync(join(repo, ".git", "lastlight-notes"))).toBe(false);
  });
});

describe("excludeFromGit", () => {
  it("replaces a symlinked info/exclude instead of appending through it", () => {
    symlinkSync(join(outside, "secret"), join(repo, ".git", "info", "exclude"));
    excludeFromGit(repo, ".lastlight-skills");
    secretIntact();
    expect(lstatSync(join(repo, ".git", "info", "exclude")).isFile()).toBe(true);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toBe("/.lastlight-skills/\n");
  });

  it("replaces a FIFO info/exclude without opening it, and a symlinked info dir", () => {
    mkfifo(join(repo, ".git", "info", "exclude"));
    excludeFromGit(repo, ".lastlight");
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toBe("/.lastlight/\n");

    rmSync(join(repo, ".git", "info"), { recursive: true });
    symlinkSync(outside, join(repo, ".git", "info"));
    excludeFromGit(repo, ".lastlight");
    expect(readdirSync(outside)).toEqual(["secret"]);
    expect(lstatSync(join(repo, ".git", "info")).isDirectory()).toBe(true);
  });

  it("appends to a regular exclude file once", () => {
    writeFileSync(join(repo, ".git", "info", "exclude"), "# keep\n");
    excludeFromGit(repo, ".lastlight");
    excludeFromGit(repo, ".lastlight");
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toBe("# keep\n/.lastlight/\n");
  });
});

describe("sanitizeAgentGitDir", () => {
  it("refuses a FIFO at .git/config without opening it", () => {
    mkdirSync(join(repo, ".git", "objects"));
    mkdirSync(join(repo, ".git", "refs"));
    mkfifo(join(repo, ".git", "config"));
    expect(sanitizeAgentGitDir(repo).ok).toBe(false);
    expect(lstatSync(join(repo, ".git", "config")).isFIFO()).toBe(true);
  });

  it("drops a non-regular info/exclude", () => {
    writeFileSync(join(repo, ".git", "config"), "[core]\n");
    symlinkSync(join(outside, "secret"), join(repo, ".git", "info", "exclude"));
    expect(sanitizeAgentGitDir(repo).ok).toBe(true);
    expect(existsSync(join(repo, ".git", "info", "exclude"))).toBe(false);
    secretIntact();
  });
});

describe("server-mode build assets", () => {
  const ref = { owner: "o", repo: "r", issueKey: "issue-1" };
  const art = (storeDir: string) =>
    serverArtifacts({ buildAssets: "server", buildAssetsDir: storeDir, buildAssetsKey: ref } as never, repo)!;

  it("stages into a real dir, replacing a symlinked .lastlight rather than writing through it", () => {
    const store = join(base, "store");
    mkdirSync(join(store, "o", "r", "issue-1"), { recursive: true });
    writeFileSync(join(store, "o", "r", "issue-1", "plan.md"), "plan");
    symlinkSync(outside, join(repo, ".lastlight"));
    stageArtifactsIn(art(store));
    expect(readdirSync(outside)).toEqual(["secret"]);
    expect(lstatSync(join(repo, ".lastlight")).isDirectory()).toBe(true);
    expect(readFileSync(join(repo, ".lastlight", "issue-1", "plan.md"), "utf8")).toBe("plan");
  });

  it("harvests regular files only: a planted link or symlinked dir never reaches the store", () => {
    const store = join(base, "store");
    const a = art(store);
    const dir = join(repo, ".lastlight", "issue-1");
    mkdirSync(dir, { recursive: true });
    const before = snapshotArtifacts(a);
    writeFileSync(join(dir, "status.md"), "ok");
    symlinkSync(join(outside, "secret"), join(dir, "leak.md"));
    symlinkSync(outside, join(dir, "leakdir"));
    harvestChangedArtifactsOut(a, before);
    expect(readdirSync(join(store, "o", "r", "issue-1")).sort()).toEqual(["status.md"]);
    harvestArtifactsOut(a);
    expect(readdirSync(join(store, "o", "r", "issue-1")).sort()).toEqual(["status.md"]);
  });

  it("does not harvest through a symlinked artifact dir", () => {
    const store = join(base, "store");
    mkdirSync(join(repo, ".lastlight"));
    symlinkSync(outside, join(repo, ".lastlight", "issue-1"));
    harvestArtifactsOut(art(store));
    expect(existsSync(join(store, "o", "r", "issue-1", "secret"))).toBe(false);
  });
});

describe("script staging", () => {
  it("replaces a planted .lastlight-scripts link instead of deleting or writing through it", async () => {
    mkdirSync(join(outside, "step"));
    writeFileSync(join(outside, "step", "keep"), "host data");
    const fake = new FakeSandbox();
    const stateDir = join(base, "state");
    const result = await executeCommand(
      { kind: "file", name: "step", path: "build/x.sh", source: "echo hi\n", inputs: { DOC: "input" } },
      { sandbox: "none", stateDir, sessionsDir: join(stateDir, "sessions") } as never,
      {
        sandboxFactory: fake.asFactory(),
        afterProvision: async () => {
          symlinkSync(outside, join(fake.hostWorkspaceDir, ".lastlight-scripts"));
        },
      },
    );
    expect(result.success).toBe(true);
    expect(readFileSync(join(outside, "step", "keep"), "utf8")).toBe("host data");
    expect(readdirSync(outside).sort()).toEqual(["secret", "step"]);
  });
});
