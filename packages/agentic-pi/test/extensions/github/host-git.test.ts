import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildGitHubTools } from "../../../src/extensions/github/tools.js";
import { gitChildEnv } from "../../../src/extensions/github/host-git.js";
import type { GitHubAuth } from "../../../src/extensions/github/auth.js";

const staticAuth: GitHubAuth = {
  getToken: async () => "test-token",
  expiresAt: null,
  canRefresh: false,
};

const ident = ["-c", "user.name=t", "-c", "user.email=t@e"];
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", [...ident, ...a], { cwd, encoding: "utf8", stdio: "pipe" }).trim();

async function callTool(name: string, params: unknown, opts: { baseUrl?: string; cwd: string }): Promise<any> {
  const tool = buildGitHubTools(staticAuth, opts).find((t) => t.name === name);
  assert.ok(tool, `tool ${name} is not registered`);
  const r = (await (tool as any).execute("call-1", params)) as { content: Array<{ text: string }> };
  return JSON.parse(r.content[0]!.text);
}

describe("github_clone_repo — workspace containment", () => {
  test("refuses a destination outside the workspace before running git", async () => {
    const root = mkdtempSync(join(tmpdir(), "clone-contain-"));
    const workspace = join(root, "ws");
    const outside = join(root, "outside");
    execFileSync("mkdir", ["-p", workspace, outside]);
    symlinkSync(outside, join(workspace, "link"));
    const saved = process.env.LASTLIGHT_WORKSPACE;
    delete process.env.LASTLIGHT_WORKSPACE;
    try {
      for (const path of [join(outside, "x"), "../outside/y", "link/z", "/tmp/clone-contain-abs"]) {
        const out = await callTool("github_clone_repo", { owner: "o", repo: "r", path }, { cwd: workspace });
        assert.match(JSON.stringify(out), /outside the workspace/, path);
      }
      assert.equal(existsSync(join(outside, "x")), false);
      assert.equal(existsSync(join(outside, "y")), false);
      assert.equal(existsSync(join(outside, "z")), false);
    } finally {
      if (saved !== undefined) process.env.LASTLIGHT_WORKSPACE = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("host-side git for github_publish", () => {
  test("never runs hooks or fsmonitor planted in the checkout's .git", async () => {
    const root = mkdtempSync(join(tmpdir(), "publish-safe-git-"));
    const dir = join(root, "repo");
    const remoteDir = join(root, "remote");
    const marker = join(root, "ran");
    try {
      execFileSync("git", ["init", "-q", "-b", "main", dir]);
      writeFileSync(join(dir, "a.txt"), "one\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "base");
      const base = git(dir, "rev-parse", "HEAD");
      execFileSync("git", ["clone", "-q", dir, remoteDir]);
      git(remoteDir, "commit", "-q", "--allow-empty", "-m", "published");
      const publishedOid = git(remoteDir, "rev-parse", "HEAD");
      git(dir, "remote", "add", "origin", remoteDir);

      // What an agent with write access to the checkout could plant.
      const script = join(root, "planted.sh");
      writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\n`);
      chmodSync(script, 0o755);
      git(dir, "config", "core.fsmonitor", script);
      for (const hook of ["reference-transaction", "post-checkout", "post-index-change"]) {
        const p = join(dir, ".git", "hooks", hook);
        writeFileSync(p, `#!/bin/sh\necho "${hook}" >> ${marker}\n`);
        chmodSync(p, 0o755);
      }
      // The control: plain git in this checkout does run them.
      git(dir, "status", "--porcelain");
      assert.equal(existsSync(marker), true, "the planted fsmonitor should run under plain git");
      rmSync(marker);

      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          res.setHeader("content-type", "application/json");
          if (req.url?.endsWith("/graphql")) {
            res.end(
              JSON.stringify({
                data: {
                  createCommitOnBranch: {
                    commit: {
                      oid: publishedOid,
                      url: "u",
                      committer: { name: "bot", email: "b@e" },
                      signature: { isValid: true, state: "VALID", wasSignedByGitHub: true },
                    },
                  },
                },
              }),
            );
            return;
          }
          res.end(JSON.stringify({ object: { sha: base } }));
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const { port } = server.address() as AddressInfo;
      try {
        writeFileSync(join(dir, "a.txt"), "two\n");
        const out = await callTool(
          "github_publish",
          { owner: "o", repo: "r", message: "m", path: "repo" },
          { baseUrl: `http://127.0.0.1:${port}`, cwd: root },
        );
        // The diff (git add), the fetch and the reset all ran…
        assert.equal(out.published, true, JSON.stringify(out));
        assert.equal(out.local_sync, "ok", JSON.stringify(out));
        assert.equal(git(dir, "rev-parse", "HEAD"), publishedOid);
        // …and nothing the checkout named was executed.
        assert.equal(existsSync(marker), false);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runs no filter driver or upload-pack the checkout's config names, and writes through no planted link", async () => {
    const root = mkdtempSync(join(tmpdir(), "publish-config-"));
    const dir = join(root, "repo");
    const remoteDir = join(root, "remote");
    const marker = join(root, "markers");
    const victim = join(root, "harness-file");
    try {
      execFileSync("mkdir", ["-p", marker]);
      writeFileSync(victim, "harness data\n");
      execFileSync("git", ["init", "-q", "-b", "main", dir]);
      writeFileSync(join(dir, "a.txt"), "one\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "base");
      const base = git(dir, "rev-parse", "HEAD");
      execFileSync("git", ["clone", "-q", dir, remoteDir]);
      git(remoteDir, "commit", "-q", "--allow-empty", "-m", "published");
      const publishedOid = git(remoteDir, "rev-parse", "HEAD");
      git(dir, "remote", "add", "origin", remoteDir);

      const script = (name: string) => {
        const p = join(root, `${name}.sh`);
        writeFileSync(p, `#!/bin/sh\ntouch "${join(marker, name)}"\nexit 1\n`);
        chmodSync(p, 0o755);
        return p;
      };
      // Config an agent with write access to the checkout could plant.
      git(dir, "config", "filter.evil.clean", script("filter-clean"));
      git(dir, "config", "filter.evil.smudge", script("filter-smudge"));
      git(dir, "config", "filter.evil.process", script("filter-process"));
      git(dir, "config", "remote.origin.uploadpack", script("uploadpack"));
      git(dir, "config", "core.sshCommand", script("ssh"));
      writeFileSync(join(dir, ".gitattributes"), "* filter=evil\n");
      writeFileSync(join(dir, ".git", "info", "attributes"), "* filter=evil\n");
      // …and links where git writes by path.
      symlinkSync(victim, join(dir, ".git", "FETCH_HEAD"));
      symlinkSync(victim, join(dir, ".git", "ORIG_HEAD"));
      execFileSync("rm", ["-f", join(dir, ".git", "logs", "HEAD"), join(dir, ".git", "logs", "refs", "heads", "main")]);
      symlinkSync(victim, join(dir, ".git", "logs", "HEAD"));
      symlinkSync(victim, join(dir, ".git", "logs", "refs", "heads", "main"));

      const server = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          res.setHeader("content-type", "application/json");
          if (req.url?.endsWith("/graphql")) {
            res.end(
              JSON.stringify({
                data: {
                  createCommitOnBranch: {
                    commit: {
                      oid: publishedOid,
                      url: "u",
                      committer: { name: "bot", email: "b@e" },
                      signature: { isValid: true, state: "VALID", wasSignedByGitHub: true },
                    },
                  },
                },
              }),
            );
            return;
          }
          res.end(JSON.stringify({ object: { sha: base } }));
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const { port } = server.address() as AddressInfo;
      try {
        writeFileSync(join(dir, "a.txt"), "two\n");
        const out = await callTool(
          "github_publish",
          { owner: "o", repo: "r", message: "m", path: "repo" },
          { baseUrl: `http://127.0.0.1:${port}`, cwd: root },
        );
        assert.equal(out.published, true, JSON.stringify(out));
        assert.equal(out.local_sync, "ok", JSON.stringify(out));
        assert.equal(git(dir, "rev-parse", "HEAD"), publishedOid);
        assert.deepEqual(readdirSync(marker), []);
        assert.equal(readFileSync(victim, "utf8"), "harness data\n");
        // The moved branch and index are a sound repository for the agent's own git.
        execFileSync("rm", ["-f", join(dir, ".git", "FETCH_HEAD"), join(dir, ".git", "ORIG_HEAD"), join(dir, ".git", "logs", "HEAD"), join(dir, ".git", "logs", "refs", "heads", "main")]);
        git(dir, "config", "--remove-section", "filter.evil");
        git(dir, "fsck", "--no-progress");
        assert.match(git(dir, "status", "--porcelain"), /a\.txt/);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("git children get a minimal environment, not the process's", () => {
    process.env.AGENTIC_PI_TEST_SECRET = "s3cret";
    process.env.ANTHROPIC_API_KEY_TEST_ONLY = "k";
    try {
      const env = gitChildEnv({ GIT_INDEX_FILE: "/tmp/i" });
      assert.equal(env.AGENTIC_PI_TEST_SECRET, undefined);
      assert.equal(env.ANTHROPIC_API_KEY_TEST_ONLY, undefined);
      assert.equal(env.GIT_INDEX_FILE, "/tmp/i");
      assert.equal(env.GIT_TERMINAL_PROMPT, "0");
      assert.ok(env.PATH);
    } finally {
      delete process.env.AGENTIC_PI_TEST_SECRET;
      delete process.env.ANTHROPIC_API_KEY_TEST_ONLY;
    }
  });
});
