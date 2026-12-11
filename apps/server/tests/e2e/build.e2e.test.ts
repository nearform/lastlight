/**
 * Scenario b — the autonomous build cycle, with the `post_architect` approval
 * gate ON and a server restart while the run is parked at it.
 *
 *   issues.labeled `ready-for-agent` → router (autonomy stage) → build dispatch
 *   gate → build: context → guardrails → guardrails_gate (the harness runs the
 *   repo's real `node --test`) → architect → PAUSE (post_architect)
 *   → restartServer() → approve via the admin API → executor → reviewer
 *   (REQUEST_CHANGES) → fix → re-review (APPROVED) → pr → PR in FakeGitHub.
 *
 * Every agent does real git work in the sandbox checkout (edit/write tools +
 * `git commit` + `git push` to the bare remote the harness rewrote
 * `https://github.com/` onto), so the assertions read the remote's history,
 * not the scripts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { startHarness, type Harness } from "./harness.js";
import { issueLabeled } from "./payloads.js";
import { resolveRunBranch } from "#src/workflows/simple.js";
import { buildAssetIssueKey } from "#src/state/build-assets.js";

const ISSUE = {
  number: 12,
  title: "Add a multiply helper",
  body: "`src/math.js` only has `add`. Add `multiply(a, b)` next to it, exported the same way, with a test.",
  labels: [] as string[],
};

const FILES = {
  "package.json": JSON.stringify({ name: "widgets", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
  "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
  "test/math.test.js":
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\n\ntest("add", () => assert.equal(add(2, 3), 5));\n',
};

const BRANCH = resolveRunBranch({
  issueNumber: ISSUE.number,
  issueTitle: ISSUE.title,
  workflowName: "build",
  workflowId: "unused-with-an-issue-number",
}).branch;
const DIR = `.lastlight/${buildAssetIssueKey("build", ISSUE.number, "unused")}`;

/** One bash call that commits everything staged by `add` and pushes the branch. */
const commitAndPush = (add: string, message: string) => ({
  name: "bash",
  args: { command: `git add ${add} && git commit -q -m ${JSON.stringify(message)} && git push -q origin HEAD 2>&1; echo EXIT=$?` },
});

const usage = (input: number, output: number) => ({ input, output });

describe("e2e: build (post_architect gate, restart, fix cycle)", () => {
  let h: Harness;
  const scripts: ScriptHandle[] = [];

  beforeAll(async () => {
    h = await startHarness({
      scenario: "build",
      files: FILES,
      github: { issues: [ISSUE], existingLabels: ["ready-for-agent", "agent-building", "ready-for-human", "agent-blocked"] },
      config: {
        autonomy: {
          repos: ["acme/widgets"],
          // The architect gate is the one under test; the reviewer gate would
          // park the fix loop a second time.
          stages: { build: { gates: { post_architect: true, post_reviewer: false } } },
        },
      },
    });
    const repo = { owner: h.owner, repo: h.repo };

    scripts.push(
      registerScript("guardrails", [
        {
          toolCalls: [
            {
              name: "bash",
              args: {
                command: [
                  `mkdir -p ${DIR}`,
                  `printf '#!/usr/bin/env bash\\nset -euo pipefail\\nnode --test\\n' > .git/lastlight-gate.sh`,
                  `printf '# Guardrails report\\n\\n- install: none needed\\n- test: node --test\\n' > ${DIR}/guardrails-report.md`,
                  `printf 'current_phase: guardrails\\nguardrails_status: GATE_PENDING\\n' > ${DIR}/status.md`,
                  "node --test > /tmp/e2e-gate.log 2>&1; echo EXIT=$?",
                ].join(" && "),
              },
            },
          ],
          usage: usage(2000, 120),
        },
        {
          toolCalls: [commitAndPush(".lastlight", `docs: guardrails check for #${ISSUE.number}`)],
          usage: usage(2200, 40),
          expect: (ctx) => {
            if (!JSON.stringify(ctx.toolResults).includes("EXIT=0")) throw new Error("repo tests did not pass in guardrails");
          },
        },
        { text: "GATE_PENDING — node --test passes; gate script written.", usage: usage(2300, 30) },
      ]),
      registerScript("architect", [
        {
          toolCalls: [
            {
              name: "write",
              args: {
                path: `${DIR}/architect-plan.md`,
                content: [
                  "# Architect plan",
                  "",
                  "## Problem Statement",
                  "`src/math.js:1` exports only `add`.",
                  "",
                  "## Files to modify",
                  "- `src/math.js` — add `export function multiply(a, b)`.",
                  "- `test/math.test.js` — add a `multiply` test.",
                  "",
                  "## Commands",
                  "- test: `node --test`",
                  "",
                  "Estimated complexity: simple",
                  "",
                ].join("\n"),
              },
            },
          ],
          usage: usage(3000, 300),
        },
        { toolCalls: [commitAndPush(".lastlight", `docs: architect plan for #${ISSUE.number}`)], usage: usage(3300, 40) },
        { text: `Branch ${BRANCH}. Plan: add multiply() to src/math.js with a test.`, usage: usage(3400, 40) },
      ]),
      registerScript("executor", [
        {
          toolCalls: [
            {
              name: "edit",
              args: {
                path: "src/math.js",
                edits: [{ oldText: "  return a + b;\n}\n", newText: "  return a + b;\n}\n\nexport function multiply(a, b) {\n  return a * b;\n}\n" }],
              },
            },
            {
              name: "write",
              args: {
                path: "test/multiply.test.js",
                content:
                  'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { multiply } from "../src/math.js";\n\ntest("multiply", () => assert.equal(multiply(3, 4), 12));\n',
              },
            },
          ],
          usage: usage(4000, 400),
          expect: (ctx) => {
            if (!ctx.prompt.includes("You are the EXECUTOR")) throw new Error("executor script bound to the wrong prompt");
          },
        },
        {
          toolCalls: [
            {
              name: "bash",
              args: {
                command: `node --test > /tmp/e2e-gate.log 2>&1; echo EXIT=$? && printf '# Executor summary\\n\\nAdded multiply() + test. node --test: pass\\n' > ${DIR}/executor-summary.md`,
              },
            },
          ],
          usage: usage(4400, 80),
        },
        {
          toolCalls: [commitAndPush("-A", `feat: implement #${ISSUE.number}`)],
          usage: usage(4600, 40),
          expect: (ctx) => {
            if (!JSON.stringify(ctx.toolResults).includes("EXIT=0")) throw new Error("tests failed after the executor's edit");
          },
        },
        { text: "Changed src/math.js and test/multiply.test.js; node --test passes.", usage: usage(4700, 40) },
      ]),
      // Two sessions on one key, bound by prompt: the first review, then the
      // re-review the fix loop renders from prompts/re-reviewer.md.
      registerScript(
        "reviewer",
        [
          { toolCalls: [{ name: "bash", args: { command: "git diff main...HEAD --stat" } }], usage: usage(5000, 40) },
          {
            toolCalls: [
              {
                name: "write",
                args: {
                  path: `${DIR}/reviewer-verdict.md`,
                  content: `# Reviewer Verdict — Issue #${ISSUE.number}\n\nVERDICT: REQUEST_CHANGES\n\n## Summary\nmultiply() lacks a JSDoc comment matching add().\n\n## Issues\n### Important\n- Document multiply().\n`,
                },
              },
            ],
            usage: usage(5200, 200),
            expect: (ctx) => {
              if (!JSON.stringify(ctx.toolResults).includes("src/math.js")) throw new Error("reviewer diff did not show src/math.js");
            },
          },
          { toolCalls: [commitAndPush(".lastlight", `review: verdict for #${ISSUE.number}`)], usage: usage(5300, 40) },
          { text: "VERDICT: REQUEST_CHANGES\n\nmultiply() needs a doc comment.", usage: usage(5400, 40) },
        ],
        { match: "Independent verification" },
      ),
      registerScript(
        "reviewer",
        [
          { toolCalls: [{ name: "bash", args: { command: "git log --oneline -3 && git diff HEAD~1 -- src" } }], usage: usage(5500, 40) },
          {
            toolCalls: [
              {
                name: "bash",
                args: {
                  command: `printf '\\n## Re-review after Fix Cycle 1\\n\\nVERDICT: APPROVED\\n' >> ${DIR}/reviewer-verdict.md && git add .lastlight && git commit -q -m "review: re-review after fix cycle 1 for #${ISSUE.number}" && git push -q origin HEAD 2>&1; echo EXIT=$?`,
                },
              },
            ],
            usage: usage(5700, 80),
            expect: (ctx) => {
              if (!JSON.stringify(ctx.toolResults).includes("Multiply two numbers")) throw new Error("re-review did not see the fix");
            },
          },
          { text: "VERDICT: APPROVED\n\nThe doc comment was added.", usage: usage(5800, 30) },
        ],
        { match: "RE-REVIEW" },
      ),
      registerScript("fix", [
        {
          toolCalls: [
            {
              name: "edit",
              args: {
                path: "src/math.js",
                edits: [{ oldText: "export function multiply", newText: "/** Multiply two numbers. */\nexport function multiply" }],
              },
            },
          ],
          usage: usage(6000, 100),
          expect: (ctx) => {
            if (!ctx.prompt.includes("fix cycle 1")) throw new Error("fix script bound to the wrong prompt");
          },
        },
        {
          toolCalls: [
            {
              name: "bash",
              args: {
                command: `node --test > /tmp/e2e-gate.log 2>&1; echo EXIT=$? && printf '\\n## Fix Cycle 1\\n\\nDocumented multiply().\\n' >> ${DIR}/executor-summary.md`,
              },
            },
          ],
          usage: usage(6200, 60),
        },
        { toolCalls: [commitAndPush("-A", `fix: address review feedback for #${ISSUE.number} (cycle 1)`)], usage: usage(6300, 40) },
        { text: "Added the doc comment; node --test passes.", usage: usage(6400, 30) },
      ]),
      registerScript("pr", [
        {
          toolCalls: [
            {
              name: "github_create_pull_request",
              args: {
                ...repo,
                head: BRANCH,
                base: "main",
                title: `Add multiply helper (#${ISSUE.number})`,
                body: `Closes #${ISSUE.number}\n\n## Summary\n- add multiply()\n\n## Test results\nnode --test: pass\n`,
              },
            },
          ],
          usage: usage(7000, 200),
        },
        { text: "PR #1 https://github.com/acme/widgets/pull/1", usage: usage(7100, 20) },
      ]),
    );
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("parks at post_architect, survives a restart, resumes on admin approval and opens the PR", async () => {
    const res = await h.deliverWebhook("issues", issueLabeled({ owner: h.owner, repo: h.repo }, ISSUE, "ready-for-agent"));
    expect(res.status).toBe(202);

    const parked = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "build" && ["paused", "failed", "succeeded"].includes(r.status)),
      { label: "build to park at post_architect", timeoutMs: 180_000 },
    );
    expect(parked.status).toBe("paused");

    // The architect pushed its plan before the gate.
    expect(h.git(["ls-tree", "-r", "--name-only", BRANCH], h.remoteDir)).toContain(`${DIR}/architect-plan.md`);

    await h.restartServer();
    // Boot recovery leaves a paused run paused.
    expect((await h.db.runs.getRun(parked.id))?.status).toBe("paused");

    const pending = await h.admin.approvals();
    expect(pending.map((a) => a.gate)).toEqual(["post_architect"]);
    const answer = await h.admin.respond(pending[0]!.id, "approved");
    expect(answer.status).toBe("approved");

    const done = await h.waitForRun(
      (runs) => runs.find((r) => r.id === parked.id && ["failed", "succeeded"].includes(r.status)),
      { label: "build to finish after approval", timeoutMs: 240_000 },
    );
    expect(done.status).toBe("succeeded");
    for (const s of scripts) s.assertConsumed();

    // Real git work: the branch on the remote carries the implementation, the
    // fix and every phase's artifacts.
    const log = h.git(["log", "--format=%s", `main..${BRANCH}`], h.remoteDir);
    expect(log).toContain(`feat: implement #${ISSUE.number}`);
    expect(log).toContain(`fix: address review feedback for #${ISSUE.number} (cycle 1)`);
    expect(h.git(["show", `${BRANCH}:src/math.js`], h.remoteDir)).toContain("/** Multiply two numbers. */");

    const prs = h.github.pulls();
    expect(prs).toHaveLength(1);
    expect(prs[0]!.head.ref).toBe(BRANCH);
    expect(prs[0]!.body).toContain(`Closes #${ISSUE.number}`);

    const history = await h.recordHistory();
    const build = history.runs.find((r) => r.workflow === "build")!;
    expect(build.approvals).toEqual([{ gate: "post_architect", status: "approved" }]);
    expect(build.executions.map((e) => e.skill)).toEqual(
      expect.arrayContaining(["build:architect", "build:executor", "build:pr"]),
    );
  });
});
