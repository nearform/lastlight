/**
 * A build branch an earlier run of the same issue left on GitHub
 * (`engine/stale-build-branch.ts`): deleted before a new run only when nothing
 * on it is anyone else's, otherwise kept with a warning. The applier is
 * best-effort — a GitHub failure starts the run anyway.
 */
import { describe, expect, it, vi } from "vitest";
import { noopLogger, type LoggerPort } from "lastlight-workflow-engine";
import { clearStaleBuildBranch, resolveStaleBranch } from "#src/engine/stale-build-branch.js";

const BOT = "last-light[bot]";

describe("resolveStaleBranch", () => {
  it("does nothing when the branch does not exist", () => {
    expect(resolveStaleBranch({ compare: null, openPrs: [], botLogin: BOT })).toEqual({ action: "none", reason: "absent" });
  });

  it("deletes a branch holding only the bot's commits", () => {
    const d = resolveStaleBranch({ compare: { aheadBy: 2, authors: [BOT, "Last-Light[bot]"] }, openPrs: [], botLogin: BOT });
    expect(d).toEqual({ action: "delete", reason: "bot-only", aheadBy: 2 });
  });

  it("keeps the head of an open pull request, whoever wrote it", () => {
    const d = resolveStaleBranch({ compare: { aheadBy: 1, authors: [BOT] }, openPrs: [15], botLogin: BOT });
    expect(d).toEqual({ action: "keep", reason: "open-pr", prs: [15] });
  });

  it("keeps a branch a human committed to", () => {
    const d = resolveStaleBranch({ compare: { aheadBy: 2, authors: [BOT, "cliftonc"] }, openPrs: [], botLogin: BOT });
    expect(d).toEqual({ action: "keep", reason: "foreign-commits", authors: ["cliftonc"] });
  });

  it("keeps a branch whose commits were not all read", () => {
    const d = resolveStaleBranch({ compare: { aheadBy: 300, authors: Array(100).fill(BOT) }, openPrs: [], botLogin: BOT });
    expect(d).toMatchObject({ action: "keep", reason: "unread-commits" });
  });
});

describe("clearStaleBuildBranch", () => {
  const req = { owner: "o", repo: "r", branch: "lastlight/12-x", base: "main", runId: "run-1" };
  const log: LoggerPort = { ...noopLogger, info: vi.fn(), warn: vi.fn() };

  function fakeGithub(compare: { aheadBy: number; authors: string[] } | null, openPrs: number[] = []) {
    return {
      compareBranch: vi.fn(async () => compare),
      listOpenPullRequestsForHead: vi.fn(async () => openPrs),
      deleteBranch: vi.fn(async () => {}),
    };
  }

  it("deletes a bot-only leftover", async () => {
    const github = fakeGithub({ aheadBy: 1, authors: [BOT] });
    expect((await clearStaleBuildBranch(req, { github, botLogin: BOT, log }))?.action).toBe("delete");
    expect(github.deleteBranch).toHaveBeenCalledWith("o", "r", "lastlight/12-x");
  });

  it("never deletes what it keeps", async () => {
    const github = fakeGithub({ aheadBy: 1, authors: ["cliftonc"] });
    expect((await clearStaleBuildBranch(req, { github, botLogin: BOT, log }))?.action).toBe("keep");
    expect(github.deleteBranch).not.toHaveBeenCalled();
  });

  it("asks for no pull requests when the branch is absent", async () => {
    const github = fakeGithub(null);
    await clearStaleBuildBranch(req, { github, botLogin: BOT, log });
    expect(github.listOpenPullRequestsForHead).not.toHaveBeenCalled();
  });

  it("answers null instead of throwing when GitHub fails", async () => {
    const github = fakeGithub(null);
    github.compareBranch.mockRejectedValueOnce(new Error("boom"));
    expect(await clearStaleBuildBranch(req, { github, botLogin: BOT, log })).toBeNull();
    expect(github.deleteBranch).not.toHaveBeenCalled();
  });
});
