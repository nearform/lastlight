/**
 * The harness's writes for `dependabot-pr-merge` (`lib/dependency-merge.ts`):
 * the assess turn runs with a `read` token, and the harness alone labels the
 * PR, posts the turn's comment, asks the bot to rebase, and enables auto-merge
 * or merges — only when the dispatch-time merge gate, the verdict and the
 * impact ceiling all allow it.
 */
import { describe, expect, it } from "vitest";
import type { Json } from "lastlight-workflow-engine/durable";
import {
  DEPENDENCY_PR_ACTIONS_EFFECT,
  dependencyMergeDecision,
  dependencyPrEffects,
  parseDependencyComments,
} from "#src/workflows/durable/lib/dependency-merge.js";

const noopLog = { debug() {}, info() {}, warn() {}, error() {} } as never;

interface FakePr {
  state?: string;
  user?: string;
  headSha?: string;
  mergeableState?: string;
  title?: string;
}

function fakeGitHub(pr: FakePr = {}, opts: { autoMerge?: { ok: boolean; reason?: string } } = {}) {
  const calls: unknown[][] = [];
  const rec = (name: string, ret?: (...a: unknown[]) => unknown) => async (...a: unknown[]) => {
    calls.push([name, ...a]);
    return ret ? ret(...a) : undefined;
  };
  const github = {
    getPullRequest: rec("getPullRequest", () => ({
      state: pr.state ?? "open",
      merged: false,
      title: pr.title ?? "Bump lodash from 4.17.20 to 4.17.21",
      user: { login: pr.user ?? "dependabot[bot]" },
      head: { sha: pr.headSha ?? "abc1234" },
      mergeable_state: pr.mergeableState ?? "clean",
    })),
    addLabels: rec("addLabels"),
    removeLabel: rec("removeLabel"),
    ensureLabel: rec("ensureLabel"),
    postComment: rec("postComment", () => 77),
    listIssueComments: rec("listIssueComments", () => []),
    enablePullRequestAutoMerge: rec("enablePullRequestAutoMerge", () => opts.autoMerge ?? { ok: true }),
    mergePullRequest: rec("mergePullRequest", () => ({ merged: true })),
  };
  return { calls, github: github as never };
}

const VARS = {
  owner: "acme",
  repo: "widget",
  prNumber: 7,
  issueNumber: 7,
  headSha: "abc1234",
  prLabels: ["dependencies"],
  mayMerge: true,
  issueTitle: "Bump lodash from 4.17.20 to 4.17.21",
  dependencies: { autoMergeMaxImpact: "medium", auditComment: true },
};

const effect = (github: never, managed: (r: string) => boolean = (r) => r === "acme/widget") =>
  dependencyPrEffects({ github, log: noopLog, botLogin: "last-light[bot]", runStartedAt: async () => "2026-12-20T00:00:00Z", isManagedRepo: managed })[
    DEPENDENCY_PR_ACTIONS_EFFECT
  ]!;
const run = (github: never, vars: Record<string, Json>, args: Json) =>
  effect(github)({ runId: "r1", input: { vars } as never, step: "act", args, signal: new AbortController().signal });

const names = (calls: unknown[][]) => calls.map((c) => c[0]);

describe("dependencyMergeDecision", () => {
  const base = { mayMerge: true, verdict: "TRIVIAL" as const, impact: "none" as const, ceiling: "medium", title: "Bump a from 1.0.0 to 1.0.1" };
  it("allows only a TRIVIAL verdict, an open gate and an impact within the ceiling", () => {
    expect(dependencyMergeDecision(base).allow).toBe(true);
    expect(dependencyMergeDecision({ ...base, mayMerge: false }).allow).toBe(false);
    expect(dependencyMergeDecision({ ...base, verdict: "FUNCTIONAL" }).allow).toBe(false);
    expect(dependencyMergeDecision({ ...base, verdict: undefined }).allow).toBe(false);
    expect(dependencyMergeDecision({ ...base, impact: "high" }).allow).toBe(false);
    expect(dependencyMergeDecision({ ...base, impact: "medium" }).allow).toBe(true);
    expect(dependencyMergeDecision({ ...base, impact: "low", ceiling: "none" }).allow).toBe(false);
  });
  it("treats a missing impact as high, and a major bump the title shows as never impact none", () => {
    expect(dependencyMergeDecision({ ...base, impact: undefined }).allow).toBe(false);
    expect(dependencyMergeDecision({ ...base, title: "Bump a from 1.4.0 to 2.0.0" }).allow).toBe(false);
    expect(dependencyMergeDecision({ ...base, title: "Bump a from 0.4.0 to 0.5.0" }).allow).toBe(false);
    expect(dependencyMergeDecision({ ...base, title: "Bump a from 1.4.0 to 2.0.0", impact: "low" }).allow).toBe(true);
  });
  it("an unknown ceiling is none", () => {
    expect(dependencyMergeDecision({ ...base, impact: "low", ceiling: undefined }).allow).toBe(false);
  });
});

describe("parseDependencyComments", () => {
  it("reads the last pr-comment and pr-audit-comment blocks", () => {
    const out = "x\n```pr-comment\nold\n```\n```pr-comment\nWhy a human.\n```\n```pr-audit-comment\nSafe: dev-only.\n```\nASSESSMENT_COMPLETE: pr=7";
    expect(parseDependencyComments(out)).toEqual({ comment: "Why a human.", auditComment: "Safe: dev-only." });
    expect(parseDependencyComments("nothing")).toEqual({ comment: "", auditComment: "" });
  });
});

describe("DEPENDENCY_PR_ACTIONS_EFFECT", () => {
  it("enables auto-merge pinned to the dispatched head when every gate allows it", async () => {
    const { calls, github } = fakeGitHub();
    const r = (await run(github, VARS, { verdict: "TRIVIAL", impact: "none" })) as { ok: boolean; merge: string };
    expect(r).toMatchObject({ ok: true, merge: "automerge" });
    const am = calls.find((c) => c[0] === "enablePullRequestAutoMerge")!;
    expect(am.slice(1)).toEqual(["acme", "widget", 7, { mergeMethod: "squash", expectedHeadOid: "abc1234" }]);
    expect(names(calls)).not.toContain("mergePullRequest");
    // Verdict labels are the harness's own derivation.
    expect(calls).toContainEqual(["addLabels", "acme", "widget", 7, ["dependency-trivial"]]);
  });

  it("never merges or enables auto-merge when the dispatch gate was closed, whatever the turn said", async () => {
    const { calls, github } = fakeGitHub();
    const r = (await run(github, { ...VARS, mayMerge: false }, { verdict: "TRIVIAL", impact: "none" })) as { merge: string };
    expect(r.merge).toBe("withheld");
    expect(names(calls)).not.toContain("enablePullRequestAutoMerge");
    expect(names(calls)).not.toContain("mergePullRequest");
  });

  it("withholds a FUNCTIONAL verdict and an impact above the ceiling", async () => {
    for (const args of [{ verdict: "FUNCTIONAL", impact: "none" }, { verdict: "TRIVIAL", impact: "high" }]) {
      const { calls, github } = fakeGitHub();
      await run(github, VARS, args);
      expect(names(calls)).not.toContain("enablePullRequestAutoMerge");
    }
  });

  it("withholds the merge when the head moved since dispatch", async () => {
    const { calls, github } = fakeGitHub({ headSha: "fff9999" });
    const r = (await run(github, VARS, { verdict: "TRIVIAL", impact: "none" })) as { merge: string };
    expect(r.merge).toBe("head-moved");
    expect(names(calls)).not.toContain("enablePullRequestAutoMerge");
  });

  it("merges directly, pinned to the head, only when GitHub says the PR is already clean", async () => {
    const { calls, github } = fakeGitHub({}, { autoMerge: { ok: false, reason: "Pull request is in clean status" } });
    const r = (await run(github, VARS, { verdict: "TRIVIAL", impact: "none" })) as { merge: string };
    expect(r.merge).toBe("merged");
    const m = calls.find((c) => c[0] === "mergePullRequest")!;
    expect(m.slice(1)).toEqual(["acme", "widget", 7, { mergeMethod: "squash", sha: "abc1234" }]);

    const dirty = fakeGitHub({ mergeableState: "dirty" }, { autoMerge: { ok: false, reason: "Pull request is in clean status" } });
    await run(dirty.github, VARS, { verdict: "TRIVIAL", impact: "none" });
    expect(names(dirty.calls)).not.toContain("mergePullRequest");
  });

  it("flags a maintainer once when the repository does not allow auto-merge", async () => {
    const { calls, github } = fakeGitHub({}, { autoMerge: { ok: false, reason: "Auto merge is not allowed for this repository" } });
    const r = (await run(github, VARS, { verdict: "TRIVIAL", impact: "none" })) as { merge: string };
    expect(r.merge).toBe("not-allowed");
    expect(calls).toContainEqual(["addLabels", "acme", "widget", 7, ["requires-human"]]);
    expect(names(calls)).toContain("postComment");

    const again = fakeGitHub({}, { autoMerge: { ok: false, reason: "Auto merge is not allowed for this repository" } });
    await run(again.github, { ...VARS, prLabels: ["requires-human"] }, { verdict: "TRIVIAL", impact: "none" });
    expect(names(again.calls)).not.toContain("postComment");
  });

  it("asks Dependabot to rebase with a bare command, and Renovate by its label", async () => {
    const dep = fakeGitHub({ mergeableState: "behind" });
    await run(dep.github, { ...VARS, mayMerge: false }, { verdict: "FUNCTIONAL", impact: "high", branch: "recreate" });
    expect(dep.calls.filter((c) => c[0] === "postComment").map((c) => c[4])).toContain("@dependabot recreate");

    const ren = fakeGitHub({ user: "renovate[bot]", mergeableState: "dirty" });
    await run(ren.github, { ...VARS, mayMerge: false }, { verdict: "FUNCTIONAL", impact: "high", branch: "rebase" });
    expect(ren.calls).toContainEqual(["addLabels", "acme", "widget", 7, ["rebase"]]);

    const human = fakeGitHub({ user: "someone", mergeableState: "dirty" });
    await run(human.github, { ...VARS, mayMerge: false }, { verdict: "FUNCTIONAL", impact: "high", branch: "rebase" });
    expect(human.calls.filter((c) => c[0] === "postComment").map((c) => c[4])).not.toContain("@dependabot rebase");
  });

  it("posts the turn's comment, and its audit comment only when the harness landed a major", async () => {
    const landed = fakeGitHub({ title: "Bump a from 1.0.0 to 2.0.0" });
    await run(landed.github, { ...VARS, issueTitle: "Bump a from 1.0.0 to 2.0.0" }, { verdict: "TRIVIAL", impact: "low", comment: "", auditComment: "Safe: dev-only." });
    expect(landed.calls.filter((c) => c[0] === "postComment").map((c) => c[4])).toEqual(["Safe: dev-only."]);

    const held = fakeGitHub();
    await run(held.github, { ...VARS, mayMerge: false }, { verdict: "FUNCTIONAL", impact: "high", comment: "Needs a human.", auditComment: "Safe: dev-only." });
    expect(held.calls.filter((c) => c[0] === "postComment").map((c) => c[4])).toEqual(["Needs a human."]);
  });

  it("acts on nothing outside a managed repo or on a closed PR", async () => {
    const closed = fakeGitHub({ state: "closed" });
    expect(await run(closed.github, VARS, { verdict: "TRIVIAL", impact: "none" })).toMatchObject({ ok: true, merge: "closed" });
    expect(names(closed.calls)).toEqual(["getPullRequest"]);

    const { calls, github } = fakeGitHub();
    const r = await effect(github, () => false)({ runId: "r1", input: { vars: VARS } as never, step: "act", args: { verdict: "TRIVIAL", impact: "none" }, signal: new AbortController().signal });
    expect(r).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it("creates the hold label for the picker but never applies or removes it, whatever the turn asks", async () => {
    const { calls, github } = fakeGitHub();
    await run(github, VARS, { verdict: "TRIVIAL", impact: "none", addLabels: ["lastlight-ignore", "requires-human"] });
    expect(calls).toContainEqual(["ensureLabel", "acme", "widget", "lastlight-ignore", "24292f"]);
    const touched = calls.filter((c) => c[0] === "addLabels" || c[0] === "removeLabel").flatMap((c) => [c[4]].flat());
    expect(touched).not.toContain("lastlight-ignore");
    expect(touched).toContain("requires-human");
  });
});
