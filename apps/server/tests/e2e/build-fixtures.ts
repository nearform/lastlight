/**
 * The `build` scenario's repo, issue and scripted turns, shared by
 * `build.e2e.test.ts` and the Slack button twin (`slack.e2e.test.ts`). Every
 * agent does real work in the sandbox checkout and publishes it with
 * `github_publish`, so the assertions read the remote's history.
 *
 * `fixCycle` (default on): the first review says REQUEST_CHANGES, then a fix
 * cycle and an APPROVED re-review. Off: the first review approves and the run
 * goes straight to the PR.
 */
import { registerScript, type ScriptHandle } from "agentic-pi/testing";
import { resolveRunBranch } from "#src/workflows/run-setup.js";
import { buildAssetIssueKey } from "#src/state/build-assets.js";
import { subjectVars } from "#src/workflows/subject-vars.js";



export const ISSUE = {
  number: 12,
  title: "Add a multiply helper",
  body: "`src/math.js` only has `add`. Add `multiply(a, b)` next to it, exported the same way, with a test.",
  labels: [] as string[],
};

export const FILES = {
  "package.json": JSON.stringify({ name: "widgets", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
  "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
  "test/math.test.js":
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\n\ntest("add", () => assert.equal(add(2, 3), 5));\n',
};

export const BRANCH = resolveRunBranch({
  target: { kind: "github", number: ISSUE.number },
  issueTitle: ISSUE.title,
  workflowName: "build",
  workflowId: "unused-with-an-issue-number",
}).branch;
export const DIR = `.lastlight/${buildAssetIssueKey("build", { kind: "github", number: ISSUE.number }, "unused")}`;

/**
 * What a build's scripted turns name: its build-assets dir, its branch, how
 * the commits refer to it, and the PR body's subject line. The issue by
 * default; a Jira ticket's through the same helpers the server uses.
 */
export interface BuildSubject {
  dir: string;
  branch: string;
  ref: string;
  link: string;
}

export const ISSUE_SUBJECT: BuildSubject = {
  dir: DIR,
  branch: BRANCH,
  ref: `#${ISSUE.number}`,
  link: subjectVars({ issueNumber: ISSUE.number }).subjectLink,
};

/** A Jira ticket's subject (`site` as its trigger id carries it, the PR body links it). */
export function ticketSubject(site: string, key: string, title: string): BuildSubject {
  const target = { kind: "jira" as const, site, key };
  return {
    dir: `.lastlight/${buildAssetIssueKey("build", target, "unused")}`,
    branch: resolveRunBranch({ target, issueTitle: title, workflowName: "build", workflowId: "unused-with-a-ticket" }).branch,
    ref: key,
    link: subjectVars({ ticket: { site, key } }).subjectLink,
  };
}

export const LABELS = ["ready-for-agent", "agent-building", "ready-for-human", "agent-blocked"];

export const usage = (input: number, output: number) => ({ input, output });

/**
 * The turn after a `github_publish` call: a refusal or error comes back as an
 * ordinary tool result the agent reads past, so check for it explicitly.
 */
export const published = (ctx: { toolResults: unknown[] }) => {
  const text = JSON.stringify(ctx.toolResults);
  if (!text.includes('\\"published\\": true') && !text.includes('\\"published\\":true')) {
    throw new Error(`github_publish did not publish: ${text.slice(0, 1500)}`);
  }
};

export function registerBuildScripts(
  h: { owner: string; repo: string },
  { fixCycle = true, subject = ISSUE_SUBJECT }: { fixCycle?: boolean; subject?: BuildSubject } = {},
): ScriptHandle[] {
  const repo = { owner: h.owner, repo: h.repo };
  /** Publish the working tree (or only `include`) to the checked-out branch. */
  const publish = (message: string, include?: string[]) => ({
    name: "github_publish",
    args: { ...repo, message, ...(include ? { include } : {}) },
  });

  return [
    registerScript("guardrails", [
      {
        toolCalls: [
          {
            name: "bash",
            args: {
              command: [
                `mkdir -p ${subject.dir}`,
                `printf '#!/usr/bin/env bash\\nset -euo pipefail\\nnode --test\\n' > .git/lastlight-gate.sh`,
                `printf '# Guardrails report\\n\\n- install: none needed\\n- test: node --test\\n' > ${subject.dir}/guardrails-report.md`,
                `printf 'current_phase: guardrails\\nguardrails_status: GATE_PENDING\\n' > ${subject.dir}/status.md`,
                "node --test > /tmp/e2e-gate.log 2>&1; echo EXIT=$?",
              ].join(" && "),
            },
          },
        ],
        usage: usage(2000, 120),
      },
      {
        toolCalls: [publish(`docs: guardrails check for ${subject.ref}`, [".lastlight"])],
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
              path: `${subject.dir}/architect-plan.md`,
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
      { toolCalls: [publish(`docs: architect plan for ${subject.ref}`, [".lastlight"])], usage: usage(3300, 40) },
      { text: `Branch ${subject.branch}. Plan: add multiply() to src/math.js with a test.`, usage: usage(3400, 40), expect: published },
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
              command: `node --test > /tmp/e2e-gate.log 2>&1; echo EXIT=$? && printf '# Executor summary\\n\\nAdded multiply() + test. node --test: pass\\n' > ${subject.dir}/executor-summary.md`,
            },
          },
        ],
        usage: usage(4400, 80),
      },
      {
        toolCalls: [publish(`feat: implement ${subject.ref}`)],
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
                path: `${subject.dir}/reviewer-verdict.md`,
                content: fixCycle
                ? `# Reviewer Verdict — Issue ${subject.ref}\n\nVERDICT: REQUEST_CHANGES\n\n## Summary\nmultiply() lacks a JSDoc comment matching add().\n\n## Issues\n### Important\n- Document multiply().\n`
                : `# Reviewer Verdict — Issue ${subject.ref}\n\nVERDICT: APPROVED\n\n## Summary\nmultiply() matches add().\n`,
              },
            },
          ],
          usage: usage(5200, 200),
          expect: (ctx) => {
            if (!JSON.stringify(ctx.toolResults).includes("src/math.js")) throw new Error("reviewer diff did not show src/math.js");
          },
        },
        { toolCalls: [publish(`review: verdict for ${subject.ref}`, [".lastlight"])], usage: usage(5300, 40) },
        {
          text: fixCycle ? "VERDICT: REQUEST_CHANGES\n\nmultiply() needs a doc comment." : "VERDICT: APPROVED\n\nmultiply() matches add().",
          usage: usage(5400, 40),
          expect: published,
        },
      ],
      { match: "Independent verification" },
    ),
    // The fix loop: the re-review and the fix cycle (only after REQUEST_CHANGES).
    ...(fixCycle
      ? [
      registerScript(
        "reviewer",
        [
          { toolCalls: [{ name: "bash", args: { command: "git log --oneline -3 && git diff HEAD~1 -- src" } }], usage: usage(5500, 40) },
          {
            toolCalls: [
              {
                name: "bash",
                args: {
                  command: `printf '\\n## Re-review after Fix Cycle 1\\n\\nVERDICT: APPROVED\\n' >> ${subject.dir}/reviewer-verdict.md`,
                },
              },
              publish(`review: re-review after fix cycle 1 for ${subject.ref}`, [".lastlight"]),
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
                command: `node --test > /tmp/e2e-gate.log 2>&1; echo EXIT=$? && printf '\\n## Fix Cycle 1\\n\\nDocumented multiply().\\n' >> ${subject.dir}/executor-summary.md`,
              },
            },
          ],
          usage: usage(6200, 60),
        },
        { toolCalls: [publish(`fix: address review feedback for ${subject.ref} (cycle 1)`)], usage: usage(6300, 40) },
        { text: "Added the doc comment; node --test passes.", usage: usage(6400, 30), expect: published },
      ]),
        ]
      : []),
    registerScript("pr", [
      {
        toolCalls: [
          {
            name: "github_create_pull_request",
            args: {
              ...repo,
              head: subject.branch,
              base: "main",
              title: `Add multiply helper (${subject.ref})`,
              body: `${subject.link}\n\n## Summary\n- add multiply()\n\n## Test results\nnode --test: pass\n`,
            },
          },
        ],
        usage: usage(7000, 200),
      },
      { text: "PR #1 https://github.com/acme/widgets/pull/1", usage: usage(7100, 20) },
    ]),
  ];
}
