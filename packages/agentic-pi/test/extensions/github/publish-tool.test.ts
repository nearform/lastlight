import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildGitHubTools } from "../../../src/extensions/github/tools.js";
import { PROFILE_TOOLS } from "../../../src/extensions/github/profiles.js";
import type { GitHubAuth } from "../../../src/extensions/github/auth.js";

const staticAuth: GitHubAuth = {
  getToken: async () => "test-token",
  expiresAt: null,
  canRefresh: false,
};

/** One request the fake server saw, so a test can prove no remote write of any
 * kind happened — not just that no GraphQL mutation was sent. */
interface LoggedRequest {
  method: string;
  url: string;
}

/** Serves getRef for `main` and accepts the publish mutation. Logs every
 * request (not just the GraphQL ones) in `requests`. */
function fakeGitHub(tip: string): Promise<{
  url: string;
  mutations: any[];
  requests: LoggedRequest[];
  close: () => Promise<void>;
}> {
  const mutations: any[] = [];
  const requests: LoggedRequest[] = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? "GET", url: req.url ?? "" });
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/graphql")) {
        mutations.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.end(
          JSON.stringify({
            data: {
              createCommitOnBranch: {
                commit: {
                  oid: "newoid",
                  url: "https://github.com/o/r/commit/newoid",
                  committer: { name: "bot", email: "b@e" },
                  signature: { isValid: true, state: "VALID", wasSignedByGitHub: true },
                },
              },
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ object: { sha: tip } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        mutations,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/**
 * A GitHub fake for the "branch does not exist yet" scenario: `opts.target`
 * 404s (as a fresh branch would), `opts.base` resolves to `opts.baseTip`, and
 * the repo's `default_branch` is `opts.base`. Every request is logged so a
 * test can assert no POST — no createBranch, no createCommitOnBranch — ever
 * reached the server.
 */
function fakeGitHubMissingBranch(opts: {
  target: string;
  base: string;
  baseTip: string;
}): Promise<{ url: string; requests: LoggedRequest[]; close: () => Promise<void> }> {
  const requests: LoggedRequest[] = [];
  const targetRefPath = `/git/ref/heads%2F${encodeURIComponent(opts.target)}`;
  const baseRefPath = `/git/ref/heads%2F${encodeURIComponent(opts.base)}`;
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? "GET", url: req.url ?? "" });
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const url = req.url ?? "";
      if (url.includes(targetRefPath)) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }
      if (url.includes(baseRefPath)) {
        res.end(JSON.stringify({ object: { sha: opts.baseTip } }));
        return;
      }
      if (url === "/repos/o/r") {
        res.end(JSON.stringify({ default_branch: opts.base }));
        return;
      }
      // Anything else — createBranch (POST git/refs) or createCommitOnBranch
      // (POST /graphql) — is a remote write this scenario must never reach.
      res.statusCode = 500;
      res.end(JSON.stringify({ message: `unexpected request in this test: ${req.method} ${url}` }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

const git = (dir: string, ...a: string[]) =>
  execFileSync("git", a, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@e",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@e",
    },
  });

function repo(): { dir: string; base: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "publish-tool-"));
  const g = (...a: string[]) => git(dir, ...a);
  g("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  g("add", "-A");
  g("commit", "-qm", "base");
  return {
    dir,
    base: g("rev-parse", "HEAD").trim(),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * A checkout sitting at `base` while the remote has moved on to `remoteTip`,
 * which added `their.txt`. Two routine situations have this exact shape: a
 * maintainer pushing to the PR branch mid-run (a supported recovery action),
 * and the default branch advancing while a build is in flight.
 */
function repoBehindRemote(): {
  dir: string;
  base: string;
  remoteTip: string;
  cleanup: () => void;
} {
  const r = repo();
  writeFileSync(join(r.dir, "their.txt"), "theirs\n");
  git(r.dir, "add", "-A");
  git(r.dir, "commit", "-qm", "theirs");
  const remoteTip = git(r.dir, "rev-parse", "HEAD").trim();
  // Keep the commit reachable so it stays in the object store, then put the
  // checkout back where it was — the remote is ahead, the checkout is not.
  git(r.dir, "branch", "theirs");
  git(r.dir, "reset", "--hard", "-q", r.base);
  return { dir: r.dir, base: r.base, remoteTip, cleanup: r.cleanup };
}

/**
 * A GitHub fake for the "create the branch, then publish to it" path:
 * `opts.target` 404s, `opts.base` resolves to `opts.baseTip`, and both the ref
 * creation and the publish mutation are accepted and recorded.
 */
function fakeGitHubNewBranch(opts: { target: string; base: string; baseTip: string }): Promise<{
  url: string;
  refCreations: any[];
  mutations: any[];
  close: () => Promise<void>;
}> {
  const refCreations: any[] = [];
  const mutations: any[] = [];
  const targetRefPath = `/git/ref/heads%2F${encodeURIComponent(opts.target)}`;
  const baseRefPath = `/git/ref/heads%2F${encodeURIComponent(opts.base)}`;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const url = req.url ?? "";
      const body = () => JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (url.endsWith("/graphql")) {
        mutations.push(body());
        res.end(
          JSON.stringify({
            data: {
              createCommitOnBranch: {
                commit: {
                  oid: "newoid",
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
      if (url.endsWith("/git/refs") && req.method === "POST") {
        refCreations.push(body());
        res.end(JSON.stringify({ ref: `refs/heads/${opts.target}` }));
        return;
      }
      if (url.includes(targetRefPath)) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }
      if (url.includes(baseRefPath)) {
        res.end(JSON.stringify({ object: { sha: opts.baseTip } }));
        return;
      }
      res.end(JSON.stringify({ default_branch: opts.base }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        refCreations,
        mutations,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/** The run's workspace defaults to the temp dir every test repo is created in:
 * a `path` outside the workspace is refused. */
async function callPublish(baseUrl: string, params: unknown, cwd: string = tmpdir()): Promise<any> {
  const tool = buildGitHubTools(staticAuth, { baseUrl, cwd }).find(
    (t) => t.name === "github_publish",
  );
  assert.ok(tool, "github_publish is not registered");
  const r = (await (tool as any).execute("call-1", params)) as { content: Array<{ text: string }> };
  return JSON.parse(r.content[0]!.text);
}

describe("github_publish", () => {
  test("is registered only in the repo-write profile", () => {
    assert.ok(PROFILE_TOOLS["repo-write"].includes("github_publish"));
    for (const p of ["read", "issues-write", "review-write"] as const) {
      assert.ok(!PROFILE_TOOLS[p].includes("github_publish"), `${p} must not allow publishing`);
    }
  });

  test("publishes the working tree and reports the verified commit", async () => {
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      writeFileSync(join(r.dir, "b.txt"), "new\n");
      const out = await callPublish(fake.url, {
        owner: "o",
        repo: "r",
        message: "fix: thing\n\nbody line",
        path: r.dir,
      });
      assert.equal(out.published, true);
      assert.equal(out.commit, "newoid");
      assert.equal(out.verified, true);
      // a.txt existed at the base (modified); b.txt did not (added). Checked
      // separately — concatenating both arrays before sorting would still pass
      // if the split were broken and everything landed in just one of them.
      assert.deepEqual(out.added, ["b.txt"]);
      assert.deepEqual(out.modified, ["a.txt"]);

      const input = fake.mutations[0].variables.input;
      assert.equal(input.expectedHeadOid, r.base);
      assert.deepEqual(input.message, { headline: "fix: thing", body: "body line" });
      // `status` must never reach GraphQL — FileAddition only accepts these two.
      assert.deepEqual(Object.keys(input.fileChanges.additions[0]).sort(), ["contents", "path"]);
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("with no path, publishes the RUN's cwd, not the host process's", async () => {
    // In-process runs (`--sandbox none`, gondolin) share the host process, whose
    // cwd is wherever the host was started — here, this package. Defaulting to
    // it diffed the host's own checkout against the target repo's base.
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      assert.notEqual(process.cwd(), r.dir);
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "fix: thing" }, r.dir);
      assert.equal(out.published, true, JSON.stringify(out));
      assert.deepEqual(out.modified, ["a.txt"]);
      // A relative `path` resolves against the run's cwd too.
      writeFileSync(join(r.dir, "a.txt"), "three\n");
      const rel = await callPublish(fake.url, { owner: "o", repo: "r", message: "fix: again", path: "." }, r.dir);
      assert.deepEqual(rel.modified, ["a.txt"], JSON.stringify(rel));
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("refuses a working tree whose github.com origin is a different repo, before any request (#504)", async () => {
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      execFileSync("git", ["remote", "add", "origin", "https://github.com/nearform/lastlight.git"], { cwd: r.dir });
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "fix: thing", path: r.dir });
      assert.match(JSON.stringify(out), /checkout of nearform\/lastlight, not o\/r/);
      assert.equal(fake.requests.length, 0);
      // The right repo (any case, ssh or https form) publishes.
      execFileSync("git", ["remote", "set-url", "origin", "git@github.com:O/R.git"], { cwd: r.dir });
      const ok = await callPublish(fake.url, { owner: "o", repo: "r", message: "fix: thing", path: r.dir });
      assert.equal(ok.published, true, JSON.stringify(ok));
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("include narrows what reaches GitHub to the listed pathspecs", async () => {
    // End-to-end proof that the schema parameter is wired through to the diff,
    // not just that diffWorktreeAgainst can narrow. The five artifact phases
    // pass `include: [".lastlight"]` so they publish exactly what their old
    // `git add .lastlight/` staged — a stray file the phase's test run left in
    // the checkout must not ride along into the user's branch.
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      execFileSync("mkdir", ["-p", join(r.dir, ".lastlight")]);
      writeFileSync(join(r.dir, ".lastlight", "verdict.md"), "APPROVED\n");
      writeFileSync(join(r.dir, "coverage.xml"), "stray\n");
      writeFileSync(join(r.dir, "a.txt"), "touched by the test run\n");

      const out = await callPublish(fake.url, {
        owner: "o",
        repo: "r",
        message: "review: verdict",
        path: r.dir,
        include: [".lastlight"],
      });
      assert.equal(out.published, true);
      assert.deepEqual(out.added, [".lastlight/verdict.md"]);
      assert.deepEqual(out.modified, []);

      const additions = fake.mutations[0].variables.input.fileChanges.additions;
      assert.deepEqual(
        additions.map((a: { path: string }) => a.path),
        [".lastlight/verdict.md"],
        "only the included pathspec may reach the signed-commit mutation",
      );
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("an empty include says so, rather than blaming an unchanged tree", async () => {
    // Callers are told to trust this string — pr-fix.md routes `published:
    // false` straight to `outcome=no-change`. Reporting "the working tree
    // matches the branch" for what is really a caller error would have the
    // agent record a real, unpublished change as nothing to do.
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "genuinely changed\n");
      const out = await callPublish(fake.url, {
        owner: "o",
        repo: "r",
        message: "m",
        path: r.dir,
        include: [],
      });
      assert.equal(out.published, false);
      assert.match(out.reason, /`include` was an empty list/);
      assert.doesNotMatch(out.reason, /working tree matches the branch/);
      assert.equal(fake.mutations.length, 0);
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("reports a no-op instead of failing when nothing changed", async () => {
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "m", path: r.dir });
      assert.equal(out.published, false);
      assert.match(out.reason, /nothing to publish/i);
      assert.equal(fake.mutations.length, 0);
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("refuses BEFORE publishing when a change needs an inexpressible mode", async () => {
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "run.sh"), "#!/bin/sh\n");
      chmodSync(join(r.dir, "run.sh"), 0o755);
      const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "m", path: r.dir });
      assert.ok(out.error, "expected a structured error");
      assert.match(out.error, /run\.sh/);
      assert.match(out.error, /100755/);
      // Nothing may reach GitHub — the refusal is atomic.
      assert.equal(fake.mutations.length, 0);
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("never falls back to git push", async () => {
    // The whole point: a failure must surface, not quietly publish unsigned.
    const r = repo();
    const fake = await fakeGitHub("some-other-tip");
    // GIT_TRACE writes to a plain file, independent of the child's stdio (which
    // the tool pipes and discards on failure) — the only way from outside to
    // prove `git fetch` was actually invoked rather than skipped. A real fake
    // git-over-HTTP remote can't do this job here: the tool shells out with
    // execFileSync, which blocks this SAME process's event loop, so a Node
    // http-server standing in for `origin` would never get scheduled to reply
    // (verified empirically — it hangs until the tool's own fetch timeout).
    const traceFile = join(tmpdir(), `publish-tool-trace-${process.pid}-${Date.now()}.log`);
    const prevTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = traceFile;
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "m", path: r.dir });
      // The tip we were told is not in the local object store, so the tool must
      // stop rather than guess a base.
      assert.ok(out.error);
      assert.match(out.error, /some-other-tip/);
      const trace = existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "";
      assert.match(
        trace,
        // The safe `-c` prefix sits between `git` and `fetch`.
        /git (?:-c \S+ )*fetch --depth=1 origin some-other-tip/,
        "expected the tool to actually invoke git fetch, not skip straight to refusing",
      );
      // The name of this test: it must fetch, never push, and never reach GitHub.
      assert.doesNotMatch(trace, /git push/);
      assert.equal(fake.mutations.length, 0);
    } finally {
      if (prevTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = prevTrace;
      rmSync(traceFile, { force: true });
      await fake.close();
      r.cleanup();
    }
  });

// Issue #442 — the bot OWNS the branch. A non-bot commit on a
  // `dependabot/*` or `renovate/*` ref makes the bot abandon the PR on its
  // next sync ("edited by someone other than Dependabot"), so the tool's job is
  // to refuse BEFORE any GraphQL mutation runs (issue #442).
  test("refuses a publish to a dependabot/* branch — issue #442", async () => {
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      for (const [branch, prefix] of [
        ["dependabot/npm_and_yarn/lodash-4.17.21", "dependabot/"],
        ["dependabot/pip/twine-5.0.0", "dependabot/"],
        ["renovate/lodash-4.x", "renovate/"],
      ] as const) {
        const out = await callPublish(fake.url, {
          owner: "o",
          repo: "r",
          message: "m",
          branch,
          path: r.dir,
        });
        assert.ok(out.error, `expected a refusal for ${prefix}*`);
        assert.match(
          out.error,
          new RegExp(`branch \`${branch}\``),
          "the refusal must name the rejected branch so the agent can read it",
        );
        assert.match(
          out.error,
          new RegExp(`\\b${prefix.replace(/\//g, "")}\\b`),
          "the refusal must name the rejected bot-owner prefix",
        );
        assert.match(out.error, /Nothing was published/);
        assert.match(
          out.error,
          /do not .*(fall back to|work around).*git push/i,
          "the refusal must forbid the git-push workaround",
        );
        if (prefix === "renovate/") {
          assert.match(
            out.error,
            /does NOT parse `@dependabot` slash commands/i,
            "the Renovate refusal must redirect to the right primitive (the rebase label, not a slash command)",
          );
          assert.match(
            out.error,
            /`github_add_labels`/,
            "the Renovate refusal must name github_add_labels as the next step",
          );
          assert.match(
            out.error,
            /`rebase`/,
            "the Renovate refusal must name the rebase label that drives Renovate",
          );
          assert.doesNotMatch(
            out.error,
            /@dependabot rebase/,
            "the Renovate refusal MUST NOT mention @dependabot commands (Renovate does not parse them)",
          );
          assert.doesNotMatch(
            out.error,
            /@dependabot recreate/,
            "the Renovate refusal MUST NOT mention @dependabot commands (Renovate does not parse them)",
          );
        } else {
          assert.match(
            out.error,
            /@dependabot rebase/,
            "the Dependabot refusal must name the @dependabot rebase slash command",
          );
          assert.match(
            out.error,
            /@dependabot recreate/,
            "the Dependabot refusal must name the @dependabot recreate slash command",
          );
          assert.match(
            out.error,
            /`github_add_issue_comment`/,
            "the Dependabot refusal must name github_add_issue_comment as the next step",
          );
        }
      }
      assert.equal(fake.mutations.length, 0, "no write may reach GitHub");
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("refuses a dependabot-bot/* publish (renovate-style Renovate prefix) — issue #442", async () => {
    // The shipped prefix list also covers `renovate-bot/` — a Renovate config
    // that uses the bot-style branch naming instead of the default `renovate/`.
    // A non-bot commit on one of those still triggers bot force-push, so the
    // guard refuses with the right primitive (the rebase label), not the wrong
    // one (the @dependabot comment).
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, {
        owner: "o",
        repo: "r",
        message: "m",
        branch: "renovate-bot/lodash-4.x",
        path: r.dir,
      });
      assert.ok(out.error);
      assert.match(out.error, /branch `renovate-bot\/lodash-4\.x`/);
      assert.match(out.error, /Nothing was published/);
      assert.match(out.error, /`github_add_labels`/);
      assert.match(out.error, /do not .*(fall back to|work around).*git push/i);
      assert.doesNotMatch(out.error, /@dependabot rebase/);
      assert.doesNotMatch(out.error, /@dependabot recreate/);
      assert.equal(fake.mutations.length, 0);
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("refuses a dependabot/* publish even when the checkout branch is different", async () => {
    // The branch argument names the TARGET — it does not have to match the
    // checkout's current branch. A bot that slipped an explicit `branch:`
    // through must still hit the same refusal.
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, {
        owner: "o",
        repo: "r",
        message: "m",
        branch: "dependabot/npm_and_yarn/typescript-eslint-parser-8.71.0",
        path: r.dir,
      });
      assert.ok(out.error);
      assert.match(out.error, /dependabot\/npm_and_yarn\/typescript-eslint-parser-8\.71\.0/);
      assert.equal(fake.mutations.length, 0);
    } finally {
      await fake.close();
      r.cleanup();
    }
  });



  test("refuses before creating a branch that doesn't exist yet — no remote write happens", async () => {
    // This is the scenario Important 1 in review got wrong: when the target
    // branch is missing, createBranch used to run BEFORE the refusal checks,
    // so an unsupported-mode refusal still left a branch created on GitHub.
    const r = repo();
    const fake = await fakeGitHubMissingBranch({
      target: "feat/new",
      base: "main",
      baseTip: r.base,
    });
    try {
      writeFileSync(join(r.dir, "run.sh"), "#!/bin/sh\n");
      chmodSync(join(r.dir, "run.sh"), 0o755);
      const out = await callPublish(fake.url, {
        owner: "o",
        repo: "r",
        message: "m",
        branch: "feat/new",
        path: r.dir,
      });
      assert.ok(out.error, "expected a structured error");
      assert.match(out.error, /run\.sh/);
      assert.match(out.error, /100755/);
      // The tool had to read the target ref (404), the repo's default_branch,
      // and the base ref to resolve what to diff against — but must never POST
      // (no createBranch, no createCommitOnBranch).
      assert.ok(
        fake.requests.length > 0,
        "expected the tool to have read at least the branch tips",
      );
      assert.deepEqual(
        fake.requests.filter((req) => req.method !== "GET"),
        [],
        `expected only GET requests, got: ${JSON.stringify(fake.requests)}`,
      );
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("refuses when the branch tip is not in this checkout's history", async () => {
    // `git push` used to answer this for us by rejecting a non-fast-forward.
    // The signed path has no equivalent: the change set is "working tree vs the
    // tip we read", so a tip the checkout does not contain records every file
    // that commit added as a DELETION — and `expectedHeadOid` accepts it,
    // because the tip has not moved since we read it.
    const r = repoBehindRemote();
    const fake = await fakeGitHub(r.remoteTip);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "m", path: r.dir });
      assert.ok(out.error, "expected a refusal");
      assert.match(out.error, new RegExp(r.remoteTip));
      // Both recoveries, because they are not interchangeable: a reset for our
      // own already-published commit, a commit-then-merge for somebody else's.
      // A bare `git merge` is NOT one of them — it aborts on the uncommitted
      // changes this refusal always fires with (reproduced in review).
      assert.match(out.error, /git fetch origin main && git reset --mixed origin\/main/);
      assert.match(
        out.error,
        /git fetch origin main && git add -A && git commit -m wip && git merge origin\/main/,
      );
      assert.match(out.error, /github_list_commits/);
      assert.equal(fake.mutations.length, 0);
      assert.deepEqual(
        fake.requests.filter((req) => req.method !== "GET"),
        [],
        `expected only GET requests, got: ${JSON.stringify(fake.requests)}`,
      );
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("creates a new branch at a commit this checkout descends from", async () => {
    // The build family creates its branch on the first publish. Basing it on
    // the CURRENT default-branch tip strands the branch ahead of the workspace
    // whenever `main` advanced since the clone: the local sync then leaves the
    // checkout showing main's new files as deleted, and the next whole-tree
    // publish deletes them for real. The shared commit is the right base.
    const r = repoBehindRemote();
    const fake = await fakeGitHubNewBranch({
      target: "feat/new",
      base: "main",
      baseTip: r.remoteTip,
    });
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, {
        owner: "o",
        repo: "r",
        message: "m",
        branch: "feat/new",
        path: r.dir,
      });
      assert.equal(out.published, true, `expected a publish, got ${JSON.stringify(out)}`);
      assert.deepEqual(out.deleted, [], "main's new file must not be published as a deletion");
      assert.deepEqual(
        fake.refCreations.map((c) => c.sha),
        [r.base],
      );
      assert.equal(fake.mutations[0].variables.input.expectedHeadOid, r.base);
      assert.deepEqual(fake.mutations[0].variables.input.fileChanges.deletions, []);
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("refuses to create a branch when the checkout shares no commit with the base", async () => {
    const r = repo();
    const emptyTree = git(r.dir, "hash-object", "-t", "tree", "/dev/null").trim();
    const unrelated = git(r.dir, "commit-tree", "-m", "unrelated", emptyTree).trim();
    git(r.dir, "update-ref", "refs/heads/unrelated", unrelated);
    const fake = await fakeGitHubMissingBranch({
      target: "feat/new",
      base: "main",
      baseTip: unrelated,
    });
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, {
        owner: "o",
        repo: "r",
        message: "m",
        branch: "feat/new",
        path: r.dir,
      });
      assert.ok(out.error, "expected a refusal");
      assert.match(out.error, /main/);
      assert.deepEqual(
        fake.requests.filter((req) => req.method !== "GET"),
        [],
        `expected only GET requests, got: ${JSON.stringify(fake.requests)}`,
      );
    } finally {
      await fake.close();
      r.cleanup();
    }
  });
});

describe("github_publish — workspace containment", () => {
  test("refuses a path outside the run's workspace, before any request", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "publish-ws-"));
    const r = repo(); // a sibling of the workspace, not inside it
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      for (const path of [r.dir, `../${r.dir.split("/").pop()}`, "/"]) {
        const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "m", path }, workspace);
        assert.match(JSON.stringify(out), /outside the workspace/, path);
      }
      assert.equal(fake.requests.length, 0);
    } finally {
      await fake.close();
      r.cleanup();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("refuses a symlink inside the workspace that points out of it", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "publish-ws-"));
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      symlinkSync(r.dir, join(workspace, "link"));
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "m", path: "link" }, workspace);
      assert.match(JSON.stringify(out), /outside the workspace/);
      assert.equal(fake.requests.length, 0);
    } finally {
      await fake.close();
      r.cleanup();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("publishes a checkout inside the workspace", async () => {
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const parent = join(r.dir, "..");
      const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "m", path: r.dir.split("/").pop() }, parent);
      assert.equal(out.published, true, JSON.stringify(out));
    } finally {
      await fake.close();
      r.cleanup();
    }
  });
});

describe("github_publish local sync", () => {
  test("reports the git failure reason instead of throwing, and never touches the files", async () => {
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, { owner: "o", repo: "r", message: "m", path: r.dir });
      assert.equal(out.published, true);
      // No `origin` remote in this temp repo, so the fetch cannot succeed — the
      // tool must report git's actual stderr reason (not the generic "Command
      // failed: …" wrapper, and not throw), and must leave the file alone.
      assert.equal(
        out.local_sync,
        "skipped: fatal: 'origin' does not appear to be a git repository",
      );
      assert.equal(readFileSync(join(r.dir, "a.txt"), "utf8"), "two\n");
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("resets local HEAD onto the published commit on success", async () => {
    // A real second repo stands in for the GitHub remote so `git fetch origin`
    // has something to fetch — the oid the fake GraphQL server hands back has
    // to exist as a real commit for `git reset --mixed` to succeed against it.
    const r = repo();
    const remoteDir = mkdtempSync(join(tmpdir(), "publish-tool-remote-"));
    try {
      execFileSync("git", ["clone", "-q", r.dir, remoteDir]);
      execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@e",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "published",
        ],
        { cwd: remoteDir },
      );
      const publishedOid = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: remoteDir,
        encoding: "utf8",
      }).trim();
      execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: r.dir });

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
          res.end(JSON.stringify({ object: { sha: r.base } }));
        });
      });
      await new Promise<void>((res2) => server.listen(0, "127.0.0.1", () => res2()));
      const { port } = server.address() as AddressInfo;
      try {
        writeFileSync(join(r.dir, "a.txt"), "two\n");
        const out = await callPublish(`http://127.0.0.1:${port}`, {
          owner: "o",
          repo: "r",
          message: "m",
          path: r.dir,
        });
        assert.equal(out.local_sync, "ok");
        assert.equal(
          execFileSync("git", ["rev-parse", "HEAD"], { cwd: r.dir, encoding: "utf8" }).trim(),
          publishedOid,
        );
      } finally {
        await new Promise<void>((res2) => server.close(() => res2()));
      }
    } finally {
      rmSync(remoteDir, { recursive: true, force: true });
      r.cleanup();
    }
  });

  test("skips the sync rather than repointing whichever branch is checked out", async () => {
    // Reviewer-caught bug: `reset --mixed` moves the CURRENT branch, not
    // necessarily `target` — `branch` can name a different branch than the one
    // checked out. Publishing to "feature" while sitting on "main" must never
    // silently move local "main" onto the "feature" commit.
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(fake.url, {
        owner: "o",
        repo: "r",
        message: "m",
        branch: "feature",
        path: r.dir,
      });
      assert.equal(out.published, true);
      assert.equal(out.local_sync, "skipped: published to feature, checked out on main");
      const branchName = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: r.dir,
        encoding: "utf8",
      }).trim();
      const head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: r.dir,
        encoding: "utf8",
      }).trim();
      assert.equal(branchName, "main");
      assert.equal(head, r.base, "local main must not have moved");
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("fails loudly when GitHub did not sign the commit it created", async () => {
    const r = repo();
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
                    oid: "unsignedoid",
                    url: "u",
                    committer: null,
                    signature: { isValid: false, state: "UNSIGNED", wasSignedByGitHub: false },
                  },
                },
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ object: { sha: r.base } }));
      });
    });
    await new Promise<void>((res2) => server.listen(0, "127.0.0.1", () => res2()));
    const { port } = server.address() as AddressInfo;
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(`http://127.0.0.1:${port}`, {
        owner: "o",
        repo: "r",
        message: "m",
        path: r.dir,
      });
      assert.ok(out.error);
      assert.match(out.error, /unsignedoid/);
      assert.match(out.error, /did not sign/i);
    } finally {
      await new Promise<void>((res2) => server.close(() => res2()));
      r.cleanup();
    }
  });
});

describe("github_publish signature assertion", () => {
  test("fails loudly when GitHub signed the commit but the signature is not valid", async () => {
    // wasSignedByGitHub can be true while isValid is false — e.g. a signature
    // GitHub attached but could not verify. Reporting `verified: true` here
    // would be exactly the misleading blob-nobody-reads outcome this task
    // exists to close off.
    const r = repo();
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
                    oid: "badoid",
                    url: "u",
                    committer: { name: "GitHub", email: "noreply@github.com" },
                    signature: { isValid: false, state: "BAD_CERT", wasSignedByGitHub: true },
                  },
                },
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ object: { sha: r.base } }));
      });
    });
    await new Promise<void>((res2) => server.listen(0, "127.0.0.1", () => res2()));
    const { port } = server.address() as AddressInfo;
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(`http://127.0.0.1:${port}`, {
        owner: "o",
        repo: "r",
        message: "m",
        path: r.dir,
      });
      assert.ok(out.error);
      assert.match(out.error, /badoid/);
      assert.match(out.error, /not valid/i);
      assert.notEqual(out.verified, true);
    } finally {
      await new Promise<void>((res2) => server.close(() => res2()));
      r.cleanup();
    }
  });

  test("fails loudly when the commit came back with no signature at all", async () => {
    // GraphQL reports an unsigned commit as `signature: null` — it is the
    // ordinary shape of the failure this assertion exists for, not a "not yet".
    // Passing it through would report `published: true, verified: null` for a
    // commit that blocks the PR, and nothing tells the agent to read `verified`.
    const r = repo();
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
                    oid: "nosigoid",
                    url: "u",
                    committer: { name: "GitHub", email: "noreply@github.com" },
                    signature: null,
                  },
                },
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ object: { sha: r.base } }));
      });
    });
    await new Promise<void>((res2) => server.listen(0, "127.0.0.1", () => res2()));
    const { port } = server.address() as AddressInfo;
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(`http://127.0.0.1:${port}`, {
        owner: "o",
        repo: "r",
        message: "m",
        path: r.dir,
      });
      assert.ok(out.error, "expected a structured error");
      assert.match(out.error, /nosigoid/);
      assert.match(out.error, /unsigned/i);
      assert.notEqual(out.published, true);
    } finally {
      await new Promise<void>((res2) => server.close(() => res2()));
      r.cleanup();
    }
  });

  test("names STALE_DATA explicitly instead of surfacing the raw GraphQL error", async () => {
    // GitHub's REST getRef can lag its own GraphQL write path (see
    // docs/plans/signed-commit-publish/00-findings.md #4), so a mutation can be
    // rejected as stale even with nothing else pushing. A retry here is wrong —
    // the change set is worktree-vs-tip, so rebasing onto a moved tip would
    // render another party's additions as deletions — but the agent needs to
    // know a plain re-run is likely to work, not that the branch is broken.
    const r = repo();
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url?.endsWith("/graphql")) {
          res.end(
            JSON.stringify({
              errors: [
                {
                  type: "STALE_DATA",
                  message: `Expected branch to point to "${r.base}" but it did not.  Pull and try again.`,
                },
              ],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ object: { sha: r.base } }));
      });
    });
    await new Promise<void>((res2) => server.listen(0, "127.0.0.1", () => res2()));
    const { port } = server.address() as AddressInfo;
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callPublish(`http://127.0.0.1:${port}`, {
        owner: "o",
        repo: "r",
        message: "m",
        path: r.dir,
      });
      assert.ok(out.error);
      assert.match(out.error, /STALE_DATA/);
      assert.match(out.error, /re-run/i);
      assert.doesNotMatch(out.error, /Pull and try again/);
    } finally {
      await new Promise<void>((res2) => server.close(() => res2()));
      r.cleanup();
    }
  });
});

async function callCreateOrUpdateFile(baseUrl: string, params: unknown): Promise<any> {
  const tool = buildGitHubTools(staticAuth, { baseUrl }).find(
    (t) => t.name === "github_create_or_update_file",
  );
  assert.ok(tool, "github_create_or_update_file is not registered");
  const r = (await (tool as any).execute("call-1", params)) as { content: Array<{ text: string }> };
  try {
    return JSON.parse(r.content[0]!.text);
  } catch {
    return { error: r.content[0]!.text };
  }
}

describe("github_create_or_update_file — bot-branch guard (issue #442)", () => {
  test("refuses a write to a dependabot/* branch", async () => {
    // The `REPO_WRITE_TOOLS` list includes `github_create_or_update_file`, so the
    // same bot-branch protection introduced on `github_publish` must also live
    // here — a non-bot commit on a `dependabot/*` / `renovate/*` branch still
    // force-pushes the bot away (issue #442). Pinned per-prefix.
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      for (const [branch, prefix] of [
        ["dependabot/npm_and_yarn/lodash-4.17.21", "dependabot/"],
        ["renovate/lodash-4.x", "renovate/"],
      ] as const) {
        const out = await callCreateOrUpdateFile(fake.url, {
          owner: "o",
          repo: "r",
          path: "a.txt",
          content: "two\n",
          message: "m",
          branch,
        });
        assert.ok(out.error, `expected a refusal for ${prefix}*`);
        assert.match(out.error, new RegExp(`branch \`${branch}\``));
        assert.match(out.error, /Nothing was published/);
        assert.match(out.error, /do not .*(fall back to|work around).*git push/i);
        if (prefix === "renovate/") {
          assert.match(out.error, /`github_add_labels`/);
          assert.doesNotMatch(out.error, /@dependabot rebase/);
          assert.doesNotMatch(out.error, /@dependabot recreate/);
        } else {
          assert.match(out.error, /@dependabot rebase/);
          assert.match(out.error, /@dependabot recreate/);
          assert.match(out.error, /`github_add_issue_comment`/);
        }
      }
      assert.equal(fake.mutations.length, 0);
    } finally {
      await fake.close();
      r.cleanup();
    }
  });

  test("accepts a write when no branch is supplied (default branch)", async () => {
    // `branch` is optional and absent here. With no branch the tool writes to
    // the repo's default branch (e.g. `main`), which isn't bot-owned — the
    // guard must NOT trip on a missing branch.
    const r = repo();
    const fake = await fakeGitHub(r.base);
    try {
      writeFileSync(join(r.dir, "a.txt"), "two\n");
      const out = await callCreateOrUpdateFile(fake.url, {
        owner: "o",
        repo: "r",
        path: "a.txt",
        content: "two\n",
        message: "m",
      });
      assert.ok(!out.error, `expected success, got ${JSON.stringify(out)}`);
    } finally {
      await fake.close();
      r.cleanup();
    }
  });
});
