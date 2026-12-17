/**
 * The fix family on the durable engine (#435 Phase 2, slice 11): `pr-fix` and
 * `dependabot-ci-fix`, dispatched cold through `/api/run`, so each crosses the
 * PR dispatch gate in `dispatchWorkflow`.
 *
 * `pr-fix`, on a red PR whose `multiply` adds:
 *  1. Another PR-scoped run (a paused `pr-review`) holds the PR's run lock:
 *     the dispatch is dropped, no run.
 *  2. Lock released, dispatched by `prNumber` alone as the failed-checks route
 *     sends it (the status checklist still lands on the PR, on the durable engine):
 *     `diagnose` reproduces the failure and writes a journal note; `fix`
 *     round 1 fixes the code, writes its push gate and publishes with
 *     `github_publish`, so `node --test` passes on the PR branch. The round reports `outcome=pushed`, so `until` ends the loop before the gate
 *     runs. The harvest drains the note and records the gate on the run row
 *     (`scratch.fixMarkers`), where the next dispatch reads them.
 *
 * `dependabot-ci-fix`, on a `dependabot/…` branch that is `behind` (#442):
 * `diagnose` is skipped (merge-blocked, not red); the fix round asks the bot
 * to rebase instead of pushing, writes a no-op gate and reports `no-change`;
 * the gate exits 0, the loop completes, and the success note says no fix was
 * pushed. Nothing lands on the bot's branch.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { definition as prFixDefinition } from "#src/workflows/durable/workflows/pr-fix.js";
import { definition as ciFixDefinition } from "#src/workflows/durable/workflows/dependabot-ci-fix.js";
import { readHarvestedMarkers } from "#src/engine/fix-harvest.js";
import { startHarness, type Harness } from "./harness.js";
import { twins } from "./twins.js";
import { published, usage } from "./build-fixtures.js";

const FILES = {
  "package.json": JSON.stringify({ name: "widgets", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
  "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
  "test/math.test.js":
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\n\ntest("add", () => assert.equal(add(2, 3), 5));\n',
};
const MULTIPLY_TEST =
  'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { multiply } from "../src/math.js";\n\ntest("multiply", () => assert.equal(multiply(2, 3), 6));\n';
const MULTIPLY_BUGGY = FILES["src/math.js"] + "\nexport function multiply(a, b) {\n  return a + b;\n}\n";
const MULTIPLY_FIXED = FILES["src/math.js"] + "\nexport function multiply(a, b) {\n  return a * b;\n}\n";

/** Dispatch through `/api/run` and wait for the PR gate's decision (fire-and-forget; a drop writes nothing). */
async function dispatchAndDecide(h: Harness, workflow: string, context: Record<string, unknown>): Promise<"run" | "skip"> {
  const before = h.prDispatches.length;
  await h.admin.run(workflow, { repo: h.fullName, ...context });
  const deadline = Date.now() + 10_000;
  while (h.prDispatches.length === before) {
    if (Date.now() > deadline) throw new Error("the dispatch never reached the PR gate");
    await new Promise((r) => setTimeout(r, 25));
  }
  return h.prDispatches[before]!.decision;
}

const finished = (name: string) => (runs: Awaited<ReturnType<Harness["runs"]>>) =>
  runs.find((r) => r.workflowName === name && ["succeeded", "failed"].includes(r.status));

// ── pr-fix ──────────────────────────────────────────────────────────────────

const PR = 8;
const HEAD = "feature/multiply";
const TITLE = "Add a multiply helper";
const NOTE = "finding: multiply() adds its arguments; the new test expects a product";

for (const twin of twins("pr-fix", prFixDefinition)) {
  describe(`e2e: pr-fix (${twin.engine})`, () => {
    let h: Harness;
    let scripts: ScriptHandle[];
    let head = "";
    const lockId = randomUUID();

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        files: FILES,
        models: { diagnose: "diagnose", "pr-fix": "fix" },
        github: {
          pulls: [
            { number: PR, title: TITLE, body: "Adds `multiply(a, b)`.", base_ref: "main", head_ref: HEAD, head_repo: "acme/widgets", base_commit: "0000000", head_commit: "0000000", user: "contributor" },
          ],
        },
      });
      const base = h.mainSha();
      head = h.pushCommit(HEAD, { "src/math.js": MULTIPLY_BUGGY, "test/multiply.test.js": MULTIPLY_TEST }, "feat: multiply");
      h.setPullRef(PR, head);
      h.github.setHead(PR, head);
      h.github.setPullFiles(PR, h.diffFiles(base, head));
      const repo = { owner: h.owner, repo: h.repo };
      scripts = [
        registerScript("diagnose", [
          {
            toolCalls: [
              { name: "bash", args: { command: `node --test > /tmp/e2e-diagnose.log 2>&1; echo EXIT=$?; printf '%s\\n' '${NOTE}' >> .git/lastlight-notes` } },
            ],
            usage: usage(3000, 80),
            expect: (ctx) => {
              if (!ctx.prompt.includes(`#${PR}`)) throw new Error("diagnose prompt lacks the PR");
            },
          },
          {
            text: `multiply() returns a + b.\nDIAGNOSIS_COMPLETE: pr=${PR} attempt=1 class=reproducible cause=multiply adds instead of multiplying ci_vs_local=none unreproducible=none`,
            usage: usage(3200, 60),
          },
        ]),
        registerScript("fix", [
          {
            toolCalls: [
              { name: "write", args: { path: "src/math.js", content: MULTIPLY_FIXED } },
              {
                name: "bash",
                args: { command: "printf '#!/usr/bin/env bash\\nset -euo pipefail\\nnode --test\\n' > .git/lastlight-verify.sh && bash .git/lastlight-verify.sh > /tmp/e2e-fix.log 2>&1; echo EXIT=$?" },
              },
            ],
            usage: usage(4000, 150),
            expect: (ctx) => {
              if (!ctx.prompt.includes("multiply adds instead of multiplying")) throw new Error("the fix prompt lacks the diagnosis");
            },
          },
          {
            toolCalls: [{ name: "github_publish", args: { ...repo, message: "fix: multiply returns the product" } }],
            usage: usage(4200, 40),
            expect: (ctx) => {
              if (!JSON.stringify(ctx.toolResults).includes("EXIT=0")) throw new Error("the gate did not pass locally");
            },
          },
          {
            text: `Fixed and pushed.\nCI_FIX_COMPLETE: pr=${PR} attempt=1 outcome=pushed tried=multiply now returns a * b gate=green`,
            usage: usage(4300, 40),
            expect: published,
          },
        ]),
      ];
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("queues a dispatch while another PR-scoped run holds the PR's lock (#435 Phase 6, 2f)", async () => {
      await h.db.runs.createRun({
        id: lockId,
        workflowName: "pr-review",
        triggerId: `${h.fullName}#${PR}`,
        owner: h.owner,
        repo: h.repo,
        issueNumber: PR,
        currentPhase: "review",
        status: "paused",
        context: {},
        startedAt: new Date().toISOString(),
      });
      // Different work from the paused review: it waits for the PR rather
      // than being dropped, and admission holds it while the review is paused.
      expect(await dispatchAndDecide(h, "pr-fix", { prNumber: PR })).toBe("run");
      const waiting = await h.waitForRun((runs) => runs.find((r) => r.workflowName === "pr-fix"), {
        label: "the pr-fix row",
      });
      expect(waiting.status).toBe("queued");
      expect(waiting.context?.queuedBehind).toEqual({ workflow: "pr-review", runId: lockId });
      // A second dispatch of the same work is a duplicate of the waiter.
      expect(await dispatchAndDecide(h, "pr-fix", { prNumber: PR })).toBe("skip");
      expect((await h.runs()).filter((r) => r.workflowName === "pr-fix")).toHaveLength(1);
    });

    it("diagnoses, fixes and pushes in round 1: the PR branch goes green, the journal note recorded", async () => {
      // The review lets go of the PR; the waiting fix is admitted.
      await h.db.runs.finishRun(lockId, "cancelled");
      const run = await h.waitForRun(finished("pr-fix"), { label: "pr-fix to finish", timeoutMs: 180_000 });
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      for (const s of scripts) s.assertConsumed();

      // The commit landed on the PR branch, built by GitHub (github_publish), and its tests pass.
      const tip = h.git(["--git-dir", h.remoteDir, "rev-parse", `refs/heads/${HEAD}`]);
      expect(tip).not.toBe(head);
      expect(h.git(["--git-dir", h.remoteDir, "log", "-1", "--format=%s", tip])).toBe("fix: multiply returns the product");
      expect(h.git(["--git-dir", h.remoteDir, "show", `${tip}:src/math.js`])).toContain("return a * b;");

      // Dispatched by `prNumber` alone, as the failed-checks route sends it: the
      // checklist still lands on the PR (a PR is its own issue number).
      const checklist = h.github.commentsOn(PR);
      expect(checklist).toHaveLength(1);
      expect(checklist[0]).toContain("### 🤖 pr-fix for #8");
      expect(checklist[0]).toContain("- ✅ **Fix** — **Fix pushed** to `feature/multiply`.");

      // The harvest: markers, the drained journal note and the push gate, on the row.
      const markers = readHarvestedMarkers(run)!;
      expect(markers.diagnosis?.class).toBe("reproducible");
      expect(markers.fix?.outcome).toBe("pushed");
      expect(markers.notes.map((n) => [n.kind, n.text, n.phase])).toEqual([
        ["finding", "multiply() adds its arguments; the new test expects a product", "diagnose"],
      ]);
      expect(markers.verifyScript).toContain("node --test");

      const history = await h.recordHistory();
      expect(history.runs.map((r) => [r.workflow, r.status])).toEqual([
        ["pr-review", "cancelled"],
        ["pr-fix", "succeeded"],
      ]);
      // `until` matched: no push-gate check row.
      expect(history.runs[1]!.executions.map((e) => e.skill)).toEqual(["pr-fix:diagnose", "pr-fix:fix_iter_1"]);
    });
  });
}

// ── dependabot-ci-fix on a bot-owned branch (#442) ──────────────────────────

const BOT_PR = 9;
const BOT_HEAD = "dependabot/npm_and_yarn/lodash-4.17.21";

for (const twin of twins("dependabot-ci-fix", ciFixDefinition)) {
  describe(`e2e: dependabot-ci-fix on a bot-owned branch (${twin.engine})`, () => {
    let h: Harness;
    let script: ScriptHandle;
    let head = "";

    beforeAll(async () => {
      h = await startHarness({
        ...twin.options,
        files: FILES,
        models: { "pr-fix": "ci-fix" },
        github: {
          pulls: [
            {
              number: BOT_PR,
              title: "Bump lodash from 4.17.20 to 4.17.21",
              body: "Bumps lodash.",
              base_ref: "main",
              head_ref: BOT_HEAD,
              head_repo: "acme/widgets",
              base_commit: "0000000",
              head_commit: "0000000",
              user: "dependabot[bot]",
            },
          ],
        },
      });
      const base = h.mainSha();
      const pkg = JSON.parse(FILES["package.json"]) as Record<string, unknown>;
      head = h.pushCommit(BOT_HEAD, { "package.json": JSON.stringify({ ...pkg, dependencies: { lodash: "4.17.21" } }, null, 2) + "\n" }, "Bump lodash");
      h.setPullRef(BOT_PR, head);
      h.github.setHead(BOT_PR, head);
      h.github.setPullFiles(BOT_PR, h.diffFiles(base, head));
      script = registerScript("ci-fix", [
        {
          toolCalls: [
            { name: "bash", args: { command: "printf 'exit 0\\n' > .git/lastlight-verify.sh" } },
            { name: "github_add_issue_comment", args: { owner: h.owner, repo: h.repo, issue_number: BOT_PR, body: "@dependabot rebase" } },
          ],
          usage: usage(3000, 60),
          expect: (ctx) => {
            if (!ctx.prompt.includes(BOT_HEAD)) throw new Error("the fix prompt lacks the bot's branch");
          },
        },
        {
          text: `Asked Dependabot to rebase.\nCI_FIX_COMPLETE: pr=${BOT_PR} attempt=1 outcome=no-change tried=asked dependabot to rebase gate=green`,
          usage: usage(3100, 40),
        },
      ]);
    });

    afterAll(async () => {
      clearScripts();
      await h?.stop();
    });

    it("skips diagnose, drives the bot instead of pushing, and says no fix was pushed", async () => {
      expect(await dispatchAndDecide(h, "dependabot-ci-fix", { prNumber: BOT_PR, reason: "behind" })).toBe("run");
      const run = await h.waitForRun(finished("dependabot-ci-fix"), { label: "dependabot-ci-fix to finish", timeoutMs: 180_000 });
      expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
      expect(run.engine ?? "yaml").toBe(twin.engine);
      script.assertConsumed();

      // Nothing landed on the bot's branch; the bot was asked to rebase.
      expect(h.git(["--git-dir", h.remoteDir, "rev-parse", `refs/heads/${BOT_HEAD}`])).toBe(head);
      const comments = h.github.commentsOn(BOT_PR);
      expect(comments).toContain("@dependabot rebase");
      expect(comments.join("\n")).toContain(`**No fix pushed** — \`${BOT_HEAD}\` is owned by its dependency-update bot`);
      expect(comments.join("\n")).not.toContain("**Fix pushed**");

      const history = await h.recordHistory();
      const [fix] = history.runs;
      // `no-change` misses `until`, so the gate ran, and passed.
      expect(fix!.executions.map((e) => [e.skill, e.success])).toEqual([
        ["dependabot-ci-fix:fix_iter_1", true],
        ["dependabot-ci-fix:fix_iter_1_check", true],
      ]);
      expect(fix!.skipped).toContain("dependabot-ci-fix:diagnose");
    });
  });
}
