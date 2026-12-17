/**
 * `iterate` — the YAML `generic_loop` as a library function (#435).
 *
 * Run an agent up to `maxIterations` times until `until(output)` holds or the
 * `untilBash` check exits 0. Optional human gate between rounds (`approve` or
 * `reply`). Every round, retry, check and gate is its own named durable step,
 * so a resumed run re-enters the loop at the round it parked on.
 *
 * Names are the ledger labels the retired YAML engine wrote, so a durable run's
 * executions, phase ledger and gate rows read the same as a YAML run's:
 * the round `<name>_iter_<i>`, its soft-failure retry `<name>_iter_<i>_retry`
 * (`_retry_<n>` from the second), the `untilBash` check `<name>_iter_<i>_check`
 * (a `condition` bash step: the app records that it RAN, its verdict as the
 * stop reason, as the YAML `_check` row; `until` is asked first and a match
 * skips it),
 * and the gate `<name>_iter_<i>` (an approval, so recorded as
 * `approval:<name>_iter_<i>`, never clashing with the round's agent step).
 *
 * A round whose agent options set `deferPhaseRecord` gets its phase-history
 * entry from the loop (a `ledger: "phase"` note, `<name>_iter_<i>:phase`) once it
 * succeeds, under the step that ran (the round or its retry); a failed round
 * gets none, as the YAML `generic_loop` writes none.
 */

import { isTerminated } from "../../core/outcome.js";
import type { GitAccessProfile } from "../../core/types.js";
import type { AgentResult, AgentStepOptions, ApprovalDecision, BashCommand, WorkflowContext } from "../context.js";
import type { Json } from "../step.js";

/** One gate answered between rounds: the round's output and what the human said. */
export interface IterateExchange {
  iteration: number;
  /** The round's output, which the gate put to the human. */
  output: string;
  decision: ApprovalDecision;
}

export interface IterateRound {
  iteration: number;
  /** "" when `freshContext`. */
  previousOutput: string;
  /** The latest gate's reply text, if any. */
  reply?: string;
  /** Every gate answered so far, oldest first. */
  exchanges: readonly IterateExchange[];
}

export interface IterateGate {
  kind: "approve" | "reply";
  /**
   * The gate's message. A string is a template rendered over the run vars,
   * `approvalId`, `iteration` and `maxIterations`. A function gets the round
   * and returns the FINISHED text (posted as written: agent output can go in
   * it safely).
   */
  message?: string | ((round: { iteration: number; maxIterations: number; output: string }) => string);
  /**
   * The checklist step the loop shows: `awaiting` while the gate waits, back
   * to `running` once it is answered (the YAML loop re-enters `running`).
   */
  step?: string;
  /**
   * Gate after the LAST round too, as the retired YAML engine's interactive
   * loop did (its gate had no last-round check), so that round's answer is recorded in
   * `exchanges`. Default false: no gate after the last round.
   */
  afterLastRound?: boolean;
}

export interface IterateOptions<P = never> {
  name: string;
  maxIterations: number;
  /** Agent options for round `iteration` (1-based). */
  /** A `parse` here types each round's `value` (and the result's `last.value`). */
  agent: (round: IterateRound) => AgentStepOptions<P>;
  until?: (output: string) => boolean;
  untilBash?: {
    /** A template string, or a script file (`ScriptRef`). */
    command: BashCommand;
    timeoutSeconds?: number;
    /**
     * The git access the check runs with: on a pre-cloned workflow it is what
     * puts the command's cwd in the checkout (the YAML `until_bash` runs with
     * the run's access). Absent: none, the workspace root.
     */
    access?: GitAccessProfile;
  };
  freshContext?: boolean;
  onSoftFailure?: { retries: number; then: "fail" | "complete" };
  gate?: IterateGate;
}

export interface IterateResult<P = never> {
  completed: boolean;
  iterations: number;
  output: string;
  /** The last agent result (failed when the loop failed). */
  last?: AgentResult<P>;
  failed: boolean;
  /** Every gate answered, oldest first (a rejected one included). */
  exchanges: IterateExchange[];
  /** `completed` because a soft failure survived its retries under `then: "complete"`. */
  softCompleted?: boolean;
}

const MAX_PREV_OUTPUT = 32_000;

function soft(r: AgentResult<unknown>): boolean {
  return !r.success && !isTerminated(r.error) && (r.stopReason === "unknown" || r.stopReason === "error_truncated");
}

export async function iterate<P = never>(ctx: WorkflowContext<unknown>, opts: IterateOptions<P>): Promise<IterateResult<P>> {
  let previous = "";
  let reply: string | undefined;
  let last: AgentResult<P> | undefined;
  const exchanges: IterateExchange[] = [];
  for (let i = 1; i <= opts.maxIterations; i++) {
    const agentOpts = opts.agent({
      iteration: i,
      previousOutput: opts.freshContext ? "" : previous,
      reply,
      exchanges: [...exchanges],
    });
    let r = await ctx.agent(`${opts.name}_iter_${i}`, agentOpts);
    /** The step whose result `r` is: the round, or its last retry. */
    let ran = `${opts.name}_iter_${i}`;
    for (let attempt = 1; soft(r) && attempt <= (opts.onSoftFailure?.retries ?? 0); attempt++) {
      r = await ctx.agent(`${opts.name}_iter_${i}_retry${attempt > 1 ? `_${attempt}` : ""}`, agentOpts);
      ran = `${opts.name}_iter_${i}_retry${attempt > 1 ? `_${attempt}` : ""}`;
    }
    last = r;
    if (soft(r) && opts.onSoftFailure?.then === "complete") {
      return { completed: true, iterations: i, output: r.output || previous, last, failed: false, exchanges, softCompleted: true };
    }
    if (!r.success) return { completed: false, iterations: i, output: r.output, last, failed: true, exchanges };
    // A round run with `deferPhaseRecord` records its own phase entry here,
    // only once it succeeded: a failed round writes none, as the YAML loop.
    if (agentOpts.deferPhaseRecord) await ctx.notify(`${opts.name}_iter_${i}:phase`, "", undefined, { step: ran, ledger: "phase" });

    const combined = previous ? `${previous}\n${r.output}` : r.output;
    previous = combined.length > MAX_PREV_OUTPUT ? combined.slice(-MAX_PREV_OUTPUT) : combined;

    let done = opts.until ? opts.until(r.output) : false;
    if (!done && opts.untilBash) {
      const check = await ctx.bash(`${opts.name}_iter_${i}_check`, opts.untilBash.command, {
        timeoutSeconds: opts.untilBash.timeoutSeconds,
        condition: true,
        ...(opts.untilBash.access ? { access: opts.untilBash.access } : {}),
      });
      done = check.success;
    }
    if (done) return { completed: true, iterations: i, output: r.output, last, failed: false, exchanges };

    const gate = opts.gate;
    if (gate && (i < opts.maxIterations || gate.afterLastRound)) {
      const message = gate.message;
      const text =
        typeof message === "function" ? message({ iteration: i, maxIterations: opts.maxIterations, output: r.output }) : undefined;
      const vars: Record<string, Json> = { iteration: i, maxIterations: opts.maxIterations, ...(text !== undefined ? { gateText: text } : {}) };
      const decision = await ctx.approval(`${opts.name}_iter_${i}`, {
        kind: gate.kind,
        summary: `Loop ${opts.name} iteration ${i}/${opts.maxIterations} complete.`,
        ...(text !== undefined ? { message: "{{gateText}}" } : typeof message === "string" ? { message } : {}),
        vars,
        ...(gate.step ? { step: gate.step } : {}),
      });
      exchanges.push({ iteration: i, output: r.output, decision });
      if (!decision.approved) return { completed: false, iterations: i, output: r.output, last, failed: true, exchanges };
      reply = decision.reply;
      if (gate.step) await ctx.notify(`${opts.name}_iter_${i}:answered`, "", undefined, { step: gate.step, status: "running" });
    }
  }
  return { completed: false, iterations: opts.maxIterations, output: last?.output ?? "", last, failed: false, exchanges };
}
