/**
 * `demo` on the durable engine (#435 Phase 2).
 *
 * One step, `demo`: `prompts/demo.md` on the `demo`, `browser-qa` and
 * `building` skills, in the browser-QA image, docker only. Its output is the
 * workflow's final message, which becomes the checklist's footer.
 *
 * A checklist workflow: every message edits one in-place status comment
 * (`lib/phase-notes.ts`), delivered through `ctx.notify` → `transportFor`, so
 * Slack and Jira need nothing here.
 *
 * On a host without docker, or on docker without the QA image, the step is
 * marked skipped with `on_skipped_done` and the run SUCCEEDS with no footer.
 * A failed turn marks the step failed with `on_failure` and fails the run,
 * with no footer either.
 *
 * The one park point is the usage-limit admit inside `ctx.agent`.
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import {
  modelFor,
  phaseIfAvailable,
  postFinal,
  turnFailed,
  variantFor,
  type DurableConfigView,
  type PhaseMessages,
  slackRepoTarget,
} from "lastlight-core/workflows";

export const options = z.object({
  /** The `demo` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `demo` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
  /** The backend the demo needs (`requires_sandbox`); anywhere else it is skipped. */
  requiresSandbox: z.enum(["docker", "gondolin", "none"]).default("docker"),
});

export type DemoOptions = z.output<typeof options>;

/**
 * `model: "{{models.demo}}"` and `variant: "{{variants.demo}}"`: the template
 * key and the phase's own key are both `demo`, then the default.
 */
export function configLayer(cfg: DurableConfigView): Partial<DemoOptions> {
  return {
    model: modelFor(cfg, "demo", "demo"),
    variant: variantFor(cfg, "demo", "demo"),
  };
}

/** The `demo` phase's messages. */
export const MESSAGES: PhaseMessages = {
  onStart: "Recording a demo — installing, running the app, and capturing the UI...",
  onSuccess: "Demo recorded — see the video below.",
  onFailure: "I couldn't record the demo — see the logs for details.",
  onSkippedDone: "Demo skipped ({{skipReason}}).",
};

export async function run(ctx: WorkflowContext<DemoOptions>, opts: DemoOptions = ctx.options): Promise<WorkflowOutcome> {
  const demo = await phaseIfAvailable(ctx, "demo", MESSAGES, { requires: opts.requiresSandbox, image: "qa" }, () =>
    ctx.agent("demo", {
      prompt: "prompts/demo.md",
      skills: ["demo", "browser-qa", "building"],
      model: opts.model || undefined,
      variant: opts.variant || undefined,
      // It installs and runs the PR's code: the token only reads. The harness
      // posts the report.
      access: "read",
      sandboxImage: "qa",
    }),
  );
  if (!demo) return { success: true, summary: "Demo skipped: needs the docker browser-QA image" };
  if (!demo.success) return turnFailed("demo", demo);
  // `final_message: "{{demoResult}}"`: the output as a var, never the template.
  await postFinal(ctx, "final", demo.output.trim());
  return { success: true, summary: "Demo recorded" };
}

export const definition = defineWorkflow({
  name: "demo",
  version: "1",
  description:
    "Record a short demo VIDEO of a PR or feature and post it. Drives the repo's web UI in a real headless browser, screen-records the session, and composites a titled, size-capped mp4 with ffmpeg. Never modifies code. The demo phase needs the docker backend and the browser-QA image; anywhere else it is SKIPPED and the run completes without a video rather than failing. Delivery is one in-place status comment whose footer becomes the report.",
  options,
  policy: { gitAccess: "read", workspace: "per-run", prepopulateSynthBranch: true, prepopulatePrHeadRef: true },
  // The retired YAML's phase labels, its context phases dropped.
  checklist: { steps: [{ key: "demo", label: "Demo" }] },
  // What the classifier and router read for this workflow (`catalog.ts`).
  classification: {
    intent: "demo",
    description:
      'DEMO — The user wants you to record a DEMO VIDEO of a feature/PR: "demo this", "record a demo of the new dashboard", "make a video showing the dark-mode toggle", "show me a before/after of the fix". The deliverable is a short screen-recorded mp4 of the running web UI, not a pass/fail report and not a verdict. Prefer DEMO over QATEST/VERIFY when the user explicitly asks for a recording, a video, or "show"/"demo" rather than to test or confirm a behaviour.\n',
    examples: [
      '"record a demo of this" with ISSUE TITLE "Add dark-mode toggle" → INTENT: DEMO, REPO: NONE, ISSUE: NONE, REASON: NONE',
      '"make a short before/after video of the fix on cliftonc/foo#12" → INTENT: DEMO, REPO: cliftonc/foo, ISSUE: 12, REASON: NONE',
    ],
  },
  chat: {
    trigger: "demo owner/repo#N -- <what to show>",
    summary: "Record a short demo video of a feature or PR",
    deflect: ["demo this", "record a demo of <feature>", "make a video showing <X>", "show me a before/after of the fix"],
  },
  on: [
    { command: "demo", in: ["issue", "pr"] },
    { intent: "demo", in: ["issue", "pr"] },
    { intent: "demo", in: ["slack"], guard: slackRepoTarget({ missing: "Which repo should I demo? e.g. `demo cliftonc/repo#42 -- the dark-mode toggle`" }) },
  ],
  assets: { prompts: ["prompts/demo.md"], skills: ["browser-qa", "building", "demo"] },
  run: (ctx) => run(ctx),
});
