/**
 * The shape `verify` and `qa-test` share (#435 Phase 2, slice 12): a text
 * pass, a browser pass in the QA image, and a `synthesize` turn that folds
 * both into the one result posted as the checklist's footer. The skip and
 * failure semantics are the YAML scheduler's (see `workflows/verify.ts`):
 *
 * - the text pass fails: its failure note, both later steps trigger-rule
 *   skipped (`all_success`), the run fails;
 * - the browser pass cannot run here (`requires_sandbox` / the QA image): it
 *   is skipped with `on_skipped_done` and `synthesize` runs on the text report
 *   alone (`none_failed_min_one_success`), its browser var absent;
 * - the browser pass fails: its (bare) failure note, and `synthesize` still
 *   runs on the text report alone (`all_done`, #509): a crashed browser must
 *   not throw away a finished text report;
 * - `synthesize` fails: its failure note, the run fails, no footer.
 *
 * Step keys are read off the spec's object literal, so pass the spec inline
 * with literal `key`s: the graph extractor resolves names through it.
 */
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { phaseNote, postFinal, type PhaseMessages } from "./phase-notes.js";
import { phase, phaseIfAvailable, turnFailed } from "./phase.js";

/** One of the three turns. */
export interface PassSpec {
  /** The step and checklist key (a literal). */
  key: string;
  messages: PhaseMessages;
  prompt: string;
  skills?: string[];
  model: string;
  variant: string;
  /** The prompt var `synthesize` reads this pass's output as (`verifyResult` …); unused on `synth`. */
  outputVar?: string;
}

export interface TextBrowserSynthSpec {
  text: PassSpec & { outputVar: string };
  browser: PassSpec & { outputVar: string };
  synth: PassSpec;
  /** The backend the browser pass needs (`requires_sandbox`). */
  requiresSandbox: "docker" | "gondolin" | "none";
  /** The successful outcome's summary. */
  summary: string;
}

export async function textBrowserSynth(ctx: WorkflowContext<unknown>, spec: TextBrowserSynthSpec): Promise<WorkflowOutcome> {
  const turn = (p: PassSpec) => ({
    prompt: p.prompt,
    skills: p.skills,
    model: p.model || undefined,
    variant: p.variant || undefined,
    // Every pass runs the PR's code or reads its output, and only the harness
    // posts (`phaseNote`, `postFinal`): no turn needs a token that writes.
    access: "read" as const,
  });

  const text = await phase(ctx, spec.text.key, spec.text.messages, () => ctx.agent(spec.text.key, turn(spec.text)));
  if (!text.success) {
    // `all_success`: a failed dep trigger-skips both dependants, with no message.
    await phaseNote(ctx, spec.browser.key, "skipped");
    await phaseNote(ctx, spec.synth.key, "skipped");
    return turnFailed(spec.text.key, text);
  }

  // The browser var is absent unless the browser pass ran and succeeded.
  const synthVars: Record<string, string> = { [spec.text.outputVar]: text.output };
  const browser = await phaseIfAvailable(ctx, spec.browser.key, spec.browser.messages, { requires: spec.requiresSandbox, image: "qa" }, () =>
    ctx.agent(spec.browser.key, { ...turn(spec.browser), sandboxImage: "qa" }),
  );
  if (browser?.success) synthVars[spec.browser.outputVar] = browser.output;

  // The reports are vars, never template text: `{{…}}` in them stays literal.
  const synth = await phase(ctx, spec.synth.key, spec.synth.messages, () => ctx.agent(spec.synth.key, { ...turn(spec.synth), vars: synthVars }));
  if (!synth.success) return turnFailed(spec.synth.key, synth);
  // `final_message: "{{synthesisResult}}"`: the output as a var, never the template.
  await postFinal(ctx, "final", synth.output.trim());
  return { success: true, summary: spec.summary };
}
