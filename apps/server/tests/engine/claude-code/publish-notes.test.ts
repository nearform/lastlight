import { describe, it, expect, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { join } from "path";
import { tmpdir } from "os";
import { NotesRefusedError, NotesSecretError, isNotesPath, notesRootUnder, openNoteUnder, publishClaudeNotes, readNotesDir, type NotesGitHub } from "#src/engine/claude-code/publish-notes.js";

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  mkdirSync(join(dir, ".lastlight", "issue-7"), { recursive: true });
  return dir;
}

function fakeGh(tip: string | null = "tip-sha"): NotesGitHub & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getBranchTip: vi.fn(async (_o: string, _r: string, b: string) => {
      calls.push("getBranchTip");
      return b === "main" ? "default-sha" : tip;
    }),
    getDefaultBranch: vi.fn(async () => {
      calls.push("getDefaultBranch");
      return "main";
    }),
    createBranchAt: vi.fn(async () => {
      calls.push("createBranchAt");
    }),
    publishSignedCommit: vi.fn(async () => {
      calls.push("publishSignedCommit");
      return { oid: "new-oid" };
    }),
  };
}

describe("readNotesDir", () => {
  it("reads regular files as repo-relative paths", async () => {
    const ws = workspace();
    writeFileSync(join(ws, ".lastlight", "issue-7", "architect-plan.md"), "# Plan");
    const { files, refused } = await readNotesDir(ws);
    expect(files.map((f) => [f.path, f.contents.toString()])).toEqual([[".lastlight/issue-7/architect-plan.md", "# Plan"]]);
    expect(refused).toEqual([]);
  });

  it("refuses links and odd files, still reading the regular ones", async () => {
    const ws = workspace();
    const d = join(ws, ".lastlight", "issue-7");
    writeFileSync(join(d, "status.md"), "ok");
    symlinkSync("/etc/passwd", join(d, "passwd.md"));
    writeFileSync(join(ws, "outside.txt"), "x");
    linkSync(join(ws, "outside.txt"), join(d, "hard.md"));
    execFileSync("mkfifo", [join(d, "pipe")]);
    const { files, refused } = await readNotesDir(ws);
    expect(files.map((f) => f.path)).toEqual([".lastlight/issue-7/status.md"]);
    expect(Object.fromEntries(refused.map((r) => [r.path, r.reason]))).toEqual({
      ".lastlight/issue-7/passwd.md": "symlink",
      ".lastlight/issue-7/hard.md": "hardlink",
      ".lastlight/issue-7/pipe": "not_regular",
    });
  });

  it("refuses a .lastlight that is itself a link", async () => {
    const ws = mkdtempSync(join(tmpdir(), "notes-"));
    const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
    writeFileSync(join(elsewhere, "x.md"), "x");
    symlinkSync(elsewhere, join(ws, ".lastlight"));
    const { files, refused } = await readNotesDir(ws);
    expect(files).toEqual([]);
    expect(refused).toEqual([{ path: ".lastlight", reason: "symlink" }]);
  });

  it("never reads a file reached through a directory swapped for a link after the walk saw it", () => {
    const ws = workspace();
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    writeFileSync(join(outside, "app-key.pem"), "PRIVATE");
    symlinkSync(outside, join(ws, ".lastlight", "swapped"));
    const root = realpathSync(join(ws, ".lastlight"));
    expect(openNoteUnder(join(ws, ".lastlight", "swapped", "app-key.pem"), root, 1024)).toBeNull();
    writeFileSync(join(ws, ".lastlight", "issue-7", "ok.md"), "ok");
    expect(openNoteUnder(join(ws, ".lastlight", "issue-7", "ok.md"), root, 1024)?.toString()).toBe("ok");
  });

  it("caps size and count", async () => {
    const ws = workspace();
    writeFileSync(join(ws, ".lastlight", "issue-7", "big.md"), Buffer.alloc(2 * 1024 * 1024));
    expect((await readNotesDir(ws)).refused).toEqual([{ path: ".lastlight/issue-7/big.md", reason: "too_large" }]);
    const ws2 = workspace();
    for (let i = 0; i < 51; i++) writeFileSync(join(ws2, ".lastlight", "issue-7", `n${i}.md`), "x");
    const r = await readNotesDir(ws2);
    expect(r.files).toEqual([]);
    expect(r.refused).toEqual([{ path: ".lastlight", reason: "too_many" }]);
  });
});

describe("readNotesDir walk bounds", () => {
  it("stops at the entry cap however many are directories, reading nothing", async () => {
    const ws = workspace();
    for (let i = 0; i < 300; i++) mkdirSync(join(ws, ".lastlight", "issue-7", `d${i}`));
    const r = await readNotesDir(ws);
    expect(r.files).toEqual([]);
    expect(r.refused).toEqual([{ path: ".lastlight", reason: "too_many" }]);
  });

  it("stops at the depth cap", async () => {
    const ws = workspace();
    mkdirSync(join(ws, ".lastlight", ...Array.from({ length: 40 }, (_, i) => `l${i}`)), { recursive: true });
    const r = await readNotesDir(ws);
    expect(r.refused).toEqual([{ path: ".lastlight", reason: "too_many" }]);
  });

  it("keeps a bounded list of refused entries", async () => {
    const ws = workspace();
    for (let i = 0; i < 100; i++) symlinkSync("/etc/passwd", join(ws, ".lastlight", "issue-7", `l${i}.md`));
    const r = await readNotesDir(ws);
    expect(r.files).toEqual([]);
    expect(r.refused.length).toBeLessThanOrEqual(21);
    expect(r.refused.at(-1)).toEqual({ path: ".lastlight", reason: "too_many" });
    await expect(publishClaudeNotes({
      gh: fakeGh(), owner: "o", repo: "r", branch: "feature", workspace: ws, message: "m",
    })).rejects.toSatisfy((e: unknown) => e instanceof NotesRefusedError && e.refused.length <= 21);
  });
});

describe("notesRootUnder", () => {
  it("returns the canonical notes dir only when it is exactly workspace/dir", () => {
    const ws = workspace();
    expect(notesRootUnder(ws, ".lastlight/issue-7")).toBe(join(realpathSync(ws), ".lastlight", "issue-7"));
  });

  it("refuses a notes dir whose path resolves elsewhere (a component swapped for a link)", () => {
    const ws = workspace();
    const outside = mkdtempSync(join(tmpdir(), "notes-outside-"));
    mkdirSync(join(outside, "issue-9"));
    symlinkSync(join(outside, "issue-9"), join(ws, ".lastlight", "issue-9"));
    expect(notesRootUnder(ws, ".lastlight/issue-9")).toBeNull();
  });
});

describe("publishClaudeNotes", () => {
  const base = { owner: "acme", repo: "widget", branch: "lastlight/7-x", message: "docs(lastlight): architect notes" };

  it("publishes the notes as one signed commit", async () => {
    const ws = workspace();
    writeFileSync(join(ws, ".lastlight", "issue-7", "architect-plan.md"), "# Plan");
    writeFileSync(join(ws, ".lastlight", "issue-7", "status.md"), "planned");
    const gh = fakeGh();
    const out = await publishClaudeNotes({ ...base, gh, workspace: ws });
    expect(out).toEqual({ published: true, oid: "new-oid", refused: [] });
    expect(gh.publishSignedCommit).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widget",
      branch: "lastlight/7-x",
      expectedHeadOid: "tip-sha",
      headline: "docs(lastlight): architect notes",
      additions: [
        { path: ".lastlight/issue-7/architect-plan.md", contents: Buffer.from("# Plan").toString("base64") },
        { path: ".lastlight/issue-7/status.md", contents: Buffer.from("planned").toString("base64") },
      ],
      deletions: [],
    });
    // An existing run branch needs only the default branch's name, not its tip.
    expect(gh.calls).toEqual(["getDefaultBranch", "getBranchTip", "publishSignedCommit"]);
  });

  it("creates the branch from the default branch when missing", async () => {
    const ws = workspace();
    writeFileSync(join(ws, ".lastlight", "issue-7", "architect-plan.md"), "# Plan");
    const gh = fakeGh(null);
    await publishClaudeNotes({ ...base, gh, workspace: ws });
    expect(gh.calls).toEqual(["getDefaultBranch", "getBranchTip", "getBranchTip", "createBranchAt", "publishSignedCommit"]);
    expect(gh.createBranchAt).toHaveBeenCalledWith("acme", "widget", "lastlight/7-x", "default-sha");
    expect(vi.mocked(gh.publishSignedCommit).mock.calls[0]![0].expectedHeadOid).toBe("default-sha");
  });

  it("refuses the default branch, in any case, and publishes nothing", async () => {
    const ws = workspace();
    writeFileSync(join(ws, ".lastlight", "issue-7", "architect-plan.md"), "# Plan");
    const gh = fakeGh();
    await expect(publishClaudeNotes({ ...base, gh, workspace: ws, branch: "Main" })).rejects.toThrow("default branch");
    expect(gh.publishSignedCommit).not.toHaveBeenCalled();
    expect(gh.createBranchAt).not.toHaveBeenCalled();
  });

  it("publishes nothing for an empty dir", async () => {
    const gh = fakeGh();
    expect(await publishClaudeNotes({ ...base, gh, workspace: workspace() })).toEqual({ published: false, refused: [] });
    expect(gh.calls).toEqual([]);
  });

  it("refuses to publish a note holding the secret, checked on the bytes it would send", async () => {
    const ws = workspace();
    writeFileSync(join(ws, ".lastlight", "issue-7", "ok.md"), "fine");
    writeFileSync(join(ws, ".lastlight", "issue-7", "env.md"), "TOKEN=sk-secret");
    const gh = fakeGh();
    await expect(
      publishClaudeNotes({ ...base, gh, workspace: ws, holdsSecret: (b) => b.includes("sk-secret") }),
    ).rejects.toThrow(NotesSecretError);
    expect(gh.calls).toEqual([]);
  });

  it("refuses a bot-owned branch", async () => {
    const ws = workspace();
    writeFileSync(join(ws, ".lastlight", "issue-7", "x.md"), "x");
    const gh = fakeGh();
    await expect(publishClaudeNotes({ ...base, branch: "renovate/x", gh, workspace: ws })).rejects.toThrow(/renovate\/x/);
    expect(gh.calls).toEqual([]);
  });

  it("publishes only the run's own notes dir", async () => {
    const ws = workspace();
    writeFileSync(join(ws, ".lastlight", "issue-7", "plan.md"), "mine");
    mkdirSync(join(ws, ".lastlight", "issue-8"));
    writeFileSync(join(ws, ".lastlight", "issue-8", "plan.md"), "someone else's");
    writeFileSync(join(ws, ".lastlight", "top.md"), "top");
    const gh = fakeGh();
    await publishClaudeNotes({ ...base, gh, workspace: ws, notesDir: ".lastlight/issue-7" });
    const additions = vi.mocked(gh.publishSignedCommit).mock.calls[0]![0].additions.map((a) => a.path);
    expect(additions).toEqual([".lastlight/issue-7/plan.md"]);
  });

  it.each(["../x", ".lastlight/../src", "src", "/etc", ".lastlight/a/../../b"])(
    "rejects a notes dir outside .lastlight (%j)",
    async (notesDir) => {
      const gh = fakeGh();
      await expect(publishClaudeNotes({ ...base, gh, workspace: workspace(), notesDir })).rejects.toThrow(/notes dir/);
      expect(gh.calls).toEqual([]);
    },
  );

  it("refuses a note name holding a backslash, so no path escapes the notes dir", async () => {
    const ws = workspace();
    const d = join(ws, ".lastlight", "issue-7");
    writeFileSync(join(d, "ok.md"), "ok");
    writeFileSync(join(d, "..\\..\\.github\\workflows\\x.yml"), "on: push");
    const { files, refused } = await readNotesDir(ws, { dir: ".lastlight/issue-7" });
    expect(files.map((f) => f.path)).toEqual([".lastlight/issue-7/ok.md"]);
    expect(refused.map((r) => r.reason)).toEqual(["bad_name"]);
    const gh = fakeGh();
    await expect(
      publishClaudeNotes({ gh, owner: "o", repo: "r", branch: "lastlight/7", workspace: ws, message: "m", notesDir: ".lastlight/issue-7" }),
    ).rejects.toBeInstanceOf(NotesRefusedError);
    expect(gh.calls).not.toContain("publishSignedCommit");
  });

  it("isNotesPath accepts only plain paths below the notes dir", () => {
    expect(isNotesPath(".lastlight/issue-7/a.md", ".lastlight/issue-7")).toBe(true);
    expect(isNotesPath(".lastlight/issue-7/../../x", ".lastlight/issue-7")).toBe(false);
    expect(isNotesPath(".lastlight/issue-7/a\\b", ".lastlight/issue-7")).toBe(false);
    expect(isNotesPath(".lastlight/issue-70/a.md", ".lastlight/issue-7")).toBe(false);
    expect(isNotesPath("/.lastlight/issue-7/a.md", ".lastlight/issue-7")).toBe(false);
  });

  it("publishes nothing when any note was refused", async () => {
    const ws = workspace();
    const d = join(ws, ".lastlight", "issue-7");
    writeFileSync(join(d, "plan.md"), "ok");
    symlinkSync("/etc/passwd", join(d, "passwd.md"));
    const gh = fakeGh();
    const err = await publishClaudeNotes({ ...base, gh, workspace: ws }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotesRefusedError);
    expect((err as Error).message).toContain(".lastlight/issue-7/passwd.md (symlink)");
    expect(gh.calls).toEqual([]);
  });

  it("runs no git: the module cannot start a process", async () => {
    const { readFileSync } = await import("fs");
    const src = readFileSync(join(import.meta.dirname, "../../../src/engine/claude-code/publish-notes.ts"), "utf8");
    expect(src).not.toMatch(/child_process|execa|\bspawn\(|\bexec(File)?(Sync)?\(/);
  });
});
