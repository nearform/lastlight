import { describe, expect, it, vi } from "vitest";
import { isCancellation } from "lastlight-workflow-engine/durable";
import { closedTargetGuard, guardTarget, type TargetGuardDeps } from "../../../src/workflows/durable/target-guard.js";
import { REVIEW_LEDGER_EFFECT } from "../../../src/workflows/durable/lib/review-effects.js";

const RUN = { runId: "run-1", vars: { owner: "acme", repo: "widget", prNumber: 7 } };

function deps(pr: { state: string; merged?: boolean } | Error, status = "running") {
  const row = { id: "run-1", status, workflowName: "pr-fix" };
  const d = {
    db: {
      runs: {
        getRun: vi.fn(async () => row),
        finishRun: vi.fn(async () => {}),
      },
    },
    github: {
      getPullRequest: vi.fn(async () => {
        if (pr instanceof Error) throw pr;
        return pr;
      }),
    },
    post: vi.fn(async (_run: unknown, _message: string) => {}),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
  return d as typeof d & TargetGuardDeps;
}

async function cancelled(p: Promise<void>): Promise<boolean> {
  try {
    await p;
    return false;
  } catch (err) {
    if (isCancellation(err)) return true;
    throw err;
  }
}

describe("closedTargetGuard", () => {
  it("lets the turn run while the PR is open", async () => {
    const d = deps({ state: "open" });
    expect(await cancelled(closedTargetGuard(d, true)(RUN))).toBe(false);
    expect(d.github.getPullRequest).toHaveBeenCalledWith("acme", "widget", 7);
    expect(d.db.runs.finishRun).not.toHaveBeenCalled();
  });

  it("cancels the run and tells the requester once the PR merged", async () => {
    const d = deps({ state: "closed", merged: true });
    expect(await cancelled(closedTargetGuard(d, true)(RUN))).toBe(true);
    expect(d.db.runs.finishRun).toHaveBeenCalledWith("run-1", "cancelled", {
      error: "PR #7 was merged before the run's next step",
    });
    expect(d.post).toHaveBeenCalledWith(
      expect.objectContaining({ id: "run-1" }),
      "Stopped: PR #7 was merged, so this pr-fix run did not continue.",
    );
  });

  it("says closed, not merged, for a PR closed unmerged", async () => {
    const d = deps({ state: "closed", merged: false });
    expect(await cancelled(closedTargetGuard(d, true)(RUN))).toBe(true);
    expect(d.post.mock.calls[0]?.[1]).toContain("was closed");
  });

  it("does not cancel or post twice for a run already cancelled", async () => {
    const d = deps({ state: "closed" }, "cancelled");
    expect(await cancelled(closedTargetGuard(d, true)(RUN))).toBe(true);
    expect(d.db.runs.finishRun).not.toHaveBeenCalled();
    expect(d.post).not.toHaveBeenCalled();
  });

  it("still cancels when the note cannot be posted", async () => {
    const d = deps({ state: "closed" });
    d.post.mockRejectedValueOnce(new Error("slack down"));
    expect(await cancelled(closedTargetGuard(d, true)(RUN))).toBe(true);
    expect(d.db.runs.finishRun).toHaveBeenCalled();
  });

  it("runs the turn when the PR's state cannot be read", async () => {
    const d = deps(new Error("502"));
    expect(await cancelled(closedTargetGuard(d, true)(RUN))).toBe(false);
    expect(d.log.warn).toHaveBeenCalled();
  });

  it("never reads GitHub for a run that is not PR-scoped", async () => {
    const d = deps({ state: "closed" });
    expect(await cancelled(closedTargetGuard(d, false)(RUN))).toBe(false);
    expect(d.github.getPullRequest).not.toHaveBeenCalled();
  });

  it("skips a run with no PR number", async () => {
    const d = deps({ state: "closed" });
    expect(await cancelled(closedTargetGuard(d, true)({ runId: "run-1", vars: { owner: "acme", repo: "widget" } }))).toBe(false);
    expect(d.github.getPullRequest).not.toHaveBeenCalled();
  });
});

describe("guardTarget", () => {
  const services = () => ({
    agent: {
      runAgent: vi.fn(async () => ({ ok: "agent" })),
      runCommand: vi.fn(async () => ({ ok: "command" })),
    },
    sessions: { open: vi.fn(async () => ({ ok: "session" })) },
    effects: { "post-review:publish": vi.fn(async () => ({ ok: "published" })) },
  });

  it("checks before every one-shot turn and session open", async () => {
    const s = services();
    const guard = vi.fn(async () => {});
    const g = guardTarget(s as never, guard, RUN) as unknown as ReturnType<typeof services>;
    await g.agent.runAgent();
    await g.agent.runCommand();
    await g.sessions.open();
    await g.effects["post-review:publish"]();
    expect(guard).toHaveBeenCalledTimes(4);
    expect(s.agent.runAgent).toHaveBeenCalled();
    expect(s.sessions.open).toHaveBeenCalled();
  });

  it("does not start the turn when the guard cancels", async () => {
    const s = services();
    const guard = vi.fn(async () => {
      throw new Error("cancelled");
    });
    const g = guardTarget(s as never, guard, RUN) as unknown as ReturnType<typeof services>;
    await expect(g.agent.runAgent()).rejects.toThrow("cancelled");
    expect(s.agent.runAgent).not.toHaveBeenCalled();
  });

  it("does not run an app effect (a review publish) when the guard cancels", async () => {
    const s = services();
    const guard = vi.fn(async () => {
      throw new Error("cancelled");
    });
    const g = guardTarget(s as never, guard, RUN) as unknown as ReturnType<typeof services>;
    await expect(g.effects["post-review:publish"]()).rejects.toThrow("cancelled");
    expect(s.effects["post-review:publish"]).not.toHaveBeenCalled();
  });

  it("runs the review ledger even when the PR closed after the review posted", async () => {
    const ledger = vi.fn(async () => ({ ok: "ledger" }));
    const s = { ...services(), effects: { [REVIEW_LEDGER_EFFECT]: ledger } };
    const guard = vi.fn(async () => {
      throw new Error("cancelled");
    });
    const g = guardTarget(s as never, guard, RUN) as unknown as typeof s;
    await expect(g.effects[REVIEW_LEDGER_EFFECT]()).resolves.toEqual({ ok: "ledger" });
    expect(guard).not.toHaveBeenCalled();
  });
});
