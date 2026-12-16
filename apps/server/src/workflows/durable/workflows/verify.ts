/**
 * `verify` on the durable engine (#435 Phase 2).
 *
 * Three steps:
 * - `verify`: the text verification (`prompts/verify.md`, skills `verify`,
 *   `building`), output `verifyResult`.
 * - `verify_browser`: the browser pass (`prompts/verify-browser.md`, skills
 *   `verify`, `building`, `browser-qa`) in the QA image, docker only, after
 *   `verify`; output `verifyBrowserResult`.
 * - `synthesize`: one verdict from both (`prompts/verify-synth.md`, no
 *   skills), output `synthesisResult` = the workflow's final message, so the
 *   checklist's footer.
 *
 * The run is `lib/text-browser-synth.ts`, shared with `qa-test`: the browser
 * pass needs `verify` to succeed; `synthesize` runs unless one of them failed
 * and at least one succeeded, so a browser pass that cannot run here is
 * skipped with `on_skipped_done` and the text verdict stands as the footer.
 * The lib's header spells out every failure path.
 *
 * Models (`modelFor`): the `models.verify` key, else `models.<step name>`,
 * else the default, so each step has its own option (`configLayer`).
 *
 * The park points are the usage-limit admits inside each `ctx.agent`.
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
  // Each call names the step's model key and step name: the fallback chain
  // in `modelFor` / `variantFor` (config-view.ts).
  return {
    model: modelFor(cfg, "verify", "verify"),
    variant: variantFor(cfg, "verify", "verify"),
    browserModel: modelFor(cfg, "verify", "verify_browser"),
    browserVariant: variantFor(cfg, "verify", "verify_browser"),
    synthModel: modelFor(cfg, "verify", "synthesize"),
    synthVariant: variantFor(cfg, "verify", "synthesize"),
  };
}

/** The `verify` phase's messages. */
export const VERIFY_MESSAGES: PhaseMessages = {
  onStart: "Verifying the claim — installing, running, and capturing evidence...",
  onSuccess: "Text verification complete.",
  onFailure: "I couldn't complete the verification — see the logs for details.",
};

/** The `verify_browser` phase's messages (it has no `on_failure`). */
export const BROWSER_MESSAGES: PhaseMessages = {
  onStart: "Browser QA available — driving the UI and capturing screenshots...",
  onSuccess: "Browser QA complete — screenshots captured.",
  onSkippedDone: "Browser QA unavailable on this host — text verdict stands.",
};

/** The `synthesize` phase's messages. */
export const SYNTH_MESSAGES: PhaseMessages = {
  onStart: "Synthesizing the final verdict...",
  onSuccess: "Verdict posted below.",
  onFailure: "I couldn't synthesize the final verdict — see the logs.",
};

export function run(ctx: WorkflowContext<VerifyOptions>, opts: VerifyOptions = ctx.options): Promise<WorkflowOutcome> {
  return textBrowserSynth(ctx, {
    text: {
      key: "verify",
      messages: VERIFY_MESSAGES,
      prompt: "prompts/verify.md",
      skills: ["verify", "building"],
      model: opts.model,
      variant: opts.variant,
      outputVar: "verifyResult",
    },
    browser: {
      key: "verify_browser",
      messages: BROWSER_MESSAGES,
      prompt: "prompts/verify-browser.md",
      skills: ["verify", "building", "browser-qa"],
      model: opts.browserModel,
      variant: opts.browserVariant,
      outputVar: "verifyBrowserResult",
    },
    synth: { key: "synthesize", messages: SYNTH_MESSAGES, prompt: "prompts/verify-synth.md", model: opts.synthModel, variant: opts.synthVariant },
    requiresSandbox: opts.requiresSandbox,
    summary: "Verdict posted",
  });
}

export const definition = defineWorkflow({
  name: "verify",
  version: "1",
  description:
    "Verify a behaviour claim against a repo or PR and report whether the evidence confirms or refutes it. Installs and runs the code in the sandbox, captures evidence, and posts one CONFIRMED / REFUTED / INCONCLUSIVE verdict. Never modifies code. A final synthesize phase folds the text verdict and the browser evidence into ONE verdict delivered as the status comment's footer. The browser phase needs the docker backend and the browser-QA image; anywhere else it is skipped and the text verdict stands alone.",
  options,
  policy: { gitAccess: "issues-write", workspace: "per-run", prepopulateSynthBranch: true, prepopulatePrHeadRef: true },
  // The retired YAML's phase labels, its context phases dropped.
  checklist: {
    steps: [
      { key: "verify", label: "Verify" },
      { key: "verify_browser", label: "Verify (browser)" },
      { key: "synthesize", label: "Summary" },
    ],
  },
  // What the classifier and router read for this workflow (`catalog.ts`).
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
  on: [
    { command: "verify", in: ["issue", "pr"] },
    { intent: "verify", in: ["issue", "pr"] },
    {
      intent: "verify",
      in: ["slack"],
      guard: slackRepoTarget({ missing: "Which repo should I verify? e.g. `verify cliftonc/repo#42 — the fork flag creates a new session`" }),
    },
  ],
  assets: {
    prompts: ["prompts/verify-browser.md", "prompts/verify-synth.md", "prompts/verify.md"],
    skills: ["browser-qa", "building", "verify"],
  },
  run: (ctx) => run(ctx),
});
