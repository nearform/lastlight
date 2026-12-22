/**
 * The security-review skill's scan range comes from commit ancestry, never
 * from commit dates. `scripts/changeset.sh` is run here for real, against a
 * repository whose history holds a backdated commit merged with a merge commit.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dirname, "..", "..", "skills", "security-review", "scripts", "changeset.sh");

let dir: string;
let repo: string;
let out: string;

function git(args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "a",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_NAME: "a",
      GIT_COMMITTER_EMAIL: "a@example.com",
      ...env,
    },
  }).trim();
}

function commit(file: string, msg: string, date: string): string {
  writeFileSync(join(repo, file), `${msg}\n`);
  git(["add", file]);
  git(["commit", "-q", "-m", msg], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return git(["rev-parse", "HEAD"]);
}

function changeset(args: string[]): { code: number; base: string; head: string; files: string[]; commits: string[] } {
  let code = 0;
  try {
    execFileSync("bash", [SCRIPT, "--out", out, ...args], {
      cwd: repo,
      stdio: "pipe",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  } catch (err) {
    code = (err as { status?: number }).status ?? 1;
  }
  const read = (f: string) => {
    try {
      return readFileSync(join(out, f), "utf8");
    } catch {
      return "";
    }
  };
  return {
    code,
    base: read("base").trim(),
    head: read("head").trim(),
    files: read("files").split("\n").filter(Boolean),
    commits: read("commits").split("\n").filter(Boolean),
  };
}

let priorScanSha: string;
const priorScanTs = "2026-06-01T00:00:00Z";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ll-secscan-"));
  repo = join(dir, "repo");
  out = join(dir, "out");
  execFileSync("mkdir", ["-p", repo, out]);
  git(["init", "-q", "-b", "main"]);
  commit("base.txt", "base", "2026-05-01T00:00:00Z");
  priorScanSha = commit("scanned.txt", "scanned", "2026-05-20T00:00:00Z");
  // A side branch whose commit claims a date before the prior scan.
  git(["checkout", "-q", "-b", "feature"]);
  commit("backdated.yml", "backdated", "2026-01-01T00:00:00Z");
  git(["checkout", "-q", "main"]);
  commit("after.txt", "after", "2026-06-10T00:00:00Z");
  git(["merge", "-q", "--no-ff", "-m", "merge feature", "feature"], {
    GIT_AUTHOR_DATE: "2026-06-11T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-06-11T00:00:00Z",
  });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("security-review changeset.sh", () => {
  it("scans every commit since the prior scan's SHA, a backdated one included", () => {
    const r = changeset(["--prior-sha", priorScanSha, "--since", priorScanTs]);
    expect(r.code).toBe(0);
    expect(r.base).toBe(priorScanSha);
    expect(r.head).toBe(git(["rev-parse", "HEAD"]));
    expect(r.files.sort()).toEqual(["after.txt", "backdated.yml"]);
    expect(r.commits.some((c) => c.endsWith("|backdated"))).toBe(true);
  });

  it("on bootstrap, turns the date into a first-parent base commit and still scans the backdated commit", () => {
    const r = changeset(["--since", priorScanTs]);
    expect(r.code).toBe(0);
    expect(r.base).toBe(priorScanSha);
    expect(r.files.sort()).toEqual(["after.txt", "backdated.yml"]);
  });

  it("ignores a prior SHA that is not an ancestor of HEAD and falls back to the date", () => {
    git(["checkout", "-q", "-b", "elsewhere", priorScanSha]);
    const stray = commit("stray.txt", "stray", "2026-06-20T00:00:00Z");
    git(["checkout", "-q", "main"]);
    const r = changeset(["--prior-sha", stray, "--since", priorScanTs]);
    expect(r.code).toBe(0);
    expect(r.base).toBe(priorScanSha);
    expect(r.files).not.toContain("stray.txt");
    expect(r.files.sort()).toEqual(["after.txt", "backdated.yml"]);
  });

  it("ignores a prior SHA that is not a full hex object name", () => {
    const r = changeset(["--prior-sha", "HEAD~1", "--since", priorScanTs]);
    expect(r.code).toBe(0);
    expect(r.base).toBe(priorScanSha);
  });

  it("scans the whole history when no first-parent commit predates the floor", () => {
    const r = changeset(["--since", "2025-01-01T00:00:00Z"]);
    expect(r.code).toBe(0);
    expect(r.base).toBe("");
    expect(r.files.sort()).toEqual(["after.txt", "backdated.yml", "base.txt", "scanned.txt"]);
  });
});
