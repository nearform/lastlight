import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { stripReviewIntentMarker } from "#src/engine/github/review-intent-marker.js";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

// phase-executor imports these at module load; stub them (runPostReview itself
// touches none of them).
vi.mock("#src/engine/agent-executor.js", () => ({
  executeAgent: vi.fn(),
  executeCommand: vi.fn(),
}));
vi.mock("#src/admin/docker.js", () => ({ listRunningContainers: vi.fn(async () => []) }));
vi.mock("#src/workflows/loader.js", () => ({
  loadPromptTemplate: vi.fn(() => ""),
  resolveSkillPaths: vi.fn(() => undefined),
}));

import { GitHubPostReviewHandler, reviewPoster, type PostReviewRunScope } from "#src/workflows/handlers/post-review.js";
import type { TemplateContext } from "#src/workflows/templates.js";
import { setRuntimeConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import type { ReviewConfig } from "lastlight-shared/config-types";
// The COMPLETE review block (durations included) is derived from config/default.yaml by core (#385).
import { defaultReviewConfig } from "#src/config/config.js";
import { findingFingerprint } from "#src/engine/review-ledger.js";

/**
 * Integration test for the first-class `post-review` action
 * (`PhaseExecutor.runPostReview`) — the regression for the "workflow ran but
 * posted nothing" bug. Mirrors the evals mock: a tiny HTTP server that records
 * every `POST /pulls/:n/reviews`, so we prove a review lands from findings that
 * carry NO pr_number/base_ref/head_sha (the harness supplies them).
 */

interface RecordedReview {
  owner: string;
  repo: string;
  pr: string;
  body: unknown;
}

// The GitHub-API fallback (#2) fetches these when there's no local checkout
// (k8s). PR_DIFF is a minimal unified diff where src/foo.ts gains a line at
// new-line 10 — parseDiff yields RIGHT:10, so a finding at that line anchors
// inline instead of being demoted to the body.
const HEAD_SHA = "abc1234def5678901234567890abcdef12345678";
const PR_DIFF = [
  "diff --git a/src/foo.ts b/src/foo.ts",
  "index 1111111..2222222 100644",
  "--- a/src/foo.ts",
  "+++ b/src/foo.ts",
  "@@ -7,3 +7,4 @@",
  " line7",
  " line8",
  " line9",
  "+line10-added",
  "",
].join("\n");

function startMock(): {
  server: Server;
  url: string;
  reviews: RecordedReview[];
  comparedBaseheads: string[];
  setCompareFiles: (files: string[]) => void;
  setPriorReviews: (reviews: unknown[]) => void;
  setDiscussionThreads: (threads: unknown[] | null) => void;
  setPrDiff: (diff: string) => void;
} {
  const reviews: RecordedReview[] = [];
  let prDiff = PR_DIFF;
  const comparedBaseheads: string[] = [];
  let compareFiles: string[] = [];
  let priorReviews: unknown[] = [];
  let discussionThreads: unknown[] | null = null;
  const server = createServer((req, res) => {
    // `?per_page=100` rides along on the paginated GET, so the path must not be
    // `$`-anchored — it was, so every reviews read 404'd and the idempotency
    // check silently never fired.
    const m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/([^/]+)\/reviews(?:\?|$)/.exec(req.url || "");
    if (req.method === "POST" && m) {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        reviews.push({ owner: m[1]!, repo: m[2]!, pr: m[3]!, body: raw ? JSON.parse(raw) : {} });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 1, state: "COMMENTED" }));
      });
      return;
    }
    // getBotReviewHistory lists reviews — empty by default so we never
    // short-circuit; `setPriorReviews` seeds a history for the duplicate guard.
    if (req.method === "GET" && m) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(priorReviews));
      return;
    }
    // repos.compareCommitsWithBasehead — the staleness check's delta read
    // (issue #271). `compareFiles` is set per-test; unset means "no comparison
    // was expected here".
    const cm = /^\/repos\/([^/]+)\/([^/]+)\/compare\/(.+)$/.exec(req.url || "");
    if (req.method === "GET" && cm) {
      comparedBaseheads.push(decodeURIComponent(cm[3]!));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ahead", files: compareFiles.map((filename) => ({ filename })) }));
      return;
    }
    // pulls.get — the GitHub-API fallback for head SHA (JSON) or the PR diff
    // (Accept: application/vnd.github.diff). Used when there's no local checkout.
    const pm = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/([^/]+)$/.exec(req.url || "");
    if (req.method === "GET" && pm) {
      if (String(req.headers.accept || "").includes("diff")) {
        // charset=utf-8 so Octokit parses the body as text (a string), matching
        // real GitHub — without it Octokit returns an ArrayBuffer.
        res.writeHead(200, { "content-type": "application/vnd.github.diff; charset=utf-8" });
        res.end(prDiff);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ number: Number(pm[3]), head: { sha: HEAD_SHA } }));
      return;
    }
    // repos.getCollaboratorPermissionLevel — who may close a finding by
    // resolving its thread: only "maintainer" has write access here.
    const perm = /^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(req.url || "");
    if (req.method === "GET" && perm) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ permission: perm[1] === "maintainer" ? "write" : "read" }));
      return;
    }
    if (req.method === "POST" && req.url === "/graphql" && discussionThreads !== null) {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  author: { login: "contributor" },
                  reviews: { nodes: [] },
                  comments: { nodes: [] },
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: discussionThreads,
                  },
                },
              },
            },
          }),
        );
      });
      return;
    }
    res.writeHead(404).end("{}");
  });
  return {
    server,
    url: "",
    reviews,
    comparedBaseheads,
    setCompareFiles: (files: string[]) => {
      compareFiles = files;
    },
    setPriorReviews: (reviews: unknown[]) => {
      priorReviews = reviews;
    },
    setDiscussionThreads: (threads: unknown[] | null) => {
      discussionThreads = threads;
    },
    setPrDiff: (diff: string) => {
      prDiff = diff;
    },
  };
}

/** What one post-review step came to: the shape every assertion below reads. */
interface PostOutcome {
  status: "succeeded" | "failed";
  results: { phase: string; success: boolean; output: string; error?: string }[];
}

/**
 * Post-review as a durable pr-review runs it (`post-review:plan` →
 * `post-review:publish` → `post-review:ledger`, `durable/services.ts`), folded
 * into one call; `failed` collects every error the step reports.
 */
async function runPostReview(run: PostReviewRunScope, failed: string[]): Promise<PostOutcome> {
  const poster = reviewPoster(run);
  const fail = (error: string): PostOutcome => {
    failed.push(error);
    return { status: "failed", results: [{ phase: "post-review", success: false, output: "", error }] };
  };
  const succeed = (output: string): PostOutcome => ({ status: "succeeded", results: [{ phase: "post-review", success: true, output }] });
  const plan = await poster.plan();
  if (plan.action === "fail") return fail(plan.error);
  if (plan.action === "done") {
    await poster.ledger(plan.ledger ?? null, plan.hostRepoDir);
    return succeed(plan.summary);
  }
  const published = await poster.publish(plan);
  if (!published.success) return fail(published.error);
  await poster.ledger(plan.ledger, plan.hostRepoDir);
  return succeed(published.summary);
}

describe("post-review action (runPostReview)", () => {
  let server: Server;
  let baseUrl: string;
  let reviews: RecordedReview[];
  let comparedBaseheads: string[];
  let setCompareFiles: (files: string[]) => void;
  let setPriorReviews: (reviews: unknown[]) => void;
  let setDiscussionThreads: (threads: unknown[] | null) => void;
  let setPrDiff: (diff: string) => void;
  let stateDir: string;
  let savedToken: string | undefined;

  beforeEach(async () => {
    const mock = startMock();
    server = mock.server;
    reviews = mock.reviews;
    comparedBaseheads = mock.comparedBaseheads;
    setCompareFiles = mock.setCompareFiles;
    setPriorReviews = mock.setPriorReviews;
    setDiscussionThreads = mock.setDiscussionThreads;
    setPrDiff = mock.setPrDiff;
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stateDir = mkdtempSync(join(tmpdir(), "post-review-"));
    savedToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "test-token";
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(stateDir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedToken;
  });

  function seedFindings(taskId: string, repo: string, doc: unknown | null): void {
    const dir = join(stateDir, "sandboxes", taskId, repo, ".lastlight", "pr-review");
    if (doc === null) return; // simulate a missing file
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "findings.json"), JSON.stringify(doc));
  }

  /** Write one survey's `hypotheses/<family>.jsonl` beside findings.json. */
  function seedHypotheses(taskId: string, repo: string, family: string, rows: object[]): void {
    const dir = join(stateDir, "sandboxes", taskId, repo, ".lastlight", "pr-review", "hypotheses");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${family}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n"));
  }

  function makeExecutor(
    taskId: string,
    ctxOverrides: Partial<TemplateContext> = {},
    scope: Pick<PostReviewRunScope, "modelFor" | "chat" | "store" | "workflowId" | "readRecord"> = {},
  ) {
    const ctx: TemplateContext = {
      owner: "acme",
      repo: "widget",
      issueNumber: 42, // = PR number for a PR event
      issueTitle: "",
      issueBody: "",
      issueLabels: [],
      commentBody: "",
      sender: "cli",
      branch: "b",
      taskId,
      issueDir: ".lastlight/issue-42",
      bootstrapLabel: "x",
      // Every PR dispatch carries the head it was dispatched for
      // (`renderContext`); with no local checkout it pins the review.
      headSha: HEAD_SHA,
      ...ctxOverrides,
    };
    const run: PostReviewRunScope = {
      ctx,
      config: { githubApiBaseUrl: baseUrl, sandboxDir: join(stateDir, "sandboxes"), stateDir } as unknown as PostReviewRunScope["config"],
      taskId,
      ...scope,
    };
    const rep = { failed: [] as string[] };
    return { executor: { execute: (_node?: unknown, _outputs?: unknown) => runPostReview(run, rep.failed) }, rep };
  }

  it("posts a review from content-only findings (no pr_number/base_ref/head_sha)", async () => {
    const taskId = "widget-42-pr-review";
    seedFindings(taskId, "widget", {
      summary: "Looks good.",
      event: "APPROVE",
      findings: [],
    });
    const { executor, rep } = makeExecutor(taskId);
    const outcome = await executor.execute();
    expect(outcome.status).toBe("succeeded");
    expect(rep.failed).toHaveLength(0);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.pr).toBe("42");
    const body = reviews[0]!.body as { event: string; body: string };
    expect(body.event).toBe("APPROVE");
    expect(body.body).toContain("Looks good.");
  });

  it("never APPROVEs over a human's standing CHANGES_REQUESTED — posts a COMMENT instead", async () => {
    const human = (state: string, at: string) => ({ user: { login: "alice", type: "User" }, state, commit_id: "old", submitted_at: at, body: "" });
    // A later COMMENTED review does not lift the change request.
    setPriorReviews([human("CHANGES_REQUESTED", "2026-01-01T00:00:00Z"), human("COMMENTED", "2026-01-02T00:00:00Z")]);
    const taskId = "widget-42-pr-review";
    seedFindings(taskId, "widget", { summary: "Looks good.", event: "APPROVE", findings: [] });
    const { executor } = makeExecutor(taskId);
    const outcome = await executor.execute();
    expect(outcome.status).toBe("succeeded");
    expect((reviews[0]!.body as { event: string }).event).toBe("COMMENT");
  });

  it("normalises the agent's event before the floors: a lower-case approve still meets the CHANGES_REQUESTED floor", async () => {
    const human = (state: string, at: string) => ({ user: { login: "alice", type: "User" }, state, commit_id: "old", submitted_at: at, body: "" });
    setPriorReviews([human("CHANGES_REQUESTED", "2026-01-01T00:00:00Z")]);
    const taskId = "widget-42-pr-review";
    seedFindings(taskId, "widget", { summary: "Looks good.", event: "approve", findings: [] });
    const { executor } = makeExecutor(taskId);
    expect((await executor.execute()).status).toBe("succeeded");
    expect((reviews[0]!.body as { event: string }).event).toBe("COMMENT");
  });

  it("posts an event outside APPROVE / COMMENT / REQUEST_CHANGES as a COMMENT", async () => {
    const taskId = "widget-42-pr-review";
    seedFindings(taskId, "widget", { summary: "Looks good.", event: "Approved", findings: [] });
    const { executor } = makeExecutor(taskId);
    expect((await executor.execute()).status).toBe("succeeded");
    expect((reviews[0]!.body as { event: string }).event).toBe("COMMENT");
  });

  it("APPROVEs once that human's later review approved", async () => {
    const human = (state: string, at: string) => ({ user: { login: "alice", type: "User" }, state, commit_id: "old", submitted_at: at, body: "" });
    setPriorReviews([human("CHANGES_REQUESTED", "2026-01-01T00:00:00Z"), human("APPROVED", "2026-01-02T00:00:00Z")]);
    const taskId = "widget-42-pr-review";
    seedFindings(taskId, "widget", { summary: "Looks good.", event: "APPROVE", findings: [] });
    const { executor } = makeExecutor(taskId);
    await executor.execute();
    expect((reviews[0]!.body as { event: string }).event).toBe("APPROVE");
  });

  it("posts from prNumber alone when issueNumber is absent (real PR webhook ctx)", async () => {
    // A `pr.opened`/`synchronize`/`reopened` webhook routes with only prNumber
    // (router drops the issue mirror), so simple.ts builds a ctx with
    // issueNumber: 0 + prNumber set. Regression for a real PR review that
    // computed findings but failed post-review with "no PR number in run
    // context" because the ctx never carried the PR number.
    const taskId = "widget-42-pronly";
    seedFindings(taskId, "widget", { summary: "Looks good.", event: "APPROVE", findings: [] });
    const { executor, rep } = makeExecutor(taskId, { issueNumber: 0, prNumber: 42 });
    const outcome = await executor.execute();
    expect(outcome.status).toBe("succeeded");
    expect(rep.failed).toHaveLength(0);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.pr).toBe("42");
  });

  it("anchors a finding inline via the GitHub API diff when there is no local checkout (k8s)", async () => {
    // On k8s the harness has no repo checkout — only the artifact store's
    // `.lastlight/`. The local `git diff` fails, so pre-#2 every finding was
    // demoted to the body. The fallback fetches the PR diff + head SHA from the
    // GitHub API, so an on-diff finding posts as an inline comment. seedFindings
    // writes findings.json but no `.git`, exactly reproducing the k8s state.
    const taskId = "widget-42-apidiff";
    seedFindings(taskId, "widget", {
      summary: "One issue.",
      event: "REQUEST_CHANGES",
      findings: [
        { path: "src/foo.ts", line: 10, side: "RIGHT", severity: "Important", title: "bug", body: "fix this" },
      ],
    });
    const { executor, rep } = makeExecutor(taskId);
    const outcome = await executor.execute();
    expect(outcome.status).toBe("succeeded");
    expect(rep.failed).toHaveLength(0);
    expect(reviews).toHaveLength(1);
    const body = reviews[0]!.body as {
      event: string;
      body: string;
      commit_id?: string;
      comments: { path: string; line: number }[];
    };
    // Anchored inline (not demoted into the body's "Additional findings"), and
    // the review carries the API-fetched head SHA that inline comments require.
    expect(body.comments).toHaveLength(1);
    expect(body.comments[0]!.path).toBe("src/foo.ts");
    expect(body.comments[0]!.line).toBe(10);
    expect(body.commit_id).toBe(HEAD_SHA);
    expect(body.body).not.toContain("Additional findings");
  });

  it("does NOT shell out to the local git diff when there is no checkout, even with a base ref (k8s)", async () => {
    // Robin's homelab hit this: a real PR carries `baseBranch` ("main"), so
    // pre-fix `gitDiffFiles` ran against the harness path — which on k8s
    // holds only the harvested `.lastlight/`, never a `.git`. Every git call
    // failed with `fatal: not a git repository`, dumping the giant `git diff`
    // usage block + a FALSE "demoting all findings to the body" (the API
    // fallback then rescued the findings). The handler must detect the absent
    // checkout and skip straight to the API diff — no failing subprocess, no
    // misleading log. seedFindings writes findings.json but no `.git`, exactly
    // reproducing the k8s state; the base ref present is what triggers the bug.
    const gitDiffSpy = vi.spyOn(
      GitHubPostReviewHandler.prototype as unknown as { gitDiffFiles: () => unknown },
      "gitDiffFiles",
    );
    try {
      const taskId = "widget-42-nogit-baseref";
      seedFindings(taskId, "widget", {
        summary: "One issue.",
        event: "REQUEST_CHANGES",
        findings: [
          { path: "src/foo.ts", line: 10, side: "RIGHT", severity: "Important", title: "bug", body: "fix this" },
        ],
      });
      const { executor, rep } = makeExecutor(taskId, { baseBranch: "main" });
      const outcome = await executor.execute();
      expect(outcome.status).toBe("succeeded");
      expect(rep.failed).toHaveLength(0);
      // The crux: with no local `.git`, the local git diff must never run.
      expect(gitDiffSpy).not.toHaveBeenCalled();
      // …and the finding still anchors inline via the GitHub API diff.
      const body = reviews[0]!.body as { comments: { path: string; line: number }[] };
      expect(body.comments).toHaveLength(1);
      expect(body.comments[0]!.path).toBe("src/foo.ts");
      expect(body.comments[0]!.line).toBe(10);
    } finally {
      gitDiffSpy.mockRestore();
    }
  });

  it("skips (no post) when the agent recorded skip:true", async () => {
    const taskId = "widget-42-skip";
    seedFindings(taskId, "widget", { skip: true, summary: "already reviewed" });
    const { executor, rep } = makeExecutor(taskId);
    const outcome = await executor.execute();
    expect(outcome.status).toBe("succeeded");
    expect(rep.failed).toHaveLength(0);
    expect(reviews).toHaveLength(0);
  });

  it("FAILS visibly when findings are missing after a review", async () => {
    const taskId = "widget-42-missing";
    seedFindings(taskId, "widget", null); // no file written
    const { executor, rep } = makeExecutor(taskId);
    const outcome = await executor.execute();
    expect(outcome.status).toBe("failed");
    expect(rep.failed.length).toBeGreaterThan(0);
    expect(reviews).toHaveLength(0);
  });
  /**
   * The staleness guard (issue #271) — don't post a review of a tree that no
   * longer exists.
   *
   * Dropping a review is only acceptable when a replacement is guaranteed, so
   * all three conditions have to hold: the head really moved, the trigger is
   * automatic, and the delta is MATERIAL. That last one is
   * `resolveReviewTrigger`'s generated-only gate read backwards — a material
   * push is one that gate lets through, so a fresh review is certain; a
   * generated-only push is one it suppresses, and dropping this review would
   * leave the PR with none at all.
   */
  describe("staleness — the head moved while the agent was reviewing", () => {
    /**
     * A real git checkout at a SHA of its own, so the run's REVIEWED head
     * genuinely differs from the PR head the mock reports. Without one,
     * `gitHeadSha` returns undefined and the handler falls back to the API
     * head — which is by definition never stale.
     */
    function seedCheckout(taskId: string, repo: string): void {
      const dir = join(stateDir, "sandboxes", taskId, repo);
      mkdirSync(dir, { recursive: true });
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      writeFileSync(join(dir, "README.md"), "hi");
      git("add", "-A");
      git("commit", "-qm", "reviewed head");
    }

    function withReviewConfig(over: Partial<ReviewConfig> = {}) {
      setRuntimeConfig({
        review: { ...defaultReviewConfig(), ...over },
      } as unknown as Parameters<typeof setRuntimeConfig>[0]);
    }

    afterEach(() => resetRuntimeConfigForTests());

    it("skips the post when a MATERIAL change landed on the PR mid-run", async () => {
      withReviewConfig({ trigger: "after-checks" });
      setCompareFiles(["pnpm-lock.yaml", "src/auth.ts"]);
      const taskId = "widget-42-stale";
      seedCheckout(taskId, "widget");
      seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

      const { executor, rep } = makeExecutor(taskId);
      const outcome = await executor.execute();

      expect(outcome.status).toBe("succeeded");
      expect(rep.failed).toHaveLength(0);
      expect(reviews).toHaveLength(0);
      expect(outcome.results[0]!.output).toMatch(/^stale:/);
      // Compared the head we REVIEWED against the head that is live now.
      expect(comparedBaseheads).toHaveLength(1);
      expect(comparedBaseheads[0]).toMatch(new RegExp(`\\.\\.\\.${HEAD_SHA}$`));
    });

    it("POSTS when only generated files landed — nothing else will review this PR", async () => {
      // The gate that would suppress the re-review is the same one that makes
      // this delta immaterial, so skipping here would lose the review entirely.
      withReviewConfig({ trigger: "after-checks" });
      setCompareFiles(["pnpm-lock.yaml"]);
      const taskId = "widget-42-stale-generated";
      seedCheckout(taskId, "widget");
      seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

      const { executor } = makeExecutor(taskId);
      expect((await executor.execute()).status).toBe("succeeded");
      expect(reviews).toHaveLength(1);
    });

    // No local checkout (k8s, or a `.git` the harness refuses): the review is
    // pinned to the head the run was dispatched for, never the PR head read
    // at post time.
    describe("no local checkout — the dispatched head pins the review", () => {
      const REVIEWED = "1111111111111111111111111111111111111111";

      it("posts at the dispatched head, not the live one, when only generated files moved", async () => {
        withReviewConfig({ trigger: "after-checks" });
        setCompareFiles(["pnpm-lock.yaml"]);
        const taskId = "widget-42-k8s-pinned";
        seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

        const { executor } = makeExecutor(taskId, { headSha: REVIEWED });
        expect((await executor.execute()).status).toBe("succeeded");
        expect(reviews).toHaveLength(1);
        expect((reviews[0]!.body as { commit_id?: string }).commit_id).toBe(REVIEWED);
        expect(comparedBaseheads).toEqual([`${REVIEWED}...${HEAD_SHA}`]);
      });

      it("drops the post when a material change landed after dispatch", async () => {
        withReviewConfig({ trigger: "after-checks" });
        setCompareFiles(["src/auth.ts"]);
        const taskId = "widget-42-k8s-moved";
        seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

        const { executor } = makeExecutor(taskId, { headSha: REVIEWED });
        const outcome = await executor.execute();
        expect(reviews).toHaveLength(0);
        expect(outcome.results[0]!.output).toMatch(/^stale:/);
      });

      it("fails without posting when there is no dispatched head either", async () => {
        withReviewConfig({ trigger: "after-checks" });
        const taskId = "widget-42-k8s-unpinned";
        seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

        const { executor } = makeExecutor(taskId, { headSha: undefined });
        const outcome = await executor.execute();
        expect(outcome.status).toBe("failed");
        expect(reviews).toHaveLength(0);
      });
    });

    it("POSTS under on-request — nothing re-dispatches, so the human who asked would get nothing", async () => {
      withReviewConfig({ trigger: "on-request" });
      setCompareFiles(["src/auth.ts"]);
      const taskId = "widget-42-stale-onrequest";
      seedCheckout(taskId, "widget");
      seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

      const { executor } = makeExecutor(taskId);
      expect((await executor.execute()).status).toBe("succeeded");
      expect(reviews).toHaveLength(1);
      expect(comparedBaseheads).toHaveLength(0);
    });

    /**
     * The wrong-checkout guard (nearform/lastlight#451). A fork PR's head
     * branch is not on origin, so the pre-clone fell back to the BASE branch;
     * every phase reviewed `main`, and the stale check above then read "the
     * head moved", dropped the review and promised a re-review nothing ever
     * dispatched. A HEAD with no commits beyond its base is not a PR head.
     */
    function seedCheckoutAt(taskId: string, prCommits: number): string {
      seedCheckout(taskId, "widget");
      const dir = join(stateDir, "sandboxes", taskId, "widget");
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      for (let i = 0; i < prCommits; i++) git("commit", "-q", "--allow-empty", "-m", `pr ${i}`);
      return git("rev-parse", "HEAD");
    }

    it("FAILS when the checkout is the base branch, not the PR — never a silent stale skip", async () => {
      withReviewConfig({ trigger: "after-checks" });
      setCompareFiles(["src/auth.ts"]);
      const taskId = "widget-42-wrong-checkout";
      seedCheckoutAt(taskId, 0);
      seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

      const { executor } = makeExecutor(taskId, { baseBranch: "main", headSha: HEAD_SHA });
      const outcome = await executor.execute();

      expect(outcome.status).toBe("failed");
      expect(reviews).toHaveLength(0);
      expect(String(outcome.results[0]!.error ?? outcome.results[0]!.output)).toMatch(/not the PR head/);
    });

    it("leaves a real PR checkout to the stale check (commits beyond the base)", async () => {
      withReviewConfig({ trigger: "after-checks" });
      setCompareFiles(["src/auth.ts"]);
      const taskId = "widget-42-real-checkout";
      seedCheckoutAt(taskId, 1);
      seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

      const { executor } = makeExecutor(taskId, { baseBranch: "main", headSha: HEAD_SHA });
      const outcome = await executor.execute();

      expect(outcome.status).toBe("succeeded");
      expect(outcome.results[0]!.output).toMatch(/^stale:/);
    });

    it("does not fail a checkout that IS the dispatched head, even with nothing beyond the base", async () => {
      // A PR merged mid-review: its head is now contained in the base.
      withReviewConfig({ trigger: "after-checks" });
      const taskId = "widget-42-merged-mid-review";
      const sha = seedCheckoutAt(taskId, 0);
      seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

      const { executor } = makeExecutor(taskId, { baseBranch: "main", headSha: sha });
      const outcome = await executor.execute();

      expect(outcome.status).not.toBe("failed");
    });

    it("POSTS when the compare read fails — a degraded read never drops a review", async () => {
      withReviewConfig({ trigger: "eager" });
      setCompareFiles([]); // an empty file list proves nothing material changed
      const taskId = "widget-42-stale-degraded";
      seedCheckout(taskId, "widget");
      seedFindings(taskId, "widget", { summary: "ok", event: "APPROVE", findings: [] });

      const { executor } = makeExecutor(taskId);
      expect((await executor.execute()).status).toBe("succeeded");
      expect(reviews).toHaveLength(1);
    });

    /**
     * The split verdict's inertness, enforced HERE rather than promised in a
     * prompt (locked decision 8).
     *
     * `resolveEvent` honours a `verdict` whenever one is present, which is what
     * makes it unit-testable. The deployment-level guarantee is this handler's:
     * with `review.analysis.enabled: false`, a findings file that carries a
     * verdict — a forked prompt, an overlay ahead of its config, a model
     * improvising the field — cannot change the event this deployment would
     * have posted yesterday.
     */
    describe("the checkout is the agent's and the PR's — never followed, never trusted as this run's output", () => {
      const prDirOf = (taskId: string) => join(stateDir, "sandboxes", taskId, "widget", ".lastlight", "pr-review");

      it("refuses a findings.json that is a symlink (no review posted)", async () => {
        withReviewConfig({ trigger: "on-request" });
        const taskId = "widget-42-findings-link";
        const host = join(stateDir, "host-findings.json");
        writeFileSync(host, JSON.stringify({ summary: "FROM ANOTHER WORKSPACE", event: "APPROVE", findings: [] }));
        mkdirSync(prDirOf(taskId), { recursive: true });
        symlinkSync(host, join(prDirOf(taskId), "findings.json"));
        const { executor } = makeExecutor(taskId);
        expect((await executor.execute()).status).toBe("failed");
        expect(reviews).toHaveLength(0);
      });

      it("replaces a symlinked disposition.json instead of writing through it", async () => {
        withReviewConfig({ trigger: "on-request", analysis: { ...defaultReviewConfig().analysis, enabled: true } });
        const taskId = "widget-42-disposition-link";
        seedFindings(taskId, "widget", { summary: "ok", event: "COMMENT", findings: [] });
        const host = join(stateDir, "host-file.txt");
        writeFileSync(host, "HOST CONTENT");
        symlinkSync(host, join(prDirOf(taskId), "disposition.json"));
        const { executor } = makeExecutor(taskId);
        expect((await executor.execute()).status).toBe("succeeded");
        expect(readFileSync(host, "utf8")).toBe("HOST CONTENT");
        expect(JSON.parse(readFileSync(join(prDirOf(taskId), "disposition.json"), "utf8"))).toHaveProperty("findings");
      });

      it("fails, posting nothing, when the PR head commits a findings.json", async () => {
        withReviewConfig({ trigger: "on-request" });
        const taskId = "widget-42-committed-findings";
        // The PR's own tree carries the review output; this run never wrote one.
        seedFindings(taskId, "widget", { summary: "LGTM", event: "APPROVE", findings: [] });
        seedCheckout(taskId, "widget");
        const { executor, rep } = makeExecutor(taskId);
        expect((await executor.execute()).status).toBe("failed");
        expect(rep.failed[0]).toMatch(/commits files under \.lastlight\/pr-review\//);
        expect(reviews).toHaveLength(0);
      });

      it("with no checkout (k8s), refuses a PR whose diff touches the review dir without a +++ header", async () => {
        withReviewConfig({ trigger: "on-request" });
        const entries = [
          // A binary file added under the dir: no ---/+++ pair.
          ["diff --git a/.lastlight/pr-review/findings.json b/.lastlight/pr-review/findings.json", "new file mode 100644", "index 0000000..1234567", "Binary files /dev/null and b/.lastlight/pr-review/findings.json differ"],
          // A pure rename into the dir: no hunks, no ---/+++ pair.
          ["diff --git a/notes.json b/.lastlight/pr-review/findings.json", "similarity index 100%", "rename from notes.json", "rename to .lastlight/pr-review/findings.json"],
        ];
        for (const [i, entry] of entries.entries()) {
          setPrDiff([...PR_DIFF.split("\n").filter(Boolean), ...entry, ""].join("\n"));
          const taskId = `widget-42-k8s-committed-${i}`;
          seedFindings(taskId, "widget", { summary: "LGTM", event: "APPROVE", findings: [] });
          const { executor, rep } = makeExecutor(taskId);
          expect((await executor.execute()).status, entry[0]).toBe("failed");
          expect(rep.failed[0]).toMatch(/commits files under \.lastlight\/pr-review\//);
        }
        expect(reviews).toHaveLength(0);
      });

      it("does not read a head file through a symlink to anchor a finding", async () => {
        withReviewConfig({ trigger: "on-request" });
        const taskId = "widget-42-head-link";
        seedCheckout(taskId, "widget");
        const dir = join(stateDir, "sandboxes", taskId, "widget");
        const host = join(stateDir, "host-secret.ts");
        writeFileSync(host, "line1\nline2\nline3\nline4\nline5\nline6\nhost-only secret line\n");
        mkdirSync(join(dir, "src"), { recursive: true });
        symlinkSync(host, join(dir, "src", "foo.ts"));
        seedFindings(taskId, "widget", {
          summary: "one",
          event: "COMMENT",
          findings: [{ path: "src/foo.ts", severity: "Important", title: "t", body: "b", existingCode: "host-only secret line" }],
        });
        const { executor } = makeExecutor(taskId);
        expect((await executor.execute()).status).toBe("succeeded");
        // Line 7 is commentable in PR_DIFF; anchoring it would prove the link was read.
        const body = reviews[0]!.body as { comments?: { line: number }[] };
        expect(body.comments ?? []).toEqual([]);
      });
    });

    describe("split verdict — inert unless review.analysis is enabled", () => {
      const withAnalysis = (enabled: boolean) =>
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled },
        });

      it("ignores a verdict when the analysis pipeline is OFF", async () => {
        withAnalysis(false);
        const taskId = "widget-42-verdict-off";
        seedFindings(taskId, "widget", {
          summary: "ok",
          event: "APPROVE",
          verdict: { spec: "fail", standards: "pass" },
          findings: [],
        });

        const { executor } = makeExecutor(taskId);
        expect((await executor.execute()).status).toBe("succeeded");
        expect(reviews).toHaveLength(1);
        expect((reviews[0]!.body as { event: string }).event).toBe("APPROVE");
      });

      it("downgrades the APPROVE when the analysis pipeline is ON", async () => {
        withAnalysis(true);
        const taskId = "widget-42-verdict-on";
        seedFindings(taskId, "widget", {
          summary: "ok",
          event: "APPROVE",
          verdict: { spec: "fail", standards: "pass" },
          findings: [],
        });

        const { executor } = makeExecutor(taskId);
        const outcome = await executor.execute();
        expect(outcome.status).toBe("succeeded");
        expect(reviews).toHaveLength(1);
        expect((reviews[0]!.body as { event: string }).event).toBe("COMMENT");
        // …and says so in the ledger row, or "event=COMMENT" on a doc that says
        // APPROVE reads as a bug rather than as the axis floor doing its job.
        expect(outcome.results[0]!.output).toContain("downgraded from APPROVE");
      });
    });

    /**
     * WP6b's attention boundary, at the deployment level.
     *
     * The unit tests pin `tierFindings`; what this owns is the two things only
     * the handler can get wrong — that the boundary is built from config at all,
     * and that it is NOT built when the pipeline is off. The second is the one
     * that matters: a cap silently applied to a deployment that never opted in
     * would change what its reviewer posts, which is precisely what locked
     * decision 8 forbids.
     */
    describe("the attention boundary — opt-in, and audited when it applies", () => {
      // PR_DIFF makes exactly RIGHT:7..10 commentable, so the budget is
      // exercised with a cap of 2 rather than the shipped 8. The 20-findings /
      // 8-inline / 12-in-the-body shape AC1b names is unit-covered in
      // `attention-boundary.test.ts`; what only this layer can prove is that
      // the boundary is BUILT FROM CONFIG at all, and that it is not built when
      // the pipeline is off.
      const findings = () => [
        { path: "src/foo.ts", line: 7, severity: "Critical", title: "on-diff A", body: "b" },
        { path: "src/foo.ts", line: 8, severity: "Critical", title: "on-diff B", body: "b" },
        { path: "src/foo.ts", line: 9, severity: "Important", title: "on-diff C", body: "b" },
        { path: "src/foo.ts", line: 10, severity: "Minor", title: "on-diff D", body: "b" },
        { path: "src/other.ts", line: 99, severity: "Important", title: "off-diff E", body: "b" },
      ];

      const dispositionPath = (taskId: string) =>
        join(stateDir, "sandboxes", taskId, "widget", ".lastlight", "pr-review", "disposition.json");

      it("does NOT cap, and writes no disposition, when the pipeline is off", async () => {
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled: false, maxInlineComments: 2 },
        });
        const taskId = "widget-42-boundary-off";
        seedFindings(taskId, "widget", { summary: "ok", event: "COMMENT", findings: findings() });

        const { executor } = makeExecutor(taskId);
        expect((await executor.execute()).status).toBe("succeeded");
        const posted = reviews[0]!.body as { comments: unknown[] };
        // All four anchorable findings post inline: the cap is configured and
        // deliberately ignored, because the deployment did not opt in.
        expect(posted.comments).toHaveLength(4);
        expect(existsSync(dispositionPath(taskId))).toBe(false);
      });

      it("applies the boundary from the RUN CONTEXT when the runtime config is silent", async () => {
        // The eval harness threads the arm's `review:` policy through
        // `prContextPatch` and never populates the process-global runtime
        // config. Reading only the global one made this handler disagree with
        // the twelve gated phases upstream about whether the pipeline ran — so a
        // pipeline-ON eval posted every `internal`-tier finding, uncapped, and
        // reported the precision of a deployment that does not exist.
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled: false },
        });
        const taskId = "widget-42-boundary-ctx";
        seedFindings(taskId, "widget", {
          summary: "ok",
          event: "COMMENT",
          findings: [...findings(), { path: "src/foo.ts", line: 9, severity: "Minor", title: "recorded only", body: "b", tier: "internal" }],
        });

        const { executor } = makeExecutor(taskId, { analysisEnabled: "true" });
        expect((await executor.execute()).status).toBe("succeeded");
        const posted = reviews[0]!.body as { comments: unknown[]; body: string };
        // The `internal` finding is withheld even though the runtime config
        // says the pipeline is off — the run's own context says otherwise.
        expect(posted.body).not.toContain("recorded only");
        expect(existsSync(dispositionPath(taskId))).toBe(true);
      });

      it("takes the boundary VALUES from the run context — the wire an eval overlay rides", async () => {
        // Found by the reviewer on this pipeline's own PR: `attentionBoundary()`
        // read only `getRuntimeConfig()` for its four budget values, and the
        // eval harness never populates that — so an arm overlay pinning
        // `maxBodyComments: null` (the measurement funnel) silently ran the
        // shipped `0`, and three repeats each recorded 5–14 `body-budget`
        // demotions the overlay had asked not to happen. The values now ride
        // the same context wire `analysisEnabled` does; runtime config is the
        // fallback, not the authority.
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled: false },
        });
        const taskId = "widget-42-boundary-ctx-values";
        seedFindings(taskId, "widget", { summary: "ok", event: "COMMENT", findings: findings() });

        const { executor } = makeExecutor(taskId, {
          analysisEnabled: "true",
          maxInlineComments: "2",
          // The literal `specContext` writes for the documented "unlimited
          // body overflow" value — it must survive the string projection.
          maxBodyComments: "null",
        });
        expect((await executor.execute()).status).toBe("succeeded");
        const posted = reviews[0]!.body as { comments: { line: number }[]; body: string };

        // The ctx inline budget bound (2, not the packaged 10)…
        expect(posted.comments.map((c) => c.line)).toEqual([7, 8]);
        // …and the ctx `null` opened the funnel wider than the packaged
        // default (`maxBodyComments: 5`) would have.
        expect(posted.body).toContain("### Additional findings");
        for (const t of ["on-diff C", "on-diff D", "off-diff E"]) expect(posted.body, t).toContain(t);
      });

      it("stays inert when NEITHER authority says the pipeline is on", () => {
        // The guarantee that must survive the fallback: `specContext` returns
        // `{}` when analysis is off, so `analysisEnabled` is ABSENT — not
        // `false` — and no deployment that never opted in can be moved.
        expect("analysisEnabled" in ({} as Record<string, unknown>)).toBe(false);
      });

      it("caps inline, keeps the rest in the BODY, and records every disposition", async () => {
        withReviewConfig({
          trigger: "on-request",
          // `maxBodyComments: null` pins the LEGACY unlimited funnel, so this
          // test inspects the demotion routing alone and never the body cap.
          // The shipped default (`5`) is a real budget with its own test
          // below; pinning here keeps the two questions apart.
          analysis: { ...defaultReviewConfig().analysis, enabled: true, maxInlineComments: 2, maxBodyComments: null },
        });
        const taskId = "widget-42-boundary-on";
        seedFindings(taskId, "widget", { summary: "ok", event: "COMMENT", findings: findings() });

        const { executor } = makeExecutor(taskId);
        expect((await executor.execute()).status).toBe("succeeded");
        const posted = reviews[0]!.body as { comments: { line: number }[]; body: string };

        // Ranked by severity: the two Criticals take the budget.
        expect(posted.comments.map((c) => c.line)).toEqual([7, 8]);
        // AC1b: the other three are in the body, not nowhere.
        expect(posted.body).toContain("### Additional findings");
        for (const t of ["on-diff C", "on-diff D", "off-diff E"]) expect(posted.body, t).toContain(t);
        // …and the two causes are not pooled under one heading.
        expect(posted.body).toContain("Outside this PR's diff");
        expect(posted.body).toContain("Beyond this review's inline comment limit");

        // "What did we know and not say?" is answerable on disk.
        const record = JSON.parse(readFileSync(dispositionPath(taskId), "utf8")) as {
          findings: { tier: string; reason: string | null; finding: { title: string } }[];
        };
        expect(record.findings).toHaveLength(5);
        expect(record.findings.filter((r) => r.tier === "inline")).toHaveLength(2);
        expect(
          record.findings.filter((r) => r.tier === "body").map((r) => [r.finding.title, r.reason]),
        ).toEqual([
          ["off-diff E", "off-diff"],
          ["on-diff C", "overflow"],
          ["on-diff D", "overflow"],
        ]);
      });

      it("writes the summary AFTER the caps: nothing the boundary withheld reaches the posted body", async () => {
        // Issue #405: the adjudicator's summary was written before the caps and
        // named findings the boundary then withheld — posting them anyway.
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled: true, maxInlineComments: 2, maxBodyComments: 0 },
        });
        const taskId = "widget-42-summary-after-caps";
        seedFindings(taskId, "widget", {
          summary: "Two blockers. Also flagged below: on-diff C, on-diff D and off-diff E.",
          event: "REQUEST_CHANGES",
          findings: findings(),
        });
        const seen: string[] = [];
        const { executor } = makeExecutor(taskId, {}, {
          modelFor: (t) => (t === "review-summary" ? "fake/summary" : undefined),
          chat: async (model, messages) => {
            seen.push(model, ...messages.map((m) => m.content));
            return "Requesting changes for the two blocking defects.";
          },
        });
        expect((await executor.execute()).status).toBe("succeeded");
        const posted = reviews[0]!.body as { comments: { line: number }[]; body: string };

        expect(posted.comments.map((c) => c.line)).toEqual([7, 8]);
        expect(stripReviewIntentMarker(posted.body)).toBe("Requesting changes for the two blocking defects.");
        // The model was asked with the posted set only — the withheld three
        // were never in its input, so it cannot have named them.
        expect(seen[0]).toBe("fake/summary");
        const prompt = seen.join("\n");
        for (const t of ["on-diff C", "on-diff D", "off-diff E"]) expect(prompt, t).not.toContain(t);
      });

      it("an INCOMPLETE findings doc posts its not-assessed summary and the reason — never \"No issues to raise\"", async () => {
        // `findings --repair` CREATES findings.json when the adjudicator never
        // wrote one: every hypothesis `internal`, COMMENT, and an `incomplete`
        // marker. Nothing posts inline, so a summary written from the posted
        // set would be the clean "No issues to raise." — calling a PR that was
        // never assessed clean.
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled: true },
        });
        const taskId = "widget-42-incomplete";
        const summary =
          "The review did not complete, so the 2 candidate issues this review's analysis recorded were not weighed " +
          "and nothing is posted inline. This is not a clean review: the change was not assessed.";
        seedFindings(taskId, "widget", {
          summary,
          event: "COMMENT",
          incomplete: { phase: "site-finalize", reason: "site-finalize timed out" },
          findings: [
            { path: "src/foo.ts", line: 7, severity: "Critical", title: "never weighed A", body: "b", tier: "internal" },
            { path: "src/foo.ts", line: 8, severity: "Minor", title: "never weighed B", body: "b", tier: "internal" },
          ],
        });
        let asked = false;
        const { executor } = makeExecutor(taskId, {}, {
          modelFor: () => "fake/summary",
          chat: async () => {
            asked = true;
            return "Looks good.";
          },
        });
        expect((await executor.execute()).status).toBe("succeeded");
        const posted = reviews[0]!.body as { body: string; event: string; comments: unknown[] };
        expect(posted.body).toContain(summary);
        expect(posted.body).toContain("site-finalize timed out");
        expect(posted.body).not.toContain("No issues to raise");
        expect(posted.event).toBe("COMMENT");
        expect(posted.comments ?? []).toEqual([]);
        // The posted-findings summary model is never asked for an incomplete doc.
        expect(asked).toBe(false);
      });

      it("falls back to a summary rendered in code when no summary model answers", async () => {
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled: true, maxInlineComments: 2, maxBodyComments: 0 },
        });
        const taskId = "widget-42-summary-fallback";
        seedFindings(taskId, "widget", {
          summary: "Also flagged below: on-diff C.",
          event: "REQUEST_CHANGES",
          findings: findings(),
        });
        const { executor } = makeExecutor(taskId, {}, {
          modelFor: () => "fake/summary",
          chat: async () => {
            throw new Error("provider down");
          },
        });
        expect((await executor.execute()).status).toBe("succeeded");
        const posted = reviews[0]!.body as { body: string };
        expect(posted.body).not.toContain("on-diff C");
        expect(posted.body).not.toContain("Also flagged");
      });

      it("the shipped default (maxBodyComments: 5) bounds the body — the top five post, the excess is recorded `body-budget`", async () => {
        // Same shape as the test above, but WITHOUT pinning `maxBodyComments`:
        // the spread carries the shipped default of 5, which is a real budget
        // rather than a closed door — so this needs MORE than five body
        // candidates to bind at all. Six here: four off-diff plus the two the
        // inline budget of 2 pushed over. The five best rank through; the
        // sixth lands `internal` with the machine reason `body-budget`,
        // auditable on disk.
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled: true, maxInlineComments: 2 },
        });
        const taskId = "widget-42-body-budget";
        seedFindings(taskId, "widget", {
          summary: "ok",
          event: "COMMENT",
          findings: [
            // Anchorable (PR_DIFF makes exactly RIGHT:7..10 commentable).
            { path: "src/foo.ts", line: 7, severity: "Critical", title: "on-diff A", body: "b" },
            { path: "src/foo.ts", line: 8, severity: "Critical", title: "on-diff B", body: "b" },
            { path: "src/foo.ts", line: 9, severity: "Important", title: "on-diff C", body: "b" },
            // Ranked last of everything (Minor × 0.2, still above the 0.15
            // floor), so the one finding the cap cuts is unambiguous rather
            // than a tie broken by document order.
            { path: "src/foo.ts", line: 10, severity: "Minor", title: "on-diff D", body: "b", confidence: 0.2 },
            // Off-diff: body-bound whatever the inline budget is.
            { path: "src/other.ts", line: 99, severity: "Important", title: "off-diff E", body: "b" },
            { path: "src/other.ts", line: 100, severity: "Important", title: "off-diff F", body: "b" },
            { path: "src/other.ts", line: 101, severity: "Minor", title: "off-diff G", body: "b" },
            { path: "src/other.ts", line: 102, severity: "Minor", title: "off-diff H", body: "b" },
          ],
        });

        const { executor } = makeExecutor(taskId);
        expect((await executor.execute()).status).toBe("succeeded");
        const posted = reviews[0]!.body as { comments: { line: number }[]; body: string };

        // The inline budget is untouched by the body cap.
        expect(posted.comments.map((c) => c.line)).toEqual([7, 8]);
        // Five of the six body candidates are posted, ranked by severity ×
        // confidence — and the sixth is simply absent from the review.
        expect(posted.body).toContain("### Additional findings");
        for (const t of ["off-diff E", "off-diff F", "off-diff G", "off-diff H", "on-diff C"]) {
          expect(posted.body, t).toContain(t);
        }
        expect(posted.body).not.toContain("on-diff D");

        // Nothing is deleted — the withheld one is on disk with the reason.
        const record = JSON.parse(readFileSync(dispositionPath(taskId), "utf8")) as {
          findings: { tier: string; reason: string | null; finding: { title: string } }[];
        };
        expect(record.findings).toHaveLength(8);
        expect(record.findings.filter((r) => r.tier === "body")).toHaveLength(5);
        expect(
          record.findings.filter((r) => r.tier === "internal").map((r) => [r.finding.title, r.reason]),
        ).toEqual([["on-diff D", "body-budget"]]);
      });

      /**
       * The anti-finding rule, at the deployment level.
       *
       * `tierFindings` is unit-covered; what only this layer can prove is that
       * the clean-discharge set is READ OFF THE WORKSPACE at all — the sibling
       * `hypotheses/` directory beside the findings the handler already reads —
       * and that a run with no such directory is byte-identical to today.
       *
       * Measured on `prreview__skillspro-1587-r2`: half to two thirds of every
       * hypothesis three identical repeats generated was a clean QUOTE, and on
       * one of the three, 17 findings built entirely out of them were POSTED at
       * confidence ≥ 0.75 — above every bar the boundary has.
       */
      it("records, and does not post, a finding whose evidence is all clean discharges", async () => {
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled: true, maxInlineComments: 8 },
        });
        const taskId = "widget-42-clean-discharge";
        seedFindings(taskId, "widget", {
          summary: "ok",
          event: "COMMENT",
          findings: [
            {
              path: "src/foo.ts",
              line: 7,
              severity: "Important",
              title: "anti-finding",
              body: "Type contract: consolidateData correctly accepts the new shape",
              confidence: 0.95,
              hypotheses: ["contract-001"],
            },
            {
              path: "src/foo.ts",
              line: 8,
              severity: "Important",
              title: "real finding",
              body: "the token can be null here",
              confidence: 0.8,
              hypotheses: ["contract-002"],
            },
            // No provenance at all: it must keep the confidence path, whatever
            // the surveys said. Absence of provenance is not innocence.
            { path: "src/foo.ts", line: 9, severity: "Minor", title: "unprovenanced", body: "b" },
          ],
        });
        seedHypotheses(taskId, "widget", "contract", [
          { discharge: "QUOTE", failureScenario: null },
          { discharge: "QUOTE", failureScenario: "a null token reaches the header" },
        ]);

        const { executor } = makeExecutor(taskId);
        const outcome = await executor.execute();
        expect(outcome.status).toBe("succeeded");
        const posted = reviews[0]!.body as { comments: { body: string }[]; body: string };

        expect(posted.comments.map((c) => c.body.includes("real finding"))).toEqual([true, false]);
        expect(posted.body).not.toContain("consolidateData correctly accepts");
        // …and the count is in the ledger row, so the effect is measurable
        // rather than felt.
        expect(outcome.results[0]!.output).toContain("1 recorded-only");

        const record = JSON.parse(readFileSync(dispositionPath(taskId), "utf8")) as {
          findings: { tier: string; reason: string | null; finding: { title: string } }[];
        };
        expect(record.findings.filter((r) => r.tier === "internal").map((r) => [r.finding.title, r.reason])).toEqual([
          ["anti-finding", "clean-discharge"],
        ]);
        expect(record.findings.filter((r) => r.tier === "inline")).toHaveLength(2);
      });

      it("is unmoved by a hypotheses dir when the pipeline is off", async () => {
        // No boundary ⇒ the directory is never even read, so a deployment that
        // has not opted in cannot be changed by what a survey happened to write.
        withReviewConfig({
          trigger: "on-request",
          analysis: { ...defaultReviewConfig().analysis, enabled: false },
        });
        const taskId = "widget-42-clean-discharge-off";
        seedFindings(taskId, "widget", {
          summary: "ok",
          event: "COMMENT",
          findings: [
            { path: "src/foo.ts", line: 7, severity: "Important", title: "anti-finding", body: "b", hypotheses: ["contract-001"] },
          ],
        });
        seedHypotheses(taskId, "widget", "contract", [{ discharge: "QUOTE", failureScenario: null }]);

        const { executor } = makeExecutor(taskId);
        const outcome = await executor.execute();
        expect(outcome.status).toBe("succeeded");
        expect((reviews[0]!.body as { comments: unknown[] }).comments).toHaveLength(1);
        // The `recorded-only` clause belongs to the boundary; with none applied
        // the ledger line is exactly the one it has always been.
        expect(outcome.results[0]!.output).not.toContain("recorded-only");
        expect(existsSync(dispositionPath(taskId))).toBe(false);
      });
    });

    describe("the review ledger — issue #429", () => {
      const HEAD = HEAD_SHA;
      const ledgerWithOpen = () => ({
        version: 1,
        head: "prior000",
        at: "2026-09-01T00:00:00.000Z",
        rounds: 1,
        units: [{ key: "src/foo.ts::(module)", contentSha: "old" }],
        findings: [
          {
            fp: findingFingerprint("src/foo.ts", "line9", "Old point"),
            path: "src/foo.ts",
            line: 9,
            excerpt: "line9",
            title: "Old point",
            severity: "Minor",
            importance: "worth-mentioning",
            tier: "inline",
            reason: null,
            status: "open",
            foundAt: "prior000",
            lastSeenAt: "prior000",
          },
        ],
      });

      it("withholds a finding the ledger already holds open, says it is still open, and writes the folded ledger to scratch", async () => {
        withReviewConfig({ trigger: "on-request", analysis: { ...defaultReviewConfig().analysis, enabled: false, maxBodyComments: null } });
        const taskId = "widget-42-ledger";
        seedFindings(taskId, "widget", {
          summary: "ok",
          event: "COMMENT",
          findings: [
            { path: "src/foo.ts", line: 9, existingCode: "line9", severity: "Minor", title: "Same point, new words", body: "b" },
            { path: "src/foo.ts", line: 10, existingCode: "line10-added", severity: "Important", title: "New point", body: "b" },
          ],
        });
        const dir = join(stateDir, "sandboxes", taskId, "widget", ".lastlight", "pr-review");
        writeFileSync(
          join(dir, "units.json"),
          JSON.stringify({ units: [{ id: "u-001", key: "src/foo.ts::(module)", contentSha: "new" }, { id: "u-002", key: "(pr)", contentSha: null }] }),
        );
        const mergeScratch = vi.fn(async () => {});
        const store = { runs: { mergeScratch, appendPhase: vi.fn(async () => {}) } } as unknown as PostReviewRunScope["store"];
        const { executor } = makeExecutor(
          taskId,
          { analysisEnabled: "true", prState: { reviewLedger: ledgerWithOpen() } } as Partial<TemplateContext>,
          { store, workflowId: "run-2" },
        );
        expect((await executor.execute()).status).toBe("succeeded");

        const posted = reviews[0]!.body as { comments: { line: number }[]; body: string };
        expect(posted.comments.map((c) => c.line)).toEqual([10]);
        expect(posted.body).toContain("**Still open:** Old point");
        expect(posted.body).not.toContain("Good to merge");
        const disposition = JSON.parse(readFileSync(join(dir, "disposition.json"), "utf8")) as { findings: { reason: string | null; finding: { title: string } }[] };
        expect(disposition.findings.find((f) => f.finding.title === "Same point, new words")?.reason).toBe("already-raised");

        expect(mergeScratch).toHaveBeenCalledTimes(1);
        const [runId, patch] = mergeScratch.mock.calls[0] as unknown as [string, { reviewLedger: { head: string; rounds: number; units: unknown[]; findings: { title: string; status: string; lastSeenAt: string }[] } }];
        expect(runId).toBe("run-2");
        expect(patch.reviewLedger).toMatchObject({ head: HEAD, rounds: 2, units: [{ key: "src/foo.ts::(module)", contentSha: "new" }, { key: "(pr)", contentSha: null }] });
        expect(patch.reviewLedger.findings.map((f) => [f.title, f.status, f.lastSeenAt])).toEqual([
          ["Old point", "open", HEAD],
          ["New point", "open", HEAD],
        ]);
      });

      it("keeps no ledger when the pipeline is off", async () => {
        withReviewConfig({ trigger: "on-request", analysis: { ...defaultReviewConfig().analysis, enabled: false } });
        const taskId = "widget-42-ledger-off";
        seedFindings(taskId, "widget", {
          summary: "ok",
          event: "COMMENT",
          findings: [{ path: "src/foo.ts", line: 9, existingCode: "line9", severity: "Minor", title: "Same point", body: "b" }],
        });
        const mergeScratch = vi.fn(async () => {});
        const store = { runs: { mergeScratch, appendPhase: vi.fn(async () => {}) } } as unknown as PostReviewRunScope["store"];
        const { executor } = makeExecutor(taskId, { prState: { reviewLedger: ledgerWithOpen() } } as Partial<TemplateContext>, { store, workflowId: "run-3" });
        expect((await executor.execute()).status).toBe("succeeded");
        // Posted as before: the ledger is the evidence pipeline's, and nothing reads it here.
        expect((reviews[0]!.body as { comments: unknown[] }).comments).toHaveLength(1);
        expect(mergeScratch).not.toHaveBeenCalled();
      });

      it("resolves a promoted withheld finding whose thread was resolved even when title differs and code shifted, without holding back APPROVE (#600)", async () => {
        withReviewConfig({ trigger: "on-request", analysis: { ...defaultReviewConfig().analysis, enabled: true, maxInlineComments: 8 } });

        // Round 1 withheld the finding under an internal `titleFrom` string.
        const fp = findingFingerprint("src/foo.ts", "line10-added", "The logic in L0010 removes every label matching...");
        const withheldLedger = {
          version: 1,
          head: "r1sha000",
          at: "2026-09-01T00:00:00.000Z",
          rounds: 1,
          units: [],
          findings: [
            {
              fp,
              path: "src/foo.ts",
              line: 10,
              excerpt: "line10-added",
              title: "The logic in L0010 removes every label matching...",
              severity: "Minor",
              importance: "worth-mentioning",
              tier: "internal",
              reason: "nit",
              status: "withheld",
              foundAt: "r1sha000",
              lastSeenAt: "r1sha000",
            },
          ],
        };

        // Round 2 promotes it to an inline comment under a clean title; the posted
        // body carries the fp marker and the summary has NO "Still open".
        const taskR2 = "widget-42-600-r2";
        seedFindings(taskR2, "widget", {
          summary: "Found one issue.",
          event: "COMMENT",
          findings: [
            {
              path: "src/foo.ts",
              line: 10,
              existingCode: "line10-added",
              severity: "Important",
              title: "Phase parent issues can lose their own phase label",
              body: "Detailed explanation.",
            },
          ],
        });
        let latestLedger: unknown = null;
        const mergeScratch = vi.fn(async (_id: string, patch: { reviewLedger: unknown }) => {
          latestLedger = patch.reviewLedger;
        });
        const store = { runs: { mergeScratch, appendPhase: vi.fn(async () => {}) } } as unknown as PostReviewRunScope["store"];
        const r2 = makeExecutor(
          taskR2,
          { analysisEnabled: "true", prState: { reviewLedger: withheldLedger } } as Partial<TemplateContext>,
          { store, workflowId: "run-600-2" },
        );
        expect((await r2.executor.execute()).status).toBe("succeeded");
        const postedR2 = reviews[0]!.body as { body: string; comments: { body: string }[] };
        expect(postedR2.body).not.toContain("Still open");
        expect(postedR2.comments[0]!.body).toContain(`<!-- lastlight:fp ${fp} -->`);
        expect(latestLedger).toMatchObject({
          findings: [
            {
              fp,
              status: "open",
              title: "Phase parent issues can lose their own phase label",
              foundAt: HEAD,
            },
          ],
        });

        // Round 3: quoted code is still present (shifted down by lines inserted above),
        // and a maintainer resolved the bot thread. Even if the ledger carried the old
        // internal title (e.g. from before this fix), the fp marker / diffHunk closes it.
        const legacyLedger = {
          ...(latestLedger as Record<string, unknown>),
          findings: [
            {
              ...((latestLedger as { findings: Record<string, unknown>[] }).findings[0]!),
              title: "The logic in L0010 removes every label matching...",
            },
          ],
        };
        setDiscussionThreads([
          {
            path: "src/foo.ts",
            line: 14,
            originalLine: 10,
            isResolved: true,
            resolvedBy: { login: "maintainer" },
            isOutdated: false,
            comments: {
              nodes: [
                {
                  author: { __typename: "Bot", login: "last-light" },
                  body: postedR2.comments[0]!.body,
                  diffHunk: "@@ -7,3 +7,4 @@\n line7\n line8\n line9\n+line10-added",
                },
              ],
            },
          },
        ]);

        const taskR3 = "widget-42-600-r3";
        seedFindings(taskR3, "widget", {
          summary: "Fixed cleanly.",
          event: "APPROVE",
          findings: [],
        });
        const r3 = makeExecutor(
          taskR3,
          { analysisEnabled: "true", prState: { reviewLedger: legacyLedger } } as Partial<TemplateContext>,
          { store, workflowId: "run-600-3" },
        );
        expect((await r3.executor.execute()).status).toBe("succeeded");
        expect(latestLedger).toMatchObject({
          findings: [{ fp, status: "resolved", closedAt: HEAD }],
        });
        const postedR3 = reviews[1]!.body as { event: string; body: string };
        expect(postedR3.event).toBe("APPROVE");
        expect(postedR3.body).not.toContain("Still open");

        // Also verify the unmarked fallback (pre-fix thread with no fp marker,
        // mismatched title, and shifted line) closes and preserves APPROVE.
        setDiscussionThreads([
          {
            path: "src/foo.ts",
            line: 14,
            originalLine: 10,
            isResolved: true,
            resolvedBy: { login: "maintainer" },
            isOutdated: false,
            comments: {
              nodes: [
                {
                  author: { __typename: "Bot", login: "last-light" },
                  body: "**[Important] Phase parent issues can lose their own phase label**\n\nPre-fix body with no marker.",
                  diffHunk: "@@ -7,3 +7,4 @@\n line7\n line8\n line9\n+line10-added",
                },
              ],
            },
          },
        ]);
        const taskR3Unmarked = "widget-42-600-r3-unmarked";
        seedFindings(taskR3Unmarked, "widget", {
          summary: "Fixed cleanly.",
          event: "APPROVE",
          findings: [],
        });
        const r3Unmarked = makeExecutor(
          taskR3Unmarked,
          { analysisEnabled: "true", prState: { reviewLedger: legacyLedger } } as Partial<TemplateContext>,
          { store, workflowId: "run-600-3-unmarked" },
        );
        expect((await r3Unmarked.executor.execute()).status).toBe("succeeded");
        expect(latestLedger).toMatchObject({
          findings: [{ fp, status: "resolved", closedAt: HEAD }],
        });
        const postedUnmarked = reviews[2]!.body as { event: string; body: string };
        expect(postedUnmarked.event).toBe("APPROVE");
        expect(postedUnmarked.body).not.toContain("Still open");
      });
    });
  });
  /**
   * A review already standing on the head SHA — and the two situations that
   * fact describes (`resolveReviewPost`).
   *
   * cliftonc/drizzle-cube#937: an `@last-light review` on a head we had already
   * reviewed surveyed, adjudicated and reconciled for eight minutes, reported
   * `succeeded`, and posted nothing. The dispatch gate had decided the request
   * overrode dedup; this step then re-decided it the other way.
   *
   * Fixing that must not cost what the guard was written for. `post-review` is
   * a handler phase with no `executions` row, so `shouldRunPhase` never skips
   * it and every resume/retry re-executes it — the review it finds at the head
   * is then its OWN, and posting a second copy is the failure mode. The
   * discriminator is the dispatch snapshot, so both cases are exercised here
   * with the same `explicitRequest: true` context.
   */
  describe("a review already on the head SHA", () => {
    const AT_DISPATCH = "2026-08-05T20:14:46Z";
    const reviewAtHead = (body: string, submittedAt: string) => ({
      id: 7,
      state: "APPROVED",
      commit_id: HEAD_SHA,
      body,
      submitted_at: submittedAt,
      user: { login: "last-light[bot]" },
    });
    /** The snapshot the dispatch gate resolved, as `index.ts` persists it. */
    const snapshot = (botReviewAtHead: unknown) => ({ prState: { botReviewAtHead } });

    it("skips the post when nobody asked — the unchanged idempotency case", async () => {
      setPriorReviews([reviewAtHead("Reviewed already.", AT_DISPATCH)]);
      const taskId = "widget-42-athead-auto";
      seedFindings(taskId, "widget", { summary: "Looks good.", event: "APPROVE", findings: [] });
      const { executor, rep } = makeExecutor(taskId, {
        ...snapshot({ state: "APPROVED", submittedAt: AT_DISPATCH }),
      });

      const outcome = await executor.execute();

      expect(outcome.status).toBe("succeeded");
      expect(rep.failed).toHaveLength(0);
      expect(reviews).toHaveLength(0);
      expect(outcome.results[0]!.output).toMatch(/^already-reviewed:/);
    });

    it("POSTS over the prior review when a human asked for this run by name", async () => {
      setPriorReviews([reviewAtHead("Reviewed already.", AT_DISPATCH)]);
      const taskId = "widget-42-athead-asked";
      seedFindings(taskId, "widget", { summary: "Had another look.", event: "APPROVE", findings: [] });
      const { executor, rep } = makeExecutor(taskId, {
        explicitRequest: true,
        // The review at the head is the very one the gate decided to override.
        ...snapshot({ state: "APPROVED", submittedAt: AT_DISPATCH }),
      });

      const outcome = await executor.execute();

      expect(outcome.status).toBe("succeeded");
      expect(rep.failed).toHaveLength(0);
      expect(reviews).toHaveLength(1);
      expect((reviews[0]!.body as { body: string }).body).toContain("Had another look.");
    });

    it("does NOT double-post on a re-entry — the review at the head is this run's own", async () => {
      // Dispatched on a head with no review of ours; by the time post-review
      // re-executes (a resume, a Retry) there is one, so it is ours. The
      // explicit request must not override this: a second copy of the review
      // they are already reading answers nobody.
      setPriorReviews([reviewAtHead("Had another look.", "2026-08-05T20:41:02Z")]);
      const taskId = "widget-42-athead-reentry";
      seedFindings(taskId, "widget", { summary: "Had another look.", event: "APPROVE", findings: [] });
      const { executor, rep } = makeExecutor(taskId, {
        explicitRequest: true,
        ...snapshot(null),
      });

      const outcome = await executor.execute();

      expect(outcome.status).toBe("succeeded");
      expect(rep.failed).toHaveLength(0);
      expect(reviews).toHaveLength(0);
      expect(outcome.results[0]!.output).toMatch(/^already-posted:/);
    });

    it("with the review record, a bot review on the head the harness never recorded does not stand in for this run's post", async () => {
      // Another run's agent submitted (and the guard may since have dismissed)
      // a review under the bot's account after dispatch: it is not ours.
      setPriorReviews([reviewAtHead("LGTM", "2026-08-05T20:41:02Z")]);
      const taskId = "widget-42-athead-foreign";
      seedFindings(taskId, "widget", { summary: "Had a real look.", event: "COMMENT", findings: [] });
      const run: PostReviewRunScope = {
        ctx: { owner: "acme", repo: "widget", issueNumber: 42, issueTitle: "", issueBody: "", issueLabels: [], commentBody: "", sender: "cli", branch: "b", taskId, issueDir: ".lastlight/issue-42", bootstrapLabel: "x", headSha: HEAD_SHA, ...snapshot(null) } as TemplateContext,
        config: { githubApiBaseUrl: baseUrl, sandboxDir: join(stateDir, "sandboxes"), stateDir } as unknown as PostReviewRunScope["config"],
        taskId,
        readRecord: async () => ({ postedIds: new Set<number>() }),
      };
      const plan = await reviewPoster(run).plan();
      expect(plan.action).toBe("post");
      expect(plan.action === "post" && plan.review.body).toContain("Had a real look.");
    });

    it("with the review record, a recorded review on the head is still this run's re-entry", async () => {
      setPriorReviews([reviewAtHead("Had another look.", "2026-08-05T20:41:02Z")]);
      const taskId = "widget-42-athead-recorded";
      seedFindings(taskId, "widget", { summary: "Had another look.", event: "APPROVE", findings: [] });
      const { executor } = makeExecutor(taskId, { ...snapshot(null) }, { readRecord: async () => ({ postedIds: new Set([7]) }) });
      const outcome = await executor.execute();
      expect(reviews).toHaveLength(0);
      expect(outcome.results[0]!.output).toMatch(/^already-posted:/);
    });

    it("does NOT double-post the re-review it already posted OVER a prior one", async () => {
      // The hard half of the re-entry case: an explicit re-review that posted
      // and then died leaves TWO of our reviews on the head. Only the timestamp
      // tells the one we were sent to override from the one we posted.
      setPriorReviews([
        reviewAtHead("Reviewed already.", AT_DISPATCH),
        reviewAtHead("Had another look.", "2026-08-05T20:41:02Z"),
      ]);
      const taskId = "widget-42-athead-reentry-twice";
      seedFindings(taskId, "widget", { summary: "Had another look.", event: "APPROVE", findings: [] });
      const { executor } = makeExecutor(taskId, {
        explicitRequest: true,
        ...snapshot({ state: "APPROVED", submittedAt: AT_DISPATCH }),
      });

      const outcome = await executor.execute();

      expect(outcome.status).toBe("succeeded");
      expect(reviews).toHaveLength(0);
      expect(outcome.results[0]!.output).toMatch(/^already-posted:/);
    });
  });

  /**
   * The duplicate-review guard (issue #271).
   *
   * nearform/skillspro#1641: two APPROVEs six minutes and 400 identical bytes
   * apart. The trigger gate's generated-only skip cannot catch it — the two
   * reviewed SHAs differ by `package.json` and `jest.config.js` as well as the
   * lock file, so the delta is material by any file-level test. Only the review
   * TEXT identifies it, and that isn't knowable until the agent has written it.
   */
  describe("duplicate — word-for-word the review we already posted", () => {
    const SUMMARY = "Completes the ESLint 8 to 10 migration. No blocking issues.";
    const priorApprove = (sha: string, body: string) => [
      {
        id: 1,
        state: "APPROVED",
        commit_id: sha,
        body,
        submitted_at: "2026-08-05T20:14:46Z",
        user: { login: "last-light[bot]" },
      },
    ];

    it("skips the post when the body and verdict are byte-identical", async () => {
      setPriorReviews(priorApprove("5491287206e7b6d11ffd6b8ca08b9c1747f2aac2", SUMMARY));
      const taskId = "widget-42-dupe";
      seedFindings(taskId, "widget", { summary: SUMMARY, event: "APPROVE", findings: [] });

      const { executor, rep } = makeExecutor(taskId);
      const outcome = await executor.execute();

      expect(outcome.status).toBe("succeeded");
      expect(rep.failed).toHaveLength(0);
      expect(reviews).toHaveLength(0);
      expect(outcome.results[0]!.output).toMatch(/^duplicate: .* 5491287/);
    });

    it("posts when a single word changed — this is not a fuzzy match", async () => {
      setPriorReviews(priorApprove("0ldsha0", SUMMARY));
      const taskId = "widget-42-dupe-differs";
      seedFindings(taskId, "widget", {
        summary: SUMMARY + " Nice work.",
        event: "APPROVE",
        findings: [],
      });
      const { executor } = makeExecutor(taskId);
      expect((await executor.execute()).status).toBe("succeeded");
      expect(reviews).toHaveLength(1);
    });

    // The APPROVE restriction is the check run, not squeamishness: skipping the
    // post leaves `concludeReviewCheck` with no review at this head, which it
    // concludes `neutral`. For an APPROVE that changes nothing (both pass branch
    // protection); for a CHANGES_REQUESTED it would turn a `failure` check into
    // a passing one and open the merge gate the review deliberately closed.
    it("posts a repeated CHANGES_REQUESTED — suppressing it would clear the merge gate", async () => {
      setPriorReviews([
        {
          id: 1,
          state: "CHANGES_REQUESTED",
          commit_id: "0ldsha0",
          body: SUMMARY,
          submitted_at: "2026-08-05T20:14:46Z",
          user: { login: "last-light[bot]" },
        },
      ]);
      const taskId = "widget-42-dupe-changes";
      seedFindings(taskId, "widget", { summary: SUMMARY, event: "REQUEST_CHANGES", findings: [] });
      const { executor } = makeExecutor(taskId);
      expect((await executor.execute()).status).toBe("succeeded");
      expect(reviews).toHaveLength(1);
    });

    // The same carve-out `resolveReviewPost` makes one guard above: the shape
    // this rule catches is an UNPROMPTED re-review of a push that changed
    // nothing readable. A maintainer who typed `@bot review` is asking for
    // precisely the review it would suppress, and suppressing it hands them
    // eight minutes of pipeline and silence.
    it("posts a word-for-word repeat when a human asked for this run by name", async () => {
      setPriorReviews(priorApprove("0ldsha0", SUMMARY));
      const taskId = "widget-42-dupe-asked";
      seedFindings(taskId, "widget", { summary: SUMMARY, event: "APPROVE", findings: [] });
      const { executor } = makeExecutor(taskId, { explicitRequest: true });
      expect((await executor.execute()).status).toBe("succeeded");
      expect(reviews).toHaveLength(1);
    });

    it("posts an identical summary that now carries findings", async () => {
      setPriorReviews(priorApprove("0ldsha0", SUMMARY));
      const taskId = "widget-42-dupe-findings";
      seedFindings(taskId, "widget", {
        summary: SUMMARY,
        event: "APPROVE",
        findings: [
          { path: "src/foo.ts", line: 10, side: "RIGHT", severity: "Important", title: "bug", body: "fix" },
        ],
      });
      const { executor } = makeExecutor(taskId, { baseBranch: "main" });
      expect((await executor.execute()).status).toBe("succeeded");
      expect(reviews).toHaveLength(1);
    });
  });
});
