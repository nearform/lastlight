/**
 * One YAML phase as the durable ports run it (#435 Phase 2, slice 12): the
 * checklist's start note, the phase's turn, then its success or failure note
 * (`lib/phase-notes.ts`). Every port with a checklist used to spell these
 * three notes out around each turn; {@link phase} is that boilerplate once.
 *
 * What a phase does on failure beyond its own note (the YAML chain's
 * trigger-rule skips of later steps, the run's failed outcome) stays at the
 * call site, so a port still reads top to bottom: the helper returns the
 * turn's result and the port branches on it.
 *
 * Plain functions with the step key as a LITERAL argument: the graph
 * extractor follows them like any helper, so every node keeps its name
 * (`notify:<key>:start` …) and each call adds one branch node (success or
 * failure). Not `@openworkflow-inline`, which would draw only the callback and
 * drop the notes from the graph.
 */
import type { Json, NotifyMeta, WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { phaseNote, type PhaseMessages } from "./phase-notes.js";
import { sandboxAvailable, sandboxUnavailableReason, type SandboxRequirement } from "./sandbox.js";

/** What a phase's turn returns: an agent or bash step's result. */
export interface PhaseTurn {
  success: boolean;
  output: string;
  error?: string;
  stopReason?: string;
}

export interface PhaseOptions<T> {
  /**
   * The phase's postcondition over a successful turn (a YAML
   * `requires_marker`): false takes the failure note. The caller tells the
   * two failures apart from the result.
   */
  ok?: (result: T) => boolean;
  /** The success note's vars: an `on_success` that embeds the output (`{{publishResult}}`) gets it as a var, never as the template. */
  vars?: (result: T) => Record<string, Json>;
  /** `"phase"`: the success note records the step's phase-history entry (a turn run with `deferPhaseRecord`). */
  ledger?: NotifyMeta["ledger"];
}

/**
 * Run the phase `key`: start note, `turn`, then the success note (with
 * `opts.vars` / `opts.ledger`) or, when the turn failed or `opts.ok` said no,
 * the failure note. Returns the turn's result. Pass `key` as a literal.
 */
export async function phase<T extends PhaseTurn>(
  ctx: WorkflowContext<unknown>,
  key: string,
  messages: PhaseMessages,
  turn: () => Promise<T>,
  opts: PhaseOptions<T> = {},
): Promise<T> {
  await phaseNote(ctx, key, "start", messages);
  const result = await turn();
  if (!result.success || opts.ok?.(result) === false) await phaseNote(ctx, key, "failure", messages);
  else await phaseNote(ctx, key, "success", messages, opts.vars?.(result), opts.ledger);
  return result;
}

/**
 * {@link phase} behind the YAML `requires_sandbox` / `sandbox_image` gate
 * ({@link sandboxAvailable}, the recorded `<key>:available` step): where the
 * phase cannot run it is marked skipped with `on_skipped_done` and the result
 * is `undefined`, a skip, never a failure. Pass `key` as a literal.
 */
export async function phaseIfAvailable<T extends PhaseTurn>(
  ctx: WorkflowContext<unknown>,
  key: string,
  messages: PhaseMessages,
  requirement: SandboxRequirement,
  turn: () => Promise<T>,
): Promise<T | undefined> {
  if (await sandboxAvailable(ctx, key, requirement)) return phase(ctx, key, messages, turn);
  // `{{skipReason}}` in the skip message says why (#509). Read here rather
  // than recorded: only the notify step below consumes it, and that step is
  // recorded, so a replay never re-reads the host.
  const skipReason = (ctx.host && sandboxUnavailableReason(ctx.host, requirement)) || "not available on this host";
  await phaseNote(ctx, key, "skipped", messages, { skipReason });
  return undefined;
}

/** A failed turn as the run's outcome: its error, else `<step> failed (<stopReason>)`. */
export function turnFailed(step: string, result: { error?: string; stopReason?: string }): WorkflowOutcome {
  return { success: false, summary: result.error || `${step} failed (${result.stopReason ?? "unknown"})` };
}
