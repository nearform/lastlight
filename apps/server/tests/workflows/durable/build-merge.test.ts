/**
 * The build PR's auto-merge, decided by the harness after the `pr` step (#659):
 * armed only in an `on_merge: auto` stage on an approved review, pinned to the
 * PR's head, squash; withheld or refused, one comment on the PR saying why.
 */
import { describe, expect, it } from "vitest";
import type { Json } from "lastlight-workflow-engine/durable";
import {
  BUILD_AUTO_MERGE_EFFECT,
  buildAutoMergeDecision,
  buildAutoMergeEffects,
  refusedComment,
  withheldComment,
} from "#src/workflows/durable/lib/build-merge.js";

const noopLog = { debug() {}, info() {}, warn() {}, error() {} } as never;

function fakeGitHub(pr: { state?: string; headSha?: string } = {}, opts: { autoMerge?: { ok: boolean; reason?: string }; comments?: unknown[] } = {}) {
  const calls: unknown[][] = [];
  const rec = (name: string, ret?: (...a: unknown[]) => unknown) => async (...a: unknown[]) => {
    calls.push([name, ...a]);
    return ret ? ret(...a) : undefined;
  };
  const github = {
    getPullRequest: rec("getPullRequest", () => ({ state: pr.state ?? "open", merged: false, head: { sha: pr.headSha ?? "abc1234" } })),
    enablePullRequestAutoMerge: rec("enablePullRequestAutoMerge", () => opts.autoMerge ?? { ok: true }),
    postComment: rec("postComment", () => 77),
    listIssueComments: rec("listIssueComments", () => opts.comments ?? []),
  };
  return { calls, github: github as never };
}

const VARS = { owner: "acme", repo: "widget", issueNumber: 12 };
const run = (github: never, args: Json, managed: (r: string) => boolean = (r) => r === "acme/widget") =>
  buildAutoMergeEffects({ github, log: noopLog, botLogin: "last-light[bot]", runStartedAt: async () => "2026-12-24T00:00:00Z", isManagedRepo: managed })[
    BUILD_AUTO_MERGE_EFFECT
  ]!({ runId: "r1", input: { vars: VARS } as never, step: "auto-merge", args, signal: new AbortController().signal });
const names = (calls: unknown[][]) => calls.map((c) => c[0]);

describe("buildAutoMergeDecision", () => {
  it("arms only an on_merge: auto stage's approved review", () => {
    expect(buildAutoMergeDecision({ auto: true, approved: true, cycles: 0 })).toEqual({ arm: true, outcome: "armed", reason: "the review approved" });
    expect(buildAutoMergeDecision({ auto: true, approved: false, cycles: 2 })).toEqual({
      arm: false,
      outcome: "withheld",
      reason: "the review still requested changes after 2 fix cycles",
    });
    expect(buildAutoMergeDecision({ auto: true, approved: false, cycles: 1 }).reason).toBe("the review still requested changes after 1 fix cycle");
    expect(buildAutoMergeDecision({ auto: false, approved: true, cycles: 0 }).outcome).toBe("not-autonomous");
  });
});

describe("BUILD_AUTO_MERGE_EFFECT", () => {
  it("an approved review in an auto stage: auto-merge armed, squash, pinned to the head; no comment", async () => {
    const { calls, github } = fakeGitHub({ headSha: "def5678" });
    expect(await run(github, { prNumber: 7, auto: true, approved: true, cycles: 1 })).toEqual({ ok: true, merge: "armed", reason: "the review approved" });
    expect(calls).toContainEqual(["enablePullRequestAutoMerge", "acme", "widget", 7, { mergeMethod: "squash", expectedHeadOid: "def5678" }]);
    expect(names(calls)).not.toContain("postComment");
  });

  it("an unapproved review: withheld, with one comment on the PR saying why, and never armed", async () => {
    const { calls, github } = fakeGitHub();
    const r = await run(github, { prNumber: 7, auto: true, approved: false, cycles: 2 });
    expect(r).toEqual({ ok: true, merge: "withheld", reason: "the review still requested changes after 2 fix cycles" });
    expect(names(calls)).not.toContain("enablePullRequestAutoMerge");
    expect(calls).toContainEqual(["postComment", "acme", "widget", 7, withheldComment("the review still requested changes after 2 fix cycles")]);
  });

  it("the comment isn't posted twice when the effect runs again", async () => {
    const body = withheldComment("the review still requested changes after 2 fix cycles");
    const { calls, github } = fakeGitHub({}, { comments: [{ id: 5, user: "last-light[bot]", body, createdAt: "2026-12-24T01:00:00Z" }] });
    await run(github, { prNumber: 7, auto: true, approved: false, cycles: 2 });
    expect(names(calls)).not.toContain("postComment");
  });

  it("refused by GitHub (auto-merge off for the repo): a comment naming GitHub's reason", async () => {
    const reason = "Auto merge is not allowed for this repository";
    const { calls, github } = fakeGitHub({}, { autoMerge: { ok: false, reason } });
    expect(await run(github, { prNumber: 7, auto: true, approved: true, cycles: 0 })).toEqual({ ok: true, merge: "refused", reason });
    expect(calls).toContainEqual(["postComment", "acme", "widget", 7, refusedComment(reason)]);
  });

  it("not an auto stage: nothing at all, not even a read", async () => {
    const { calls, github } = fakeGitHub();
    expect(await run(github, { prNumber: 7, auto: false, approved: true, cycles: 0 })).toMatchObject({ ok: true, merge: "not-autonomous" });
    expect(calls).toEqual([]);
  });

  it("a PR that's no longer open, an unmanaged repo, or no PR number: nothing armed", async () => {
    const closed = fakeGitHub({ state: "closed" });
    expect(await run(closed.github, { prNumber: 7, auto: true, approved: true, cycles: 0 })).toMatchObject({ ok: true, merge: "closed" });
    expect(names(closed.calls)).not.toContain("enablePullRequestAutoMerge");
    const unmanaged = fakeGitHub();
    expect(await run(unmanaged.github, { prNumber: 7, auto: true, approved: true, cycles: 0 }, () => false)).toEqual({ ok: false, error: "repository is not managed" });
    expect(unmanaged.calls).toEqual([]);
    const none = fakeGitHub();
    expect(await run(none.github, { auto: true, approved: true, cycles: 0 })).toEqual({ ok: false, error: "no pull request" });
  });
});
