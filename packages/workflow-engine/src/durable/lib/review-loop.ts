/**
 * The reviewer → fix → re-review loop as a library function (#435).
 *
 * The YAML engine needs ~200 lines of resume bookkeeping for this
 * (`scratch["rloop:<phase>"].pausedAtCycle`, re-reading a skipped review's
 * verdict from the ledger, …). Here the loop variable is ordinary control
 * flow: on replay each completed review/fix step returns its recorded result,
 * so the loop walks back to exactly where it parked.
 *
 * Step names are the labels the retired YAML engine wrote, so the executions rows
 * and the phase history match a YAML run's: `<name>`, `<name>_fix_<n>`,
 * `<name>_recheck_<n>`; the gate `approval:<gate>:<n>`; notifications under
 * `notify:<name>:…`.
 *
 * Messages follow the YAML `loop.messages` block. With `step` (a key of the
 * definition's checklist) they drive the checklist as the YAML loop's reporter
 * does: the first review transitions `step`; each fix and re-review is a row
 * of its own, inserted above the checklist's last step (`<step>_fix_<n>`
 * "Fix (cycle n)", `<step>_recheck_<n>` "<label> (cycle n+1)"); a fix-cycle
 * gate holds the current review's row. Each review and each successful fix
 * also records its phase-history entry (`ledger: "phase"`; the turns defer
 * theirs), so a failed fix records none, as on the YAML path. Without `step`
 * they are plain notes, and only the four the loop always sent (approved,
 * request-changes, max-cycles, fix-failed) are sent.
 *
 * Every review and re-review turn asks for `verdictFallback`: a soft turn with
 * no `VERDICT:` marker recovers its verdict from `reviewer-verdict.md` when
 * the app wires a reader (the YAML loop's `verdictReader`).
 *
 * A review or re-review turn that didn't complete (it failed, even after the
 * file fallback, or it ended without a verdict: no marker, nothing the loose
 * parse reads as one, no verdict file it wrote) is run once more
 * (`<review step>_retry`): a provider error or a timeout is often transient.
 * The retry is told why the attempt failed (the error, capped, or that it gave
 * no verdict), never what it decided, so it can learn from the failure but
 * reviews afresh. If that fails too, the loop
 * ends with `reviewIncomplete` (#655): its row failed, no phase-history entry,
 * no fix. A failed turn's output is not a review, and reading a verdict from
 * it turned a crashed reviewer into REQUEST_CHANGES (a fix cycle on findings
 * nobody made, whose next re-review happened to act as the retry) or, by
 * chance, into APPROVED. A review that FINISHED and found problems is
 * REQUEST_CHANGES and fixed as ever.
 */

import { hasReviewerVerdict, parseReviewerVerdict, type ReviewerVerdict } from "../../core/verdict.js";
import type { AgentResult, AgentStepOptions, NotifyMeta, WorkflowContext } from "../context.js";
import type { Json } from "../step.js";

export interface ReviewLoopOptions {
  name: string;
  review: AgentStepOptions;
  reReview: AgentStepOptions;
  fix: AgentStepOptions;
  maxCycles: number;
  /**
   * A human gate before each fix cycle. Pass it only when the gate is enabled
   * for the run (read from `ctx.options`); absent means no gate. `message` is
   * rendered with `{ cycle, maxCycles, gateKey }` plus `vars`.
   */
  approvalGate?: { gate: string; artifact?: string; message?: string; vars?: Record<string, Json> };
  /** The checklist step the loop's messages transition (see the module header). */
  step?: string;
  /** The step's checklist label, for the re-review rows (`<label> (cycle <n>)`); default the step key. */
  stepLabel?: string;
  /** The YAML `loop.messages` (`on_cycle_start` → `cycleStart`, …), rendered with `{ cycle, maxCycles }`. */
  messages?: {
    cycleStart?: string;
    approved?: string;
    requestChanges?: string;
    fixStart?: string;
    maxCycles?: string;
    /** With `step`, also posted as a note beside the checklist (the YAML `alsoNote`). */
    maxCyclesNote?: boolean;
    fixFailed?: string;
    /** A review or re-review turn failed, and so did its retry (#655), rendered with `{ cycle, maxCycles }`. */
    reviewIncomplete?: string;
  };
}

export interface ReviewLoopResult {
  verdict: ReviewerVerdict;
  /** Fix cycles that ran. */
  cycles: number;
  /** True when a human rejected a fix-cycle gate. */
  rejected: boolean;
  /** True when a fix turn failed and the loop stopped. */
  fixFailed: boolean;
  /**
   * True when a review or re-review turn failed, and so did its retry, and the
   * loop stopped (#655): the review didn't complete, so `verdict` is
   * REQUEST_CHANGES and `last` is the failed retry (its `error` says why). Not
   * a review that found problems: that's a REQUEST_CHANGES verdict.
   */
  reviewIncomplete: boolean;
  last: AgentResult;
}

export async function reviewLoop(ctx: WorkflowContext<unknown>, opts: ReviewLoopOptions): Promise<ReviewLoopResult> {
  const max = opts.maxCycles;
  const step = opts.step;
  // With a checklist step, each review and fix is its own row and records its
  // own phase-history entry (the YAML `persistPhase`), so the turns defer
  // theirs: a failed fix records none, as on the YAML path.
  const turn = (o: AgentStepOptions, review: boolean): AgentStepOptions => ({
    ...o,
    ...(review ? { verdictFallback: true } : {}),
    ...(step ? { deferPhaseRecord: true } : {}),
  });
  /** A review turn that gave a verdict: it succeeded and its output carries one (#655). */
  const completed = (r: AgentResult) => r.success && hasReviewerVerdict(r.output);
  /**
   * The retry of a review that didn't complete: the same options, plus a note
   * on why the attempt failed (not what it said, so it reviews afresh).
   */
  const retry = (o: AgentStepOptions, failed: AgentResult): AgentStepOptions => ({
    ...o,
    appendPrompt: async (env) => {
      const own = o.appendPrompt ? await o.appendPrompt(env) : "";
      return [own, retryNote(failed)].filter(Boolean).join("\n\n");
    },
  });
  /** The checklist row of cycle `c`'s review: the step itself, then `<step>_recheck_<c-1>`. */
  const reviewKey = (c: number) => (c === 1 ? step! : `${step}_recheck_${c - 1}`);
  const note = (key: string, message: string, vars: Record<string, Json>, meta?: NotifyMeta) =>
    ctx.notify(key, message, vars, step ? meta : undefined);

  if (step) await ctx.notify(`${opts.name}:cycle-start:1`, opts.messages?.cycleStart ?? "", { cycle: 1, maxCycles: max }, { step, status: "running" });
  let review = await ctx.agent(opts.name, turn(opts.review, true));
  if (!completed(review)) review = await ctx.agent(`${opts.name}_retry`, retry(turn(opts.review, true), review));
  for (let cycle = 1; ; cycle++) {
    const rowKey = step ? reviewKey(cycle) : "";
    if (!completed(review)) {
      await note(`${opts.name}:review-incomplete:${cycle}`, opts.messages?.reviewIncomplete ?? "Reviewer couldn't finish", { cycle, maxCycles: max }, {
        step: rowKey,
        status: "failed",
      });
      return { verdict: "REQUEST_CHANGES", cycles: cycle - 1, rejected: false, fixFailed: false, reviewIncomplete: true, last: review };
    }
    const { verdict } = parseReviewerVerdict(review.output);
    const done = (extra: Partial<ReviewLoopResult> = {}): ReviewLoopResult => ({
      verdict,
      cycles: cycle - 1,
      rejected: false,
      fixFailed: false,
      reviewIncomplete: false,
      last: review,
      ...extra,
    });
    if (verdict === "APPROVED") {
      await note(`${opts.name}:approved:${cycle}`, opts.messages?.approved ?? "Approved", { cycle }, { step: rowKey, status: "done", ledger: "phase" });
      return done();
    }
    if (cycle > max) {
      const vars = { cycle: max, maxCycles: max };
      const message = opts.messages?.maxCycles ?? "Max review cycles reached";
      await note(`${opts.name}:max-cycles`, message, vars, { step: rowKey, status: "blocked", ledger: "phase" });
      if (step && opts.messages?.maxCyclesNote) await ctx.notify(`${opts.name}:max-cycles:note`, message, vars);
      return done();
    }
    // The review's phase entry, before any gate (the YAML order: the review is
    // recorded, then the run pauses).
    if (step) await ctx.notify(`${opts.name}:reviewed:${cycle}`, "", undefined, { step: rowKey, ledger: "phase" });
    if (opts.approvalGate) {
      const decision = await ctx.approval(`${opts.approvalGate.gate}:${cycle}`, {
        summary: `Reviewer requested changes (cycle ${cycle}/${max}) on ${opts.name}.`,
        artifact: opts.approvalGate.artifact,
        message: opts.approvalGate.message,
        vars: { ...opts.approvalGate.vars, cycle, maxCycles: max, gateKey: opts.approvalGate.gate },
        ...(step ? { step: rowKey } : {}),
      });
      if (!decision.approved) return done({ rejected: true });
    }
    await note(`${opts.name}:request-changes:${cycle}`, opts.messages?.requestChanges ?? "Fixing", { cycle, maxCycles: max }, { step: rowKey, status: "done" });
    const fixKey = `${step}_fix_${cycle}`;
    if (step) {
      await ctx.notify(`${opts.name}:fix-start:${cycle}`, opts.messages?.fixStart ?? "", { cycle, maxCycles: max }, {
        step: fixKey,
        status: "running",
        insert: { label: `Fix (cycle ${cycle})` },
      });
    }
    const fix = await ctx.agent(`${opts.name}_fix_${cycle}`, turn({ ...opts.fix, vars: { ...opts.fix.vars, fixCycle: cycle } }, false));
    if (!fix.success) {
      await note(`${opts.name}:fix-failed:${cycle}`, opts.messages?.fixFailed ?? "Fix failed", { cycle, maxCycles: max }, { step: fixKey, status: "failed" });
      return done({ cycles: cycle, fixFailed: true });
    }
    if (step) {
      await ctx.notify(`${opts.name}:fixed:${cycle}`, "", undefined, { step: fixKey, status: "done", ledger: "phase" });
      await ctx.notify(`${opts.name}:cycle-start:${cycle + 1}`, opts.messages?.cycleStart ?? "", { cycle: cycle + 1, maxCycles: max }, {
        step: reviewKey(cycle + 1),
        status: "running",
        insert: { label: `${opts.stepLabel ?? step} (cycle ${cycle + 1})` },
      });
    }
    const reReview = turn({ ...opts.reReview, vars: { ...opts.reReview.vars, fixCycle: cycle } }, true);
    review = await ctx.agent(`${opts.name}_recheck_${cycle}`, reReview);
    if (!completed(review)) review = await ctx.agent(`${opts.name}_recheck_${cycle}_retry`, retry(reReview, review));
  }
}

/** Most of a failed attempt's error a retry is told. */
const RETRY_REASON_MAX = 300;

/**
 * What a review's retry is told about the attempt that didn't complete: why
 * (its error, capped, or that it gave no verdict), never its output.
 */
export function retryNote(failed: Pick<AgentResult, "success" | "error" | "stopReason">): string {
  const raw = failed.success ? "" : (failed.error || failed.stopReason || "").replace(/\s+/g, " ").trim();
  const capped = raw.length > RETRY_REASON_MAX ? `${raw.slice(0, RETRY_REASON_MAX)}…` : raw;
  const why = failed.success ? "it ended without a verdict (no `VERDICT:` line)" : capped ? `it failed: ${capped}` : "it failed";
  return [
    `NOTE: a previous attempt at this review didn't complete — ${why}.`,
    "Review from scratch: don't rely on anything that attempt may have left. If a reviewer-verdict.md is already there, it may be from that attempt, so write it fresh.",
    "End with the VERDICT line your instructions ask for.",
  ].join(" ");
}
