/**
 * The fix family's shape on the durable engine (#435 Phase 2): `pr-fix` and
 * `dependabot-ci-fix` are one `diagnose` turn, then a `fix` loop gated on the
 * diagnosis. Both ports call {@link diagnoseThenFix} with their own prompt,
 * messages and diagnose guard; the step names here are literals, so the graph
 * extractor names every node.
 *
 * How it works (the step and ledger names are kept from the deleted YAML
 * workflows, so a run's history reads as it always did):
 *
 * - **The markers are typed parses.** `diagnose` parses its
 *   `DIAGNOSIS_COMPLETE` line (`parseDiagnosisMarker`), each fix round its
 *   `CI_FIX_COMPLETE` line (`parseFixOutcomeMarker`). Parsing runs over the
 *   RECORDED output, so it needs no step of its own and a parser fix reaches a
 *   parked run. The `skip_if` rows read the parsed class, never the raw
 *   output.
 * - **The harvest is the turn hook.** Every turn names
 *   {@link PR_HARVEST_HOOK}: core's `harvestFixMarkers`, run INSIDE the agent
 *   step once the turn ends (the YAML `onPhaseEnd`). It writes the markers to
 *   `scratch.fixMarkers`, DRAINS the PR journal (`.git/lastlight-notes`) and
 *   READS the push gate (`.git/lastlight-verify.sh`) onto the same slot, from
 *   the run row's checkout, where the next dispatch's snapshot
 *   (`priorAttempts`, `notes`, the attempt counter) and the admin panel read
 *   them. Inside the step, so a replay never drains twice.
 * - **`skip_if` is control flow.** The fix is skipped (a non-failing skip,
 *   `on_skipped_done`) when the diagnosis class is in `skipClasses`. The
 *   `flaky` row is dropped when the dispatch promoted it (`skipFlaky: false`,
 *   `isFlakyPromoted` over `fix.maxFlakyDeferrals`).
 * - **The loop is `iterate`.** At most `maxIterations` (`fix.localIterations`)
 *   rounds; `until` (`outcome=pushed tried=`) is asked first and a match skips
 *   the push gate; otherwise `until_bash` (the script file
 *   {@link PUSH_GATE_SCRIPT}) runs the agent's gate in the checkout under `gateTimeoutSeconds` (`gate.timeoutSeconds`, which on a
 *   `generic_loop` phase bounds only the check), recorded as the YAML
 *   `fix_iter_N_check` row. Each round defers its phase-history entry and
 *   `iterate` records it once the round succeeds: a failed round writes none,
 *   as on the YAML path. Out of rounds is a failed STEP but not a failed run
 *   (`gave-up` is an outcome); a round that fails (soft or hard: no
 *   `on_soft_failure`) fails the run.
 * - **`requires_marker`.** `diagnose` without `DIAGNOSIS_COMPLETE:` fails the
 *   run; the fix's LAST round without `CI_FIX_COMPLETE:` fails it too, after
 *   the loop's own note, as the YAML loop checks its postcondition last.
 *
 * The model escalation (`models["pr-fix-retry"]` above
 * `fix.escalateModelAfterAttempt`) is resolved at dispatch into `fixModel`.
 * Nothing here escalates the PR: a terminal skip is the dispatch gate's
 * (`pr-escalation.ts`).
 */

import { z } from "zod";
import { iterate } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { parseDiagnosisMarker, parseFixOutcomeMarker, type DiagnosisMarker } from "../../../engine/fix-markers.js";
import { modelFor, variantFor, type DurableConfigView } from "../config-view.js";
import { phaseNote, type PhaseMessages } from "./phase-notes.js";
import { phase, turnFailed } from "./phase.js";

/** The turn hook core wires (`services.ts`): the YAML `onPhaseEnd` marker/journal/gate harvest. */
export const PR_HARVEST_HOOK = "pr-harvest";

/** The `diagnose` sign-off, with its colon (the YAML `requires_marker`). */
export const DIAGNOSE_MARKER = "DIAGNOSIS_COMPLETE:";
/** The `fix` sign-off, with its colon (the YAML `requires_marker`). */
export const FIX_MARKER = "CI_FIX_COMPLETE:";
/** The YAML `generic_loop.until`: `output.contains('outcome=pushed tried=')`. */
export const UNTIL_PUSHED = "outcome=pushed tried=";
/** The YAML `generic_loop.until_bash`, as a script file (`workflows/scripts/fix/push-gate.sh`; no parameters). */
export const PUSH_GATE_SCRIPT = "fix/push-gate.sh";
/** The fix phase's `skip_if` classes, in the YAML's order (`flaky` is the promotable one). */
export const FIX_SKIP_CLASSES = ["flaky", "infra-dependent", "upstream-broken"] as const;

export const fixOptions = z.object({
  diagnoseModel: z.string().default(""),
  diagnoseVariant: z.string().default(""),
  /** `models["pr-fix"]`, escalated to `models["pr-fix-retry"]` at dispatch when due. */
  fixModel: z.string().default(""),
  fixVariant: z.string().default(""),
  /** `fix.localIterations` (the YAML's legacy `default: 2`). */
  maxIterations: z.number().int().positive().default(2),
  /** `gate.timeoutSeconds`: bounds each push-gate check. 0 = the executor's command default. */
  gateTimeoutSeconds: z.number().int().nonnegative().default(0),
  /** Skip the fix on a `flaky` diagnosis; false once the dispatch promoted it (`fix.maxFlakyDeferrals`). */
  skipFlaky: z.boolean().default(true),
});

export type FixOptions = z.output<typeof fixOptions>;

/**
 * Both phases' models through `modelFor` (`config-view.ts`): `{{models.diagnose}}`
 * (phase `diagnose`) and `{{models.pr-fix}}` (phase `fix`), each falling back
 * to the phase name's key, then the default; neither declares `variant:`, so
 * `variants.<phase> || variants.default`. The budgets and the flaky promotion
 * come from the run's effective `fix:` / `gate:` blocks.
 */
export function fixConfigLayer(cfg: DurableConfigView): Partial<FixOptions> {
  // Each call names the YAML phase's template key and phase name: the YAML
  // engine's fallback chain (`modelFor` / `variantFor`, config-view.ts).
  return {
    diagnoseModel: modelFor(cfg, "diagnose", "diagnose"),
    diagnoseVariant: variantFor(cfg, undefined, "diagnose"),
    fixModel: modelFor(cfg, "pr-fix", "fix"),
    fixVariant: variantFor(cfg, undefined, "fix"),
    ...(cfg.fix ? { maxIterations: cfg.fix.localIterations } : {}),
    ...(cfg.gate ? { gateTimeoutSeconds: cfg.gate.timeoutSeconds } : {}),
    skipFlaky: cfg.flakyPromoted !== true,
  };
}

export interface FixLoopSpec {
  diagnoseMessages: PhaseMessages;
  fixMessages: PhaseMessages;
  /** The fix rounds' prompt. */
  fixPrompt: string;
  /** The diagnose phase's own `skip_if` (dependabot-ci-fix: the PR is not red, only merge-blocked). */
  skipDiagnose?: boolean;
  /**
   * The fix rounds' `mustSucceed` (pr-fix: `github_publish`, #634). Unset for
   * dependabot-ci-fix, whose bot-owned branches `github_publish` refuses by
   * design: the agent may hit that refusal and then rightly take the bot's
   * own update route instead.
   */
  mustSucceed?: readonly string[];
}

/** The YAML `skip_if` over `scratch.fixMarkers.diagnosis.class`, with the run's promotion applied. */
export function skipsFix(diagnosis: DiagnosisMarker | null | undefined, skipFlaky: boolean): boolean {
  const cls = diagnosis?.class;
  if (!cls) return false;
  if (cls === "flaky") return skipFlaky;
  return (FIX_SKIP_CLASSES as readonly string[]).includes(cls);
}

const noMarker = (marker: string): WorkflowOutcome => ({
  success: false,
  summary: `phase produced no outcome — missing completion marker "${marker}"`,
});

export async function diagnoseThenFix(ctx: WorkflowContext<unknown>, opts: FixOptions, spec: FixLoopSpec): Promise<WorkflowOutcome> {
  // ── diagnose ──────────────────────────────────────────────────────────────
  let diagnosis: { output: string; marker: DiagnosisMarker | null } | undefined;
  if (spec.skipDiagnose) {
    await phaseNote(ctx, "diagnose", "skipped", spec.diagnoseMessages);
  } else {
    const hasMarker = (r: { output: string }) => r.output.includes(DIAGNOSE_MARKER);
    const d = await phase(
      ctx,
      "diagnose",
      spec.diagnoseMessages,
      () =>
        ctx.agent("diagnose", {
          prompt: "prompts/diagnose-ci.md",
          skills: ["fixing"],
          model: opts.diagnoseModel || undefined,
          variant: opts.diagnoseVariant || undefined,
          access: "repo-write",
          deferPhaseRecord: true,
          turnHook: PR_HARVEST_HOOK,
          parse: (output) => parseDiagnosisMarker(output),
        }),
      { ok: hasMarker, ledger: "phase" },
    );
    if (!d.success || !hasMarker(d)) {
      await phaseNote(ctx, "fix", "skipped");
      return d.success ? noMarker(DIAGNOSE_MARKER) : turnFailed("diagnose", d);
    }
    diagnosis = { output: d.output, marker: d.value ?? null };
  }

  // ── fix: skipped on a stopping class ──────────────────────────────────────
  if (skipsFix(diagnosis?.marker, opts.skipFlaky)) {
    await phaseNote(ctx, "fix", "skipped", spec.fixMessages);
    return { success: true, summary: `fix skipped: diagnosis class ${diagnosis?.marker?.class}` };
  }

  // ── fix: the gated loop ───────────────────────────────────────────────────
  const maxIterations = opts.maxIterations;
  await phaseNote(ctx, "fix", "start", spec.fixMessages, { iteration: 0, maxIterations });
  const loop = await iterate(ctx, {
    name: "fix",
    maxIterations,
    agent: ({ iteration, previousOutput }) => ({
      prompt: spec.fixPrompt,
      skills: ["fixing", "building"],
      model: opts.fixModel || undefined,
      variant: opts.fixVariant || undefined,
      access: "repo-write",
      ...(spec.mustSucceed ? { mustSucceed: spec.mustSucceed } : {}),
      // `iterate` records a round's phase entry once it succeeds, so a failed
      // round writes none, as the YAML loop.
      deferPhaseRecord: true,
      turnHook: PR_HARVEST_HOOK,
      parse: (output) => parseFixOutcomeMarker(output),
      vars: {
        iteration,
        maxIterations,
        previousOutput,
        // `output_var: diagnosis`: absent when diagnose was skipped.
        ...(diagnosis ? { phaseOutputs: { diagnosis: diagnosis.output } } : {}),
      },
    }),
    until: (output) => output.includes(UNTIL_PUSHED),
    untilBash: { command: { script: PUSH_GATE_SCRIPT }, timeoutSeconds: opts.gateTimeoutSeconds || undefined, access: "repo-write" },
  });
  const iteration = loop.iterations;
  if (loop.failed) {
    await phaseNote(ctx, "fix", "failure", spec.fixMessages, { iteration });
    return turnFailed(`fix_iter_${iteration}`, loop.last ?? {});
  }
  if (loop.completed) await phaseNote(ctx, "fix", "success", spec.fixMessages, { iteration, maxIterations });
  else await phaseNote(ctx, "fix", "failure", spec.fixMessages, { iteration, maxIterations });
  // The postcondition, on the last round's output, after the loop's own note.
  if (!loop.output.includes(FIX_MARKER)) {
    await ctx.notify("fix:no-marker", spec.fixMessages.onFailure ?? "", { iteration, maxIterations }, { step: "fix", status: "failed" });
    return noMarker(FIX_MARKER);
  }
  return loop.completed
    ? { success: true, summary: `fix complete after ${iteration} iteration(s)` }
    : { success: true, summary: `fix ran ${iteration} iteration(s) without meeting its condition` };
}
