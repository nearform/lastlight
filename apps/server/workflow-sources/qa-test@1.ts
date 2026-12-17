/**
 * `qa-test` on the durable engine (#435 Phase 2): the `verify` port's shape
 * (`lib/text-browser-synth.ts`, whose header has the skip and failure
 * semantics), three steps:
 * - `qa_test`: the text QA flow (`prompts/qa-test.md`, skills `qa-test`,
 *   `building`), output `qaResult`.
 * - `qa_browser`: the browser pass (`prompts/qa-browser.md`, skills
 *   `qa-test`, `building`, `browser-qa`) in the QA image, docker only, output
 *   `qaBrowserResult`.
 * - `synthesize`: one report from both (`prompts/qa-synth.md`), output
 *   `synthesisResult` = the final message, the checklist's footer. It still
 *   runs when the browser pass is skipped, on the text report alone
 *   (`qaBrowserResult` absent).
 *
 * Models: `models.qa-test` on every step, else `models.<step name>`
 * (`qa_test`, `qa_browser`, `synthesize`), else the default.
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import {
  modelFor,
  textBrowserSynth,
  variantFor,
  type DurableConfigView,
  type PhaseMessages,
  slackRepoTarget,
} from "lastlight-core/workflows";

export const options = z.object({
  /** The `qa_test` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `qa_test` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
  /** The `qa_browser` turn's model. */
  browserModel: z.string().default(""),
  /** The `qa_browser` turn's reasoning effort. */
  browserVariant: z.string().default(""),
  /** The `synthesize` turn's model. */
  synthModel: z.string().default(""),
  /** The `synthesize` turn's reasoning effort. */
  synthVariant: z.string().default(""),
  /** The backend the browser pass needs (`requires_sandbox`); anywhere else it is skipped. */
  requiresSandbox: z.enum(["docker", "gondolin", "none"]).default("docker"),
});

export type QaTestOptions = z.output<typeof options>;

/**
 * Every phase's `model: "{{models.qa-test}}"` / `variant: "{{variants.qa-test}}"`,
 * then the phase's own key (`qa_test`, `qa_browser`, `synthesize`), then the
 * default.
 */
export function configLayer(cfg: DurableConfigView): Partial<QaTestOptions> {
  // Each call names the step's model key and step name: the fallback chain
  // in `modelFor` / `variantFor` (config-view.ts).
  return {
    model: modelFor(cfg, "qa-test", "qa_test"),
    variant: variantFor(cfg, "qa-test", "qa_test"),
    browserModel: modelFor(cfg, "qa-test", "qa_browser"),
    browserVariant: variantFor(cfg, "qa-test", "qa_browser"),
    synthModel: modelFor(cfg, "qa-test", "synthesize"),
    synthVariant: variantFor(cfg, "qa-test", "synthesize"),
  };
}

/** The `qa_test` phase's messages. */
export const QA_MESSAGES: PhaseMessages = {
  onStart: "Running the QA flow — installing, running, and exercising each step...",
  onSuccess: "Text QA flow complete.",
  onFailure: "I couldn't complete the QA run — see the logs for details.",
};

/** The `qa_browser` phase's messages (it has no `on_failure`). */
export const BROWSER_MESSAGES: PhaseMessages = {
  onStart: "Browser QA available — driving the UI and capturing screenshots...",
  onSuccess: "Browser QA complete — screenshots captured.",
  onSkippedDone: "Browser QA skipped ({{skipReason}}) — text report stands.",
};

/** The `synthesize` phase's messages. */
export const SYNTH_MESSAGES: PhaseMessages = {
  onStart: "Synthesizing the final report...",
  onSuccess: "Report posted below.",
  onFailure: "I couldn't synthesize the final report — see the logs.",
};

export function run(ctx: WorkflowContext<QaTestOptions>, opts: QaTestOptions = ctx.options): Promise<WorkflowOutcome> {
  return textBrowserSynth(ctx, {
    text: {
      key: "qa_test",
      messages: QA_MESSAGES,
      prompt: "prompts/qa-test.md",
      skills: ["qa-test", "building"],
      model: opts.model,
      variant: opts.variant,
      outputVar: "qaResult",
    },
    browser: {
      key: "qa_browser",
      messages: BROWSER_MESSAGES,
      prompt: "prompts/qa-browser.md",
      skills: ["qa-test", "building", "browser-qa"],
      model: opts.browserModel,
      variant: opts.browserVariant,
      outputVar: "qaBrowserResult",
    },
    synth: { key: "synthesize", messages: SYNTH_MESSAGES, prompt: "prompts/qa-synth.md", model: opts.synthModel, variant: opts.synthVariant },
    requiresSandbox: opts.requiresSandbox,
    summary: "Report posted",
  });
}

export const definition = defineWorkflow({
  name: "qa-test",
  version: "1",
  description:
    "Run an automated QA flow against a repo's CLI or locally-served app and report step-level pass/fail with evidence. Installs and runs the code in the sandbox, exercises the flow, and posts one QA report. Never modifies code. A final synthesize phase folds the text report and the browser evidence into ONE report delivered as the status comment's footer. The browser phase needs the docker backend and the browser-QA image; anywhere else it is skipped and the text report stands alone.",
  options,
  policy: { gitAccess: "issues-write", workspace: "per-run", prepopulateSynthBranch: true, prepopulatePrHeadRef: true },
  // The retired YAML's phase labels, its context phases dropped.
  checklist: {
    steps: [
      { key: "qa_test", label: "QA Test" },
      { key: "qa_browser", label: "QA Test (browser)" },
      { key: "synthesize", label: "Summary" },
    ],
  },
  // What the classifier and router read for this workflow (`catalog.ts`).
  classification: {
    intent: "qa-test",
    description:
      'QATEST — The user wants you to drive an app or CLI through a flow and report step-level pass/fail: "qa test the signup flow", "run through login and tell me what breaks", "smoke-test the CLI commands", "exercise the checkout flow". The deliverable is a step-by-step QA report. Prefer QATEST over VERIFY when it\'s a multi-step flow to exercise rather than a single claim to confirm.\n',
    examples: [
      '"qa test the login flow on this PR" with ISSUE TITLE "Add login" → INTENT: QATEST, REPO: NONE, ISSUE: NONE, REASON: NONE',
      '"run through the signup flow and tell me what breaks" with ISSUE TITLE "Signup v2" → INTENT: QATEST, REPO: NONE, ISSUE: NONE, REASON: NONE',
    ],
  },
  chat: {
    trigger: "qa-test owner/repo#N -- <steps>",
    summary: "Drive an app or CLI through a flow and report step-level pass/fail",
    deflect: ["qa test the <flow> flow", "run through <flow> and tell me what breaks", "smoke-test the CLI commands"],
  },
  on: [
    { command: "qa-test", in: ["issue", "pr"] },
    { intent: "qa-test", in: ["issue", "pr"] },
    {
      intent: "qa-test",
      in: ["slack"],
      guard: slackRepoTarget({ missing: "Which repo should I QA-test? e.g. `qa-test cliftonc/repo#42 -- login, create a project`" }),
    },
  ],
  assets: {
    prompts: ["prompts/qa-browser.md", "prompts/qa-synth.md", "prompts/qa-test.md"],
    skills: ["browser-qa", "building", "qa-test"],
  },
  run: (ctx) => run(ctx),
});
