/**
 * `demo` on the durable engine (#435 Phase 2).
 *
 * The YAML (`workflows/demo.yaml`) has two phases:
 * - `phase_0`, `type: context`: a dashboard marker with no agent call. It has
 *   no durable step, and no checklist row (`stepsFromPhases` drops context
 *   phases), so the checklist is the one `demo` step.
 * - `demo`: `prompts/demo.md` on the `demo`, `browser-qa` and `building`
 *   skills, in the browser-QA image, `requires_sandbox: docker`. Its output
 *   (`output_var: demoResult`) is the workflow's `final_message`, which
 *   becomes the checklist's footer.
 *
 * `status_checklist: true`: every message edits one in-place status comment
 * (`lib/phase-notes.ts`), delivered through `ctx.notify` → `transportFor`, so
 * Slack and Jira need nothing here.
 *
 * The skip is the YAML scheduler's: on a host without docker, or on docker
 * without the QA image, the step is marked skipped with `on_skipped_done` and
 * the run SUCCEEDS with no footer (the YAML's `{{demoResult}}` renders empty,
 * and an empty `final_message` is a no-op). A failed turn marks the step
 * failed with `on_failure` and fails the run; the YAML posts `final_message`
 * only on success, so there is no footer then either.
 *
 * The one park point is the usage-limit admit inside `ctx.agent`.
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import type { DurableConfigView } from "./config-view.js";
import { phaseNote, postFinal, type PhaseMessages } from "../lib/phase-notes.js";
import { sandboxAvailable } from "../lib/sandbox.js";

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
    model: cfg.models.demo || cfg.models.default || "",
    variant: cfg.variants.demo || cfg.variants.default || "",
  };
}

/** The `demo` phase's YAML `messages`. */
export const MESSAGES: PhaseMessages = {
  onStart: "Recording a demo — installing, running the app, and capturing the UI...",
  onSuccess: "Demo recorded — see the video below.",
  onFailure: "I couldn't record the demo — see the logs for details.",
  onSkippedDone: "Demo unavailable on this host (needs the docker browser-QA image).",
};

export async function run(ctx: WorkflowContext<DemoOptions>, opts: DemoOptions = ctx.options): Promise<WorkflowOutcome> {
  if (!(await sandboxAvailable(ctx, "demo", { requires: opts.requiresSandbox, image: "qa" }))) {
    await phaseNote(ctx, "demo", "skipped", MESSAGES);
    return { success: true, summary: "Demo skipped: needs the docker browser-QA image" };
  }
  await phaseNote(ctx, "demo", "start", MESSAGES);
  const demo = await ctx.agent("demo", {
    prompt: "prompts/demo.md",
    skills: ["demo", "browser-qa", "building"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "issues-write",
    sandboxImage: "qa",
  });
  if (!demo.success) {
    await phaseNote(ctx, "demo", "failure", MESSAGES);
    return { success: false, summary: demo.error || `demo failed (${demo.stopReason ?? "unknown"})` };
  }
  await phaseNote(ctx, "demo", "success", MESSAGES);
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
  policy: { gitAccess: "issues-write", workspace: "per-run", prepopulateSynthBranch: true, prepopulatePrHeadRef: true },
  // The YAML's phase labels, context phases dropped (`stepsFromPhases`).
  checklist: { steps: [{ key: "demo", label: "Demo" }] },
  // Verbatim from the YAML: the router still reads the YAML's copy until the cut-over.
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
  run: (ctx) => run(ctx),
});
