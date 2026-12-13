/**
 * The git half of {@link startFakeGitHub}: branch refs and GraphQL
 * `createCommitOnBranch`, served from a REAL bare repository.
 *
 * `github_publish` (agentic-pi) is how every code-writing phase puts work on a
 * branch: it reads the branch tip (`GET git/ref/heads/<b>`), creates the branch
 * if needed (`POST git/refs`), sends the working-tree diff to
 * `createCommitOnBranch`, then `git fetch`es the commit GitHub built. That last
 * step is why a canned reply is not enough — the commit has to exist in the
 * remote the sandbox fetches from. So the commit is built here with git
 * plumbing (a private index → `write-tree` → `commit-tree` → `update-ref` with
 * the expected old value), which also gives `expectedHeadOid` its real
 * meaning: a tip that moved answers `STALE_DATA`, as GitHub does.
 *
 * Dates come from the caller's clock, so the same scenario builds the same
 * commit ids run after run.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeGitRemote {
  /** Path of the bare repository `https://github.com/<owner>/<repo>.git` resolves to. */
  dir: string;
  /**
   * Who a published commit is attributed to — on GitHub, the token's identity
   * (the App's `<slug>[bot]`). The committer is always GitHub's web-flow
   * identity, as on the real endpoint.
   */
  author?: { name: string; email: string };
}

export interface CreateCommitOnBranchInput {
  branch?: { repositoryNameWithOwner?: string; branchName?: string };
  expectedHeadOid?: string;
  message?: { headline?: string; body?: string };
  fileChanges?: {
    additions?: Array<{ path: string; contents: string }>;
    deletions?: Array<{ path: string }>;
  };
}

/** A GraphQL-level rejection, shaped like GitHub's `errors[]` entry. */
export class GraphqlRejection extends Error {
  constructor(
    message: string,
    readonly type?: string,
  ) {
    super(message);
  }
}

const COMMITTER = { name: "GitHub", email: "noreply@github.com" };
const DEFAULT_AUTHOR = { name: "fake-bot[bot]", email: "fake-bot[bot]@users.noreply.github.com" };

export class FakeGitData {
  private readonly author: { name: string; email: string };

  constructor(
    private readonly remote: FakeGitRemote,
    private readonly htmlBase: string,
    private readonly now: () => string,
  ) {
    this.author = remote.author ?? DEFAULT_AUTHOR;
  }

  private git(args: string[], env: Record<string, string> = {}, input?: string | Buffer): string {
    return execFileSync("git", args, {
      cwd: this.remote.dir,
      encoding: "utf8",
      input,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  }

  /** The branch's tip, or null when it does not exist. */
  tip(branch: string): string | null {
    try {
      return this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]) || null;
    } catch {
      return null;
    }
  }

  /** `POST git/refs` — the reason GitHub would answer 422, or null on success. */
  createRef(ref: string, sha: string): string | null {
    try {
      this.git(["cat-file", "-e", `${sha}^{commit}`]);
    } catch {
      return "Object does not exist";
    }
    try {
      // An all-zero old value makes update-ref refuse an existing ref.
      this.git(["update-ref", ref, sha, "0".repeat(40)]);
      return null;
    } catch {
      return "Reference already exists";
    }
  }

  createCommitOnBranch(input: CreateCommitOnBranchInput): {
    oid: string;
    url: string;
    committer: { name: string; email: string };
    signature: { isValid: boolean; state: string; wasSignedByGitHub: boolean };
  } {
    const branch = input.branch?.branchName ?? "";
    const expected = input.expectedHeadOid ?? "";
    const current = this.tip(branch);
    if (current === null) {
      throw new GraphqlRejection(`A ref named "refs/heads/${branch}" does not exist`, "NOT_FOUND");
    }
    if (current !== expected) {
      throw new GraphqlRejection(
        `Expected branch to point to "${expected}" but it did not. Pull and try again.`,
        "STALE_DATA",
      );
    }
    const headline = input.message?.headline ?? "";
    if (!headline.trim()) throw new GraphqlRejection("A commit message headline is required");

    const scratch = mkdtempSync(join(tmpdir(), "fake-git-index-"));
    const index = { GIT_INDEX_FILE: join(scratch, "index") };
    try {
      this.git(["read-tree", current], index);
      // `--index-info` works without a work tree (a bare repo has none); mode
      // 0 removes the entry.
      const lines: string[] = [];
      for (const add of input.fileChanges?.additions ?? []) {
        const blob = this.git(["hash-object", "-w", "--stdin"], {}, Buffer.from(add.contents, "base64"));
        lines.push(`100644 ${blob}\t${add.path}`);
      }
      for (const del of input.fileChanges?.deletions ?? []) {
        lines.push(`0 ${"0".repeat(40)}\t${del.path}`);
      }
      if (lines.length > 0) this.git(["update-index", "--index-info"], index, `${lines.join("\n")}\n`);
      const tree = this.git(["write-tree"], index);
      const message = input.message?.body ? `${headline}\n\n${input.message.body}` : headline;
      const date = this.now();
      const oid = this.git(["commit-tree", tree, "-p", current, "-F", "-"], {
        GIT_AUTHOR_NAME: this.author.name,
        GIT_AUTHOR_EMAIL: this.author.email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: COMMITTER.name,
        GIT_COMMITTER_EMAIL: COMMITTER.email,
        GIT_COMMITTER_DATE: date,
      }, message);
      // The old value makes this the compare-and-swap GitHub performs.
      this.git(["update-ref", `refs/heads/${branch}`, oid, current]);
      return {
        oid,
        url: `${this.htmlBase}/commit/${oid}`,
        committer: COMMITTER,
        signature: { isValid: true, state: "VALID", wasSignedByGitHub: true },
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
