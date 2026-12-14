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
 * Twinned (#435 Phase 2): the same webhook and scripts once on the YAML
 * engine and once on the durable `build` port. The restart also edits the
 * autonomy stage's gates (`post_reviewer` on): the run's gates were frozen
 * at dispatch, so neither engine parks again at the review. While the run is
 * parked, the label is re-delivered: the build gate finds the live row (the
 * durable one too) and skips it as `run-in-flight`.
 *
 * A second scenario, `build-blocked`: guardrails says BLOCKED, the run stops
 * there with every later step skipped.
 *
 * Every agent does real work in the sandbox checkout (edit/write tools) and
 * publishes it the way production does, with `github_publish`: FakeGitHub
 * builds each commit in the bare remote the harness rewrote
 * `https://github.com/` onto, and the tool fetches it back. So the assertions
 * read the remote's history, not the scripts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import { BOT_NAME, startHarness, type Harness } from "./harness.js";
import { issueLabeled } from "./payloads.js";
import { resolveRunBranch } from "#src/workflows/simple.js";
import { buildAssetIssueKey } from "#src/state/build-assets.js";
import { definition, GUARDRAILS_BLOCKED } from "#src/workflows/durable/workflows/build.js";
import { expectTwinHistories, twins } from "./twins.js";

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

const usage = (input: number, output: number) => ({ input, output });

/**
 * The turn after a `github_publish` call: a refusal or error comes back as an
 * ordinary tool result the agent reads past, so check for it explicitly.
 */
const published = (ctx: { toolResults: unknown[] }) => {
  const text = JSON.stringify(ctx.toolResults);
  if (!text.includes('\\"published\\": true') && !text.includes('\\"published\\":true')) {
    throw new Error(`github_publish did not publish: ${text.slice(0, 1500)}`);
  }
};

/** Each engine's final checklist comment (run id normalised), compared once both have run. */
const checklistComment: Partial<Record<string, string>> = {};

const LABELS = ["ready-for-agent", "agent-building", "ready-for-human", "agent-blocked"];
/** The architect gate is the one under test; the reviewer gate would park the fix loop a second time. */
const AUTONOMY = { repos: ["acme/widgets"], stages: { build: { gates: { post_architect: true, post_reviewer: false } } } };

for (const twin of twins("build", definition)) {
describe(`e2e: build (${twin.engine}: post_architect gate, restart, fix cycle)`, () => {
  let h: Harness;
  const scripts: ScriptHandle[] = [];

  beforeAll(async () => {
    h = await startHarness({
      ...twin.options,
      files: FILES,
      github: { issues: [ISSUE], existingLabels: LABELS },
      config: { ...twin.options.config, autonomy: AUTONOMY },
    });
    const repo = { owner: h.owner, repo: h.repo };
    /** Publish the working tree (or only `include`) to the checked-out branch. */
    const publish = (message: string, include?: string[]) => ({
      name: "github_publish",
      args: { ...repo, message, ...(include ? { include } : {}) },
    });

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
          toolCalls: [publish(`docs: guardrails check for #${ISSUE.number}`, [".lastlight"])],
          usage: usage(2200, 40),
          expect: (ctx) => {
            if (!JSON.stringify(ctx.toolResults).includes("EXIT=0")) throw new Error("repo tests did not pass in guardrails");
          },
        },
        { text: "GATE_PENDING — node --test passes; gate script written.", usage: usage(2300, 30), expect: published },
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
        { toolCalls: [publish(`docs: architect plan for #${ISSUE.number}`, [".lastlight"])], usage: usage(3300, 40) },
        { text: `Branch ${BRANCH}. Plan: add multiply() to src/math.js with a test.`, usage: usage(3400, 40), expect: published },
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
          toolCalls: [publish(`feat: implement #${ISSUE.number}`)],
          usage: usage(4600, 40),
          expect: (ctx) => {
            if (!JSON.stringify(ctx.toolResults).includes("EXIT=0")) throw new Error("tests failed after the executor's edit");
          },
        },
        { text: "Changed src/math.js and test/multiply.test.js; node --test passes.", usage: usage(4700, 40), expect: published },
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
          { toolCalls: [publish(`review: verdict for #${ISSUE.number}`, [".lastlight"])], usage: usage(5300, 40) },
          { text: "VERDICT: REQUEST_CHANGES\n\nmultiply() needs a doc comment.", usage: usage(5400, 40), expect: published },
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
                  command: `printf '\\n## Re-review after Fix Cycle 1\\n\\nVERDICT: APPROVED\\n' >> ${DIR}/reviewer-verdict.md`,
                },
              },
              publish(`review: re-review after fix cycle 1 for #${ISSUE.number}`, [".lastlight"]),
            ],
            usage: usage(5700, 80),
            expect: (ctx) => {
              if (!JSON.stringify(ctx.toolResults).includes("Multiply two numbers")) throw new Error("re-review did not see the fix");
            },
          },
          { text: "VERDICT: APPROVED\n\nThe doc comment was added.", usage: usage(5800, 30), expect: published },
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
        { toolCalls: [publish(`fix: address review feedback for #${ISSUE.number} (cycle 1)`)], usage: usage(6300, 40) },
        { text: "Added the doc comment; node --test passes.", usage: usage(6400, 30), expect: published },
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
    // Before the status: a failed scripted turn is what explains a failed run.
    expect(scripts.flatMap((s) => s.failures.map((f) => f.message))).toEqual([]);
    expect(parked.status, JSON.stringify({ error: parked.context?.error, phase: parked.currentPhase })).toBe("paused");
    expect(parked.engine ?? "yaml").toBe(twin.engine);
    // The build gate's marks, on the row of both engines.
    expect(parked.context).toMatchObject({ _stage: "build", _autonomous: true, _autonomyGates: AUTONOMY.stages.build.gates });

    // The architect pushed its plan before the gate.
    expect(h.git(["ls-tree", "-r", "--name-only", BRANCH], h.remoteDir)).toContain(`${DIR}/architect-plan.md`);

    // A re-delivered label meets the live row: the build gate skips it.
    const gatesBefore = h.issueGates.length;
    await h.deliverWebhook("issues", issueLabeled({ owner: h.owner, repo: h.repo }, ISSUE, "ready-for-agent"));
    await h.waitForRun((runs) => (h.issueGates.length > gatesBefore ? runs[0] : undefined), { label: "the re-delivered label to cross the build gate" });
    expect(h.issueGates.at(-1)).toMatchObject({ decision: "skip", reason: expect.stringMatching(/^run-in-flight/) });

    // Config now gates the reviewer too; the parked run's gates are frozen.
    await h.restartServer({ config: { autonomy: { stages: { build: { gates: { post_reviewer: true } } } } } });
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
    // The checklist's last edit (the PR link on the PR row) can land just after
    // the row flips: wait for it before reading the comment.
    await h.waitForRun(
      (runs) => (h.github.commentsOn(ISSUE.number)[0]?.includes("[PR #1]") ? runs[0] : undefined),
      { label: "the checklist's PR link" },
    );
    checklistComment[twin.engine] = h.github.commentsOn(ISSUE.number)[0]!.replace(/run=[0-9a-f-]+/g, "run=<id>");

    // Real git work: the branch on the remote carries the implementation, the
    // fix and every phase's artifacts, each one a commit GitHub built through
    // `github_publish` (committer GitHub, author the App) — none pushed by git.
    const log = h.git(["log", "--reverse", "--format=%s|%an|%cn", `main..${BRANCH}`], h.remoteDir).split("\n");
    const by = `|${BOT_NAME}[bot]|GitHub`;
    expect(log).toEqual([
      `docs: guardrails check for #${ISSUE.number}${by}`,
      `docs: architect plan for #${ISSUE.number}${by}`,
      `feat: implement #${ISSUE.number}${by}`,
      `review: verdict for #${ISSUE.number}${by}`,
      `fix: address review feedback for #${ISSUE.number} (cycle 1)${by}`,
      `review: re-review after fix cycle 1 for #${ISSUE.number}${by}`,
    ]);
    expect(h.git(["show", `${BRANCH}:src/math.js`], h.remoteDir)).toContain("/** Multiply two numbers. */");

    const prs = h.github.pulls();
    expect(prs).toHaveLength(1);
    expect(prs[0]!.head.ref).toBe(BRANCH);
    expect(prs[0]!.body).toContain(`Closes #${ISSUE.number}`);

    const history = await h.recordHistory();
    expect(history.runs.filter((r) => r.workflow === "build")).toHaveLength(1);
    const build = history.runs.find((r) => r.workflow === "build")!;
    expect(build.approvals).toEqual([{ gate: "post_architect", status: "approved" }]);
    expect(build.executions.map((e) => e.skill)).toEqual(
      expect.arrayContaining(["build:architect", "build:executor", "build:pr"]),
    );
  }, 600_000);
});

describe(`e2e: build-blocked (${twin.engine}: guardrails BLOCKED)`, () => {
  let h: Harness;
  let script: ScriptHandle;

  beforeAll(async () => {
    h = await startHarness({
      scenario: `build-blocked${twin.engine === "durable" ? "-durable" : ""}`,
      ...(twin.engine === "durable" ? { durableWorkflows: [definition] } : {}),
      files: FILES,
      github: { issues: [ISSUE], existingLabels: LABELS },
      config: { ...twin.options.config, autonomy: AUTONOMY },
    });
    script = registerScript("guardrails", [{ text: "No test runner configured.\nBLOCKED", usage: usage(1000, 20) }]);
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
  });

  it("stops at guardrails: the step blocked, its row failed, every later step skipped, no other turn", async () => {
    await h.deliverWebhook("issues", issueLabeled({ owner: h.owner, repo: h.repo }, ISSUE, "ready-for-agent"));
    const done = await h.waitForRun(
      (runs) => runs.find((r) => r.workflowName === "build" && ["failed", "succeeded"].includes(r.status)),
      { label: "build to stop at guardrails", timeoutMs: 120_000 },
    );
    expect(done.status).toBe("failed");
    expect(done.engine ?? "yaml").toBe(twin.engine);
    script.assertConsumed();
    // The run row turns `failed` the moment the rule fires; the scheduler then
    // records the cascade (each later step skipped) and the stage observer
    // moves the label. Wait for both before reading the history.
    const skippedRows = (body = "") => body.split("\n").filter((l) => l.startsWith("- ➖")).length;
    await h.waitForRun(
      (runs) =>
        skippedRows(h.github.commentsOn(ISSUE.number)[0]) === 5 &&
        h.github.calls.some((c) => c.method === "DELETE" && c.path.endsWith("/labels/agent-building"))
          ? runs[0]
          : undefined,
      { label: "the BLOCKED cascade and the label move" },
    );
    const checklist = h.github.commentsOn(ISSUE.number)[0]!;
    expect(checklist).toContain(GUARDRAILS_BLOCKED.message);
    const history = await h.recordHistory();
    expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual(["build:guardrails"]);
  }, 240_000);
});
}

describe("e2e: build twins", () => {
  // `phase_0` is the YAML's `type: context` marker: a ledger row with no step.
  // The YAML resume re-walks the phases already done: repeats every ledger
  // reader folds last-wins. A YAML row is finished more than once, and the
  // stage observer re-asserts the same label move each time.
  const fold = { foldRepeatedPhases: true, foldRepeatedLabelMoves: true };
  it("record the same history on both engines", () => expectTwinHistories("build", ["phase_0"], fold));
  it("leave the same checklist comment on both engines (bar the YAML resume's re-walk of the steps before the gate)", () => {
    const yaml = checklistComment.yaml!;
    const durable = checklistComment.durable!;
    expect(durable).toBeDefined();
    // The fix and re-review rows the loop inserts, above PR, on both.
    for (const c of [yaml, durable]) {
      expect(c).toMatch(/\*\*Reviewer\*\*[^\n]*\n- [^\n]*\*\*Fix \(cycle 1\)\*\*[^\n]*\n- [^\n]*\*\*Reviewer \(cycle 2\)\*\*[^\n]*\n- [^\n]*\*\*PR\*\*/);
    }
    // The YAML resume rebuilds the checklist and re-walks the steps before the
    // gate, dedup-skipping each: `guardrails` (no `on_skipped_done`) loses its
    // detail and `guardrails_gate` shows its `on_skipped_done`. A durable run
    // replays and never walks them again, so both keep their own lines.
    const line = (c: string, label: string) => c.split("\n").find((l) => l.includes(`**${label}**`))!;
    expect(line(yaml, "Guardrails · setup")).toBe("- ✅ **Guardrails · setup**");
    expect(line(durable, "Guardrails · setup")).toContain("— Setup verified");
    expect(line(yaml, "Guardrails · full test suite")).toContain("— already verified");
    expect(line(durable, "Guardrails · full test suite")).toContain("— READY — full test suite passed");
    const rest = (c: string) =>
      c.replace(line(c, "Guardrails · setup"), "<guardrails>").replace(line(c, "Guardrails · full test suite"), "<gate>");
    expect(rest(durable)).toBe(rest(yaml));
  });
  it("record the same BLOCKED history on both engines", () => expectTwinHistories("build-blocked", ["phase_0"], fold));
});
