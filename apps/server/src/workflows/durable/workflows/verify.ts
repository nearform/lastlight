/**
 * `verify` on the durable engine (#435 Phase 2).
 *
 * The YAML (`workflows/verify.yaml`) has four phases:
 * - `phase_0`, `type: context`: a dashboard marker with no agent call, no
 *   durable step and no checklist row.
 * - `verify`: the text verification (`prompts/verify.md`, skills `verify`,
 *   `building`), output `verifyResult`.
 * - `verify_browser`: the browser pass (`prompts/verify-browser.md`, skills
 *   `verify`, `building`, `browser-qa`) in the QA image, `requires_sandbox:
 *   docker`, output `verifyBrowserResult`, `depends_on: [verify]`.
 * - `synthesize`: one verdict from both (`prompts/verify-synth.md`, no
 *   skills), output `synthesisResult` = the workflow's `final_message`, so the
 *   checklist's footer. `depends_on: [verify, verify_browser]`.
 *
 * The skips are the YAML scheduler's, exactly. `verify` and `verify_browser`
 * use the default `all_success` trigger rule (`core/dag.ts`
 * `evaluateTriggerRule`: every dep `succeeded`); `synthesize` uses
 * `none_failed_min_one_success` (no dep `failed`, at least one `succeeded`),
 * because a `requires_sandbox` / `sandbox_image` skip sets the node `skipped`,
 * not `succeeded` (`core/scheduler.ts`). So:
 * - Browser pass unavailable (no docker, or docker without the QA image):
 *   `verify_browser` is skipped with `on_skipped_done`, then `synthesize` runs
 *   on the text report alone (`verifyBrowserResult` absent, as in the YAML
 *   context, so the prompt's `{{#if verifyBrowserResult}}` blocks drop out)
 *   and its output is the footer: the text verdict stands.
 * - `verify` fails: `on_failure`, then both downstream phases trigger-rule
 *   skipped (no message), and the run fails.
 * - `verify_browser` fails: it has no `on_failure`, so a bare failed mark,
 *   then `synthesize` skipped; the run fails.
 * - `synthesize` fails: `on_failure`, the run fails, no footer.
 *
 * Models follow the YAML engine's `resolveModelVariant`: the phase's
 * `{{models.verify}}` template, else `models.<phase name>`, else the default,
 * so each phase has its own option (`configLayer`).
 *
 * The park points are the usage-limit admits inside each `ctx.agent`.
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { modelFor, variantFor, type DurableConfigView } from "./config-view.js";
import { phaseNote, postFinal, type PhaseMessages } from "../lib/phase-notes.js";
import { sandboxAvailable } from "../lib/sandbox.js";

export const options = z.object({
  /** The `verify` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `verify` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
  /** The `verify_browser` turn's model. */
  browserModel: z.string().default(""),
  /** The `verify_browser` turn's reasoning effort. */
  browserVariant: z.string().default(""),
  /** The `synthesize` turn's model. */
  synthModel: z.string().default(""),
  /** The `synthesize` turn's reasoning effort. */
  synthVariant: z.string().default(""),
  /** The backend the browser pass needs (`requires_sandbox`); anywhere else it is skipped. */
  requiresSandbox: z.enum(["docker", "gondolin", "none"]).default("docker"),
});

export type VerifyOptions = z.output<typeof options>;

/**
 * Every phase's `model: "{{models.verify}}"` / `variant: "{{variants.verify}}"`,
 * then the phase's own key (`verify`, `verify_browser`, `synthesize`), then the
 * default.
 */
export function configLayer(cfg: DurableConfigView): Partial<VerifyOptions> {
  // Each call names the YAML phase's template key and phase name: the YAML
  // engine's fallback chain (`modelFor` / `variantFor`, config-view.ts).
  return {
    model: modelFor(cfg, "verify", "verify"),
    variant: variantFor(cfg, "verify", "verify"),
    browserModel: modelFor(cfg, "verify", "verify_browser"),
    browserVariant: variantFor(cfg, "verify", "verify_browser"),
    synthModel: modelFor(cfg, "verify", "synthesize"),
    synthVariant: variantFor(cfg, "verify", "synthesize"),
  };
}

/** The `verify` phase's YAML `messages`. */
export const VERIFY_MESSAGES: PhaseMessages = {
  onStart: "Verifying the claim — installing, running, and capturing evidence...",
  onSuccess: "Text verification complete.",
  onFailure: "I couldn't complete the verification — see the logs for details.",
};

/** The `verify_browser` phase's YAML `messages` (it has no `on_failure`). */
export const BROWSER_MESSAGES: PhaseMessages = {
  onStart: "Browser QA available — driving the UI and capturing screenshots...",
  onSuccess: "Browser QA complete — screenshots captured.",
  onSkippedDone: "Browser QA unavailable on this host — text verdict stands.",
};

/** The `synthesize` phase's YAML `messages`. */
export const SYNTH_MESSAGES: PhaseMessages = {
  onStart: "Synthesizing the final verdict...",
  onSuccess: "Verdict posted below.",
  onFailure: "I couldn't synthesize the final verdict — see the logs.",
};

export async function run(ctx: WorkflowContext<VerifyOptions>, opts: VerifyOptions = ctx.options): Promise<WorkflowOutcome> {
  await phaseNote(ctx, "verify", "start", VERIFY_MESSAGES);
  const text = await ctx.agent("verify", {
    prompt: "prompts/verify.md",
    skills: ["verify", "building"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "issues-write",
  });
  if (!text.success) {
    await phaseNote(ctx, "verify", "failure", VERIFY_MESSAGES);
    // `all_success`: a failed dep trigger-skips both dependants, with no message.
    await phaseNote(ctx, "verify_browser", "skipped");
    await phaseNote(ctx, "synthesize", "skipped");
    return { success: false, summary: text.error || `verify failed (${text.stopReason ?? "unknown"})` };
  }
  await phaseNote(ctx, "verify", "success", VERIFY_MESSAGES);

  // `verifyBrowserResult` is absent unless the browser pass ran and succeeded.
  const synthVars: Record<string, string> = { verifyResult: text.output };
  if (!(await sandboxAvailable(ctx, "verify_browser", { requires: opts.requiresSandbox, image: "qa" }))) {
    // `synthesize` is `none_failed_min_one_success`: a skipped dep beside a
    // succeeded one still lets it run, on the text report alone.
    await phaseNote(ctx, "verify_browser", "skipped", BROWSER_MESSAGES);
  } else {
    await phaseNote(ctx, "verify_browser", "start", BROWSER_MESSAGES);
    const browser = await ctx.agent("verify_browser", {
      prompt: "prompts/verify-browser.md",
      skills: ["verify", "building", "browser-qa"],
      model: opts.browserModel || undefined,
      variant: opts.browserVariant || undefined,
      access: "issues-write",
      sandboxImage: "qa",
    });
    if (!browser.success) {
      await phaseNote(ctx, "verify_browser", "failure", BROWSER_MESSAGES);
      await phaseNote(ctx, "synthesize", "skipped");
      return { success: false, summary: browser.error || `verify_browser failed (${browser.stopReason ?? "unknown"})` };
    }
    await phaseNote(ctx, "verify_browser", "success", BROWSER_MESSAGES);
    synthVars.verifyBrowserResult = browser.output;
  }

  await phaseNote(ctx, "synthesize", "start", SYNTH_MESSAGES);
  // The reports are vars, never template text: `{{…}}` in them stays literal.
  const synth = await ctx.agent("synthesize", {
    prompt: "prompts/verify-synth.md",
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
  return { success: true, summary: "Verdict posted" };
}

export const definition = defineWorkflow({
  name: "verify",
  version: "1",
  description:
    "Verify a behaviour claim against a repo or PR and report whether the evidence confirms or refutes it. Installs and runs the code in the sandbox, captures evidence, and posts one CONFIRMED / REFUTED / INCONCLUSIVE verdict. Never modifies code. A final synthesize phase folds the text verdict and the browser evidence into ONE verdict delivered as the status comment's footer. The browser phase needs the docker backend and the browser-QA image; anywhere else it is skipped and the text verdict stands alone.",
  options,
  policy: { gitAccess: "issues-write", workspace: "per-run", prepopulateSynthBranch: true, prepopulatePrHeadRef: true },
  // The YAML's phase labels, context phases dropped (`stepsFromPhases`).
  checklist: {
    steps: [
      { key: "verify", label: "Verify" },
      { key: "verify_browser", label: "Verify (browser)" },
      { key: "synthesize", label: "Summary" },
    ],
  },
  // Verbatim from the YAML: the router still reads the YAML's copy until the cut-over.
  classification: {
    intent: "verify",
    description:
      'VERIFY — The user wants you to TEST whether a specific claim or behaviour is actually true and report the evidence: "verify that the rate limiter blocks", "does this PR really fix the crash?", "confirm X actually works", "check that Y no longer happens", "prove the --fork flag creates a new session". The deliverable is a CONFIRMED/REFUTED verdict backed by RUNNING the code — not a code change and not a code-quality review. Prefer VERIFY over REVIEW when the user wants proof a behaviour works/is fixed, rather than an assessment of the diff.\n',
    examples: [
      '"verify that the --fork flag creates a new session in cliftonc/foo#12" → INTENT: VERIFY, REPO: cliftonc/foo, ISSUE: 12, REASON: NONE',
      '"does this actually fix the crash?" with ISSUE TITLE "Fix null deref on resize" → INTENT: VERIFY, REPO: NONE, ISSUE: NONE, REASON: NONE',
      '"can you confirm the rate limiter actually blocks at 100 req/s?" with ISSUE TITLE "Add rate limiter" → INTENT: VERIFY, REPO: NONE, ISSUE: NONE, REASON: NONE',
    ],
  },
  chat: {
    trigger: "verify owner/repo#N -- <claim>",
    summary: "Test whether a specific claim or behaviour actually holds, with evidence",
    deflect: ["verify that <X> works", "does this PR really fix <Y>?", "confirm <Z> actually happens"],
  },
  run: (ctx) => run(ctx),
});
