/**
 * `qa-test` on the durable engine (#435 Phase 2): the `verify` port's shape
 * (see `verify.ts` for the skip and failure semantics, which are the YAML
 * scheduler's), over `workflows/qa-test.yaml`:
 * - `phase_0`, `type: context`: no durable step, no checklist row.
 * - `qa_test`: the text QA flow (`prompts/qa-test.md`, skills `qa-test`,
 *   `building`), output `qaResult`.
 * - `qa_browser`: the browser pass (`prompts/qa-browser.md`, skills
 *   `qa-test`, `building`, `browser-qa`) in the QA image, `requires_sandbox:
 *   docker`, output `qaBrowserResult`.
 * - `synthesize`: one report from both (`prompts/qa-synth.md`), output
 *   `synthesisResult` = `final_message`, the checklist's footer.
 *   `depends_on: [qa_test, qa_browser]` under `none_failed_min_one_success`,
 *   so it still runs when the browser pass is skipped, on the text report
 *   alone (`qaBrowserResult` absent), and its output is the footer.
 *
 * Models: `{{models.qa-test}}` on every phase, else `models.<phase name>`
 * (`qa_test`, `qa_browser`, `synthesize`), else the default.
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { modelFor, variantFor, type DurableConfigView } from "./config-view.js";
import { phaseNote, postFinal, type PhaseMessages } from "../lib/phase-notes.js";
import { sandboxAvailable } from "../lib/sandbox.js";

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
  // Each call names the YAML phase's template key and phase name: the YAML
  // engine's fallback chain (`modelFor` / `variantFor`, config-view.ts).
  return {
    model: modelFor(cfg, "qa-test", "qa_test"),
    variant: variantFor(cfg, "qa-test", "qa_test"),
    browserModel: modelFor(cfg, "qa-test", "qa_browser"),
    browserVariant: variantFor(cfg, "qa-test", "qa_browser"),
    synthModel: modelFor(cfg, "qa-test", "synthesize"),
    synthVariant: variantFor(cfg, "qa-test", "synthesize"),
  };
}

/** The `qa_test` phase's YAML `messages`. */
export const QA_MESSAGES: PhaseMessages = {
  onStart: "Running the QA flow — installing, running, and exercising each step...",
  onSuccess: "Text QA flow complete.",
  onFailure: "I couldn't complete the QA run — see the logs for details.",
};

/** The `qa_browser` phase's YAML `messages` (it has no `on_failure`). */
export const BROWSER_MESSAGES: PhaseMessages = {
  onStart: "Browser QA available — driving the UI and capturing screenshots...",
  onSuccess: "Browser QA complete — screenshots captured.",
  onSkippedDone: "Browser QA unavailable on this host — text report stands.",
};

/** The `synthesize` phase's YAML `messages`. */
export const SYNTH_MESSAGES: PhaseMessages = {
  onStart: "Synthesizing the final report...",
  onSuccess: "Report posted below.",
  onFailure: "I couldn't synthesize the final report — see the logs.",
};

export async function run(ctx: WorkflowContext<QaTestOptions>, opts: QaTestOptions = ctx.options): Promise<WorkflowOutcome> {
  await phaseNote(ctx, "qa_test", "start", QA_MESSAGES);
  const text = await ctx.agent("qa_test", {
    prompt: "prompts/qa-test.md",
    skills: ["qa-test", "building"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "issues-write",
  });
  if (!text.success) {
    await phaseNote(ctx, "qa_test", "failure", QA_MESSAGES);
    // `all_success`: a failed dep trigger-skips both dependants, with no message.
    await phaseNote(ctx, "qa_browser", "skipped");
    await phaseNote(ctx, "synthesize", "skipped");
    return { success: false, summary: text.error || `qa_test failed (${text.stopReason ?? "unknown"})` };
  }
  await phaseNote(ctx, "qa_test", "success", QA_MESSAGES);

  // `qaBrowserResult` is absent unless the browser pass ran and succeeded.
  const synthVars: Record<string, string> = { qaResult: text.output };
  if (!(await sandboxAvailable(ctx, "qa_browser", { requires: opts.requiresSandbox, image: "qa" }))) {
    // `synthesize` is `none_failed_min_one_success`: a skipped dep beside a
    // succeeded one still lets it run, on the text report alone.
    await phaseNote(ctx, "qa_browser", "skipped", BROWSER_MESSAGES);
  } else {
    await phaseNote(ctx, "qa_browser", "start", BROWSER_MESSAGES);
    const browser = await ctx.agent("qa_browser", {
      prompt: "prompts/qa-browser.md",
      skills: ["qa-test", "building", "browser-qa"],
      model: opts.browserModel || undefined,
      variant: opts.browserVariant || undefined,
      access: "issues-write",
      sandboxImage: "qa",
    });
    if (!browser.success) {
      await phaseNote(ctx, "qa_browser", "failure", BROWSER_MESSAGES);
      await phaseNote(ctx, "synthesize", "skipped");
      return { success: false, summary: browser.error || `qa_browser failed (${browser.stopReason ?? "unknown"})` };
    }
    await phaseNote(ctx, "qa_browser", "success", BROWSER_MESSAGES);
    synthVars.qaBrowserResult = browser.output;
  }

  await phaseNote(ctx, "synthesize", "start", SYNTH_MESSAGES);
  // The reports are vars, never template text: `{{…}}` in them stays literal.
  const synth = await ctx.agent("synthesize", {
    prompt: "prompts/qa-synth.md",
    model: opts.synthModel || undefined,
    variant: opts.synthVariant || undefined,
    access: "issues-write",
    vars: synthVars,
  });
  if (!synth.success) {
    await phaseNote(ctx, "synthesize", "failure", SYNTH_MESSAGES);
    return { success: false, summary: synth.error || `synthesize failed (${synth.stopReason ?? "unknown"})` };
  }
  await phaseNote(ctx, "synthesize", "success", SYNTH_MESSAGES);
  // `final_message: "{{synthesisResult}}"`: the output as a var, never the template.
  await postFinal(ctx, "final", synth.output.trim());
  return { success: true, summary: "Report posted" };
}

export const definition = defineWorkflow({
  name: "qa-test",
  version: "1",
  description:
    "Run an automated QA flow against a repo's CLI or locally-served app and report step-level pass/fail with evidence. Installs and runs the code in the sandbox, exercises the flow, and posts one QA report. Never modifies code. A final synthesize phase folds the text report and the browser evidence into ONE report delivered as the status comment's footer. The browser phase needs the docker backend and the browser-QA image; anywhere else it is skipped and the text report stands alone.",
  options,
  policy: { gitAccess: "issues-write", workspace: "per-run", prepopulateSynthBranch: true, prepopulatePrHeadRef: true },
  // The YAML's phase labels, context phases dropped (`stepsFromPhases`).
  checklist: {
    steps: [
      { key: "qa_test", label: "QA Test" },
      { key: "qa_browser", label: "QA Test (browser)" },
      { key: "synthesize", label: "Summary" },
    ],
  },
  // Verbatim from the YAML: the router still reads the YAML's copy until the cut-over.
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
  run: (ctx) => run(ctx),
});
