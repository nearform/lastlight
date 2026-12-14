/**
 * `verify` (against an issue) and `qa-test` (against a PR) on both engines
 * (#435 Phase 2), dispatched from `/api/run`. The e2e backend is `none`, so the
 * browser phase (`requires_sandbox: docker`) is skipped on both. `synthesize`
 * still runs (`none_failed_min_one_success`: a skipped dep beside a succeeded
 * one passes), on the text report alone. So a text turn and a synth turn run,
 * the run succeeds, and the one checklist comment, edited in place, shows the
 * browser skip note and carries the synthesis as its footer.
 *
 * The `qa-test` scenario crosses `preparePrDispatch` with
 * `prepopulate_pr_head_ref`: the scripted turn checks the prompt names the PR
 * head branch as `{{branch}}`, and the commit only that branch has is in the
 * checkout.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearScripts, registerScript, type ScriptHandle } from "agentic-pi/testing";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import * as verify from "#src/workflows/durable/workflows/verify.js";
import * as qaTest from "#src/workflows/durable/workflows/qa-test.js";
import { startHarness, type Harness } from "./harness.js";
import { expectTwinHistories, twins } from "./twins.js";

const COMMENT = "confirm the limiter blocks at 100 req/s";
const REPORT = "INCONCLUSIVE: the limiter blocks at request 101 in the text run. {{x}}";
const SYNTH = "**CONFIRMED** — the limiter blocks at request 101. {{y}}";

interface Scenario {
  workflow: string;
  definition: WorkflowDefinition;
  /** The text phase (the first of the two turns that run). */
  text: string;
  browser: string;
  skippedNote: string;
  /** An issue, or a PR whose head branch is pushed to the remote. */
  subject: { kind: "issue" | "pr"; number: number; title: string };
}

const SCENARIOS: Scenario[] = [
  {
    workflow: "verify",
    definition: verify.definition,
    text: "verify",
    browser: "verify_browser",
    skippedNote: verify.BROWSER_MESSAGES.onSkippedDone!,
    subject: { kind: "issue", number: 21, title: "Add rate limiter" },
  },
  {
    workflow: "qa-test",
    definition: qaTest.definition,
    text: "qa_test",
    browser: "qa_browser",
    skippedNote: qaTest.BROWSER_MESSAGES.onSkippedDone!,
    subject: { kind: "pr", number: 22, title: "Signup v2" },
  },
];
const PR_HEAD = "feat/signup-v2";

for (const s of SCENARIOS) {
  /** Each engine's final checklist comment, compared once both have run. */
  const checklistComment: Partial<Record<string, string>> = {};
  const n = s.subject.number;

  for (const twin of twins(s.workflow, s.definition)) {
    describe(`e2e: ${s.workflow} (${twin.engine})`, () => {
      let h: Harness;
      let script: ScriptHandle;

      beforeAll(async () => {
        h = await startHarness({
          ...twin.options,
          models: { [s.workflow]: s.workflow },
          github:
            s.subject.kind === "issue"
              ? { issues: [{ number: n, title: s.subject.title, body: "Block at 100 req/s." }] }
              : {
                  pulls: [
                    {
                      number: n,
                      title: s.subject.title,
                      body: "The new signup flow.",
                      base_ref: "main",
                      head_ref: PR_HEAD,
                      base_commit: "0000000",
                      head_commit: "0000000",
                      user: "contributor",
                    },
                  ],
                },
        });
        if (s.subject.kind === "pr") {
          const head = h.pushCommit(PR_HEAD, { "src/signup.js": "export const signup = () => true;\n" }, "feat: signup v2");
          h.setPullRef(n, head);
          h.github.setHead(n, head);
        }
        const checkPrompt = (prompt: string) => {
          const wants = [COMMENT, s.subject.title];
          if (s.subject.kind === "pr") wants.push(PR_HEAD);
          for (const want of wants) {
            if (!prompt.includes(want)) throw new Error(`prompt is missing ${JSON.stringify(want)}`);
          }
        };
        const report = { text: REPORT, usage: { input: 2500, output: 60 } };
        // The synth turn sees the text report verbatim and no browser section.
        const synth = {
          text: SYNTH,
          usage: { input: 1200, output: 40 },
          expect: (ctx: { prompt: string }) => {
            if (!ctx.prompt.includes(REPORT)) throw new Error("the synth prompt is missing the text report");
            if (ctx.prompt.includes("Browser-QA report")) throw new Error("the synth prompt has a browser section");
          },
        };
        script = registerScript(
          s.workflow,
          s.subject.kind === "issue"
            ? [{ ...report, expect: (ctx) => checkPrompt(ctx.prompt) }]
            : [
                // The checkout is the PR head: the commit only that branch has is there.
                {
                  toolCalls: [{ name: "bash", args: { command: "git rev-parse --abbrev-ref HEAD; test -f src/signup.js && echo HAS_PR_COMMIT" } }],
                  usage: { input: 2400, output: 30 },
                  expect: (ctx) => checkPrompt(ctx.prompt),
                },
                {
                  ...report,
                  expect: (ctx) => {
                    const out = JSON.stringify(ctx.toolResults);
                    if (!out.includes("HAS_PR_COMMIT") || !out.includes(PR_HEAD)) throw new Error(`the checkout is not the PR head: ${out}`);
                  },
                },
              ],
        );
        // A second session on the same key: the synth turn is its own agent run.
        registerScript(s.workflow, [synth]);
      });

      afterAll(async () => {
        clearScripts();
        await h?.stop();
      });

      it("runs the text turn, skips the browser pass, synthesizes, and edits one checklist comment whose footer is the synthesis", async () => {
        // As the router's `@bot verify|qa-test` route sends it: a PR comment
        // carries the number as both `issueNumber` and `prNumber`.
        await h.admin.run(s.workflow, {
          repo: h.fullName,
          issueNumber: n,
          ...(s.subject.kind === "pr" ? { prNumber: n } : {}),
          title: s.subject.title,
          commentBody: COMMENT,
        });
        const run = await h.waitForRun(
          (runs) => runs.find((r) => r.workflowName === s.workflow && ["succeeded", "failed"].includes(r.status)),
          { label: `${s.workflow} to finish` },
        );
        expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
        expect(run.engine ?? "yaml").toBe(twin.engine);
        script.assertConsumed();
        // The checklist's last edit (the synthesis footer) can land just after
        // the row flips: wait for it before reading the comment.
        await h.waitForRun((runs) => (h.github.commentsOn(n)[0]?.includes(SYNTH) ? runs[0] : undefined), {
          label: "the checklist's synthesis footer",
        });

        const comments = h.github.commentsOn(n);
        expect(comments).toHaveLength(1);
        expect(comments[0]).toContain(s.skippedNote);
        // The footer is the synthesis (literal `{{y}}`); the text report itself is not posted.
        expect(comments[0]).toContain(SYNTH);
        expect(comments[0]).not.toContain(REPORT);
        checklistComment[twin.engine] = comments[0]!.replace(/run=[0-9a-f-]+/, "run=<id>");
        const posts = h.github.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/issues/${n}/comments`));
        const edits = h.github.calls.filter((c) => c.method === "PATCH" && /\/issues\/comments\/\d+$/.test(c.path));
        expect(posts).toHaveLength(1);
        expect(edits.length).toBeGreaterThan(0);

        const history = await h.recordHistory();
        expect(history.runs[0]!.executions.map((e) => e.skill)).toEqual([`${s.workflow}:${s.text}`, `${s.workflow}:synthesize`]);
        expect(history.runs[0]!.skipped).toEqual([`${s.workflow}:${s.browser}`]);
      });
    });
  }

  describe(`e2e: ${s.workflow} twins`, () => {
    // `phase_0` is the YAML's `type: context` marker: a ledger row with no step.
    it("record the same history on both engines", () => expectTwinHistories(s.workflow, ["phase_0"]));

    it("leave the same checklist comment on both engines", () => {
      expect(checklistComment.durable).toBeDefined();
      expect(checklistComment.durable).toBe(checklistComment.yaml);
    });
  });
}
