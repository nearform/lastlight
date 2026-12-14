/**
 * The reviewer → fix → re-review loop as a library function (#435).
 *
 * The YAML engine needs ~200 lines of resume bookkeeping for this
 * (`scratch["rloop:<phase>"].pausedAtCycle`, re-reading a skipped review's
 * verdict from the ledger, …). Here the loop variable is ordinary control
 * flow: on replay each completed review/fix step returns its recorded result,
 * so the loop walks back to exactly where it parked.
 *
 * Step names: `<name>`, `<name>:fix:<n>`, `<name>:recheck:<n>`, the gate
 * `approval:<gate>:<n>`, and notifications under `notify:<name>:…`.
 */

import { parseReviewerVerdict, type ReviewerVerdict } from "../../core/verdict.js";
import type { AgentResult, AgentStepOptions, WorkflowContext } from "../context.js";

export interface ReviewLoopOptions {
  name: string;
  review: AgentStepOptions;
  reReview: AgentStepOptions;
  fix: AgentStepOptions;
  maxCycles: number;
  /**
   * A human gate before each fix cycle. Pass it only when the gate is enabled
   * for the run (read from `ctx.options`); absent means no gate.
   */
  approvalGate?: { gate: string; artifact?: string; message?: string };
  messages?: {
    approved?: string;
    requestChanges?: string;
    maxCycles?: string;
    fixFailed?: string;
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
  last: AgentResult;
}

export async function reviewLoop(ctx: WorkflowContext<unknown>, opts: ReviewLoopOptions): Promise<ReviewLoopResult> {
  let review = await ctx.agent(opts.name, opts.review);
  for (let cycle = 1; ; cycle++) {
    const { verdict } = parseReviewerVerdict(review.output);
    const done = (extra: Partial<ReviewLoopResult> = {}): ReviewLoopResult => ({
      verdict,
      cycles: cycle - 1,
      rejected: false,
      fixFailed: false,
      last: review,
      ...extra,
    });
    if (verdict === "APPROVED") {
      await ctx.notify(`${opts.name}:approved:${cycle}`, opts.messages?.approved ?? "Approved", { cycle });
      return done();
    }
    if (cycle > opts.maxCycles) {
      await ctx.notify(`${opts.name}:max-cycles`, opts.messages?.maxCycles ?? "Max review cycles reached", {
        maxCycles: opts.maxCycles,
      });
      return done();
    }
    if (opts.approvalGate) {
      const decision = await ctx.approval(`${opts.approvalGate.gate}:${cycle}`, {
        summary: `Reviewer requested changes (cycle ${cycle}/${opts.maxCycles}) on ${opts.name}.`,
        artifact: opts.approvalGate.artifact,
        message: opts.approvalGate.message,
      });
      if (!decision.approved) return done({ rejected: true });
    }
    await ctx.notify(`${opts.name}:request-changes:${cycle}`, opts.messages?.requestChanges ?? "Fixing", {
      cycle,
      maxCycles: opts.maxCycles,
    });
    const fix = await ctx.agent(`${opts.name}:fix:${cycle}`, { ...opts.fix, vars: { ...opts.fix.vars, fixCycle: cycle } });
    if (!fix.success) {
      await ctx.notify(`${opts.name}:fix-failed:${cycle}`, opts.messages?.fixFailed ?? "Fix failed", { cycle });
      return done({ cycles: cycle, fixFailed: true });
    }
    review = await ctx.agent(`${opts.name}:recheck:${cycle}`, {
      ...opts.reReview,
      vars: { ...opts.reReview.vars, fixCycle: cycle },
    });
  }
}
