/**
 * `dependabot-pr-merge` on the durable engine (#435 Phase 2): the first PR-scoped
 * port, so this is the scenario for the PR dispatch gate on the durable branch
 * of `dispatchWorkflow`. Three cold dispatches through `/api/run` (the CLI's
 * `lastlight run`, which crosses the gate in `dispatchWorkflow` itself rather
 * than in the webhook dispatcher), on one dependency PR:
 *
 *  1. Another PR-scoped run (a paused `pr-fix`) holds the PR's run lock, so
 *     the dispatch is dropped: no run.
 *  2. The lock is released; the dispatch runs one `assess` turn, which reads
 *     the dispatch-time snapshot (`mayMerge`) from its prompt and enables
 *     auto-merge.
 *  3. The same head again: dropped by the per-head-SHA dedup, which reads the
 *     run from step 2 back off its row (`context.prState.headSha`).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition } from "#workflows/dependabot-pr-merge.js";
import { startHarness, type Harness } from "./harness.js";
import { twins } from "./twins.js";

const PR = 7;
const HEAD_SHA = "d".repeat(40);
const SIGN_OFF = `ASSESSMENT_COMPLETE: pr=${PR} verdict=TRIVIAL impact=none action=automerge`;

const merges = <R extends { workflowName: string }>(runs: R[]): R[] => runs.filter((r) => r.workflowName === "dependabot-pr-merge");

/**
 * Dispatch through `/api/run` and wait for the PR gate's decision (the
 * dispatch is fire-and-forget, and a dropped one writes nothing).
 */
async function dispatchAndDecide(h: Harness): Promise<"run" | "skip"> {
  const before = h.prDispatches.length;
  await h.admin.run("dependabot-pr-merge", { repo: h.fullName, prNumber: PR });
  const deadline = Date.now() + 10_000;
  while (h.prDispatches.length === before) {
    if (Date.now() > deadline) throw new Error("the dispatch never reached the PR gate");
    await new Promise((r) => setTimeout(r, 25));
  }
  return h.prDispatches[before]!.decision;
}

for (const twin of twins("dependabot-pr-merge", definition)) {
  describe(`e2e: dependabot-pr-merge (${twin.engine})`, () => {
    let h: Harness;
    let script: ScriptHandle;
    const lockId = randomUUID();

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        models: { review: "merge" },
        github: {
          pulls: [
            {
              number: PR,
              title: "Bump lodash from 4.17.20 to 4.17.21",
              body: "Bumps lodash.",
              base_ref: "main",
              head_ref: "dependabot/npm_and_yarn/lodash-4.17.21",
              // A same-repo branch, as Dependabot's always is. The fake omits
              // `head.repo` unless seeded, which reads as a deleted fork — and
              // the merge gate refuses fork PRs.
              head_repo: "acme/widgets",
              base_commit: "0".repeat(40),
              head_commit: HEAD_SHA,
              user: "dependabot[bot]",
              files: [{ sha: "f".repeat(40), filename: "package-lock.json", status: "modified", additions: 3, deletions: 3, changes: 6 }],
            },
          ],
        },
        // The fake has no CI, so the head has no checks: with the settled-checks
        // requirement off, the merge gate is open (`mayMerge`), as on a repo
        // that has opted out of it.
        config: { ...twin.options.config, dependencies: { requireSettledChecks: false } },
      });
      script = registerScript("merge", [
        {
          toolCalls: [{ name: "github_enable_auto_merge", args: { owner: h.owner, repo: h.repo, pull_number: PR, merge_method: "squash" } }],
          usage: { input: 3000, output: 60 },
          expect: (ctx) => {
            if (!ctx.prompt.includes(`PR #${PR}:`)) throw new Error("merge prompt lacks the PR");
            if (!ctx.prompt.includes("Gate open: **true** — checks-not-required")) throw new Error("merge prompt lacks the dispatch-time gate");
            // The run's effective `dependencies:` policy reaches the prompt
            // (the durable dispatch dropped it at the cut-over: all three
            // rendered empty).
            if (!ctx.prompt.includes("autoMergeMaxImpact` = **medium**")) throw new Error("merge prompt lacks the dependencies ceiling");
            if (!/`requireSettledChecks` = (true|false),/.test(ctx.prompt)) throw new Error("merge prompt lacks requireSettledChecks");
            if (!/`minSettledChecks` = \d+/.test(ctx.prompt)) throw new Error("merge prompt lacks minSettledChecks");
          },
        },
        { text: `Lockfile-only patch bump; auto-merge enabled.\n${SIGN_OFF}`, usage: { input: 3100, output: 40 } },
      ]);
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("drops a dispatch while another PR-scoped run holds the PR's lock", async () => {
      await h.db.runs.createRun({
        id: lockId,
        workflowName: "pr-fix",
        triggerId: `${h.fullName}#${PR}`,
        owner: h.owner,
        repo: h.repo,
        issueNumber: PR,
        currentPhase: "fix",
        status: "paused",
        context: {},
        startedAt: new Date().toISOString(),
      });
      expect(await dispatchAndDecide(h)).toBe("skip");
      expect(merges(await h.runs())).toEqual([]);
    });

    it("runs once the lock is free: one assess turn that enables auto-merge", async () => {
      await h.db.runs.finishRun(lockId, "cancelled");
      expect(await dispatchAndDecide(h)).toBe("run");
      const run = await h.waitForRun(
        (runs) => merges(runs).find((r) => ["succeeded", "failed"].includes(r.status)),
        { label: "dependabot-pr-merge to finish" },
      );
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      expect(run.triggerId).toBe(`${h.fullName}#${PR}`);
      // The snapshot rides the row: the next dispatch's lock and dedup read it here.
      const ctx = run.context as { headSha?: string; prState?: { headSha?: string } };
      expect(ctx.headSha).toBe(HEAD_SHA);
      expect(ctx.prState?.headSha).toBe(HEAD_SHA);
      script.assertConsumed();
      expect(h.github.autoMergeOf(PR)?.method).toBe("squash");
    });

    it("drops a second dispatch at the same head (already assessed)", async () => {
      expect(await dispatchAndDecide(h)).toBe("skip");
      expect(merges(await h.runs())).toHaveLength(1);
      const history = await h.recordHistory();
      expect(history.runs.map((r) => [r.workflow, r.status])).toEqual([
        ["pr-fix", "cancelled"],
        ["dependabot-pr-merge", "succeeded"],
      ]);
      expect(history.runs[1]!.executions.map((e) => e.skill)).toEqual(["dependabot-pr-merge:assess"]);
    });
  });
}
