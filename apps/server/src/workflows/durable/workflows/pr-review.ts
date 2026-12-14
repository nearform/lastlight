/**
 * `pr-review` on the durable engine (#435 Phase 2), from
 * `workflows/pr-review.yaml`: review one pull request and post one formal
 * review. Never modifies code.
 *
 * **Slice 13a ports the run with `review.analysis` OFF**, end to end:
 *
 * - `triage` (`prompts/review-triage.md`, `{{models.review-triage}}`): a
 *   RE-REVIEW only (`reviewIsRereview`, from the dispatch snapshot), and only
 *   with `review.triage.enabled`; else skipped. Its `REVIEW_DEPTH: light`
 *   marker is a typed `parse` (`parseTriageMarker`, the YAML harvest's), and
 *   the depth is the `scratch.reviewTriage` the review prompt renders (the
 *   YAML seed `{ depth: full, baseline: true }`, or `{ depth: light, light:
 *   true }`), passed to the turn as a var. Every failure means a full
 *   review; a FAILED triage still reviews and posts, then fails the run (the
 *   YAML `all_done` chain, then `anyFailed`).
 * - The evidence pipeline's fourteen phases (thirteen before `review`,
 *   `reconcile` after it), each marked skipped (the YAML's
 *   `skip_if: analysisEnabled != true`), so the run's ledger reads as the
 *   YAML run's.
 * - `review` (`prompts/review.md`, skills `pr-review` + `code-review`,
 *   `{{models.review}}` / `{{variants.review}}`): writes
 *   `.lastlight/pr-review/findings.json`, under the YAML `command_policy`
 *   (installs allowed, the suite and the host blocked). A failed review posts
 *   nothing (`post-review`'s `none_failed`).
 * - `post-review`, split into three steps (design rule 4): **plan** (decide,
 *   anchor, rank; no GitHub writes), **publish** (idempotent: before each POST
 *   it reads the head's reviews and posts nothing when this run's review is
 *   already there, so a retry after a crash that landed the POST but not its
 *   record never double-posts), **ledger** (the PR's review ledger onto the
 *   row; a no-op with analysis off). All three are the YAML engine's own
 *   `post-review` code, reached as app effects (`lib/review-effects.ts`).
 *
 * **The 13b seam: `review.analysis` ON.** Dispatch REFUSES it
 * ({@link dispatchRefusal}, checked in `dispatchWorkflow` before any gate or
 * write), and `run` refuses it again as a backstop ({@link ANALYSIS_NOT_PORTED}),
 * so nothing ever runs the light path on a deployment that asked for the
 * pipeline. Slice 13b replaces the refusal with the pipeline (survey in one
 * step over `cache/unit-survey/`, the site fan-out in one `sandboxSession`,
 * units / units-ingest, reconcile) between triage and post-review, where
 * {@link skipAnalysisPhases} stands now.
 *
 * Dispatch (shared with the YAML branch, `engine/pr-dispatch.ts`): the PR
 * gate (`resolveReviewTrigger`: mode, draft, dedup, supersede) decides BEFORE
 * the run exists, so no skip path runs inside the port; the checkout pins
 * the PR head (`policy.prepopulatePrHeadRef`, a fork through `headFetchRef`);
 * the snapshot's projection (`prState`, `explicitRequest`, `headSha`,
 * `reviewIsRereview`, `priorReview*`, `ciSection`, …) is in the vars, which
 * is where `resolveReviewPost` reads the dispatch-time review from. The
 * `last-light/review` check is opened and bound to the row when it is
 * created, and concluded from the row's terminal transition.
 *
 * No park point (a usage limit parks inside `ctx.agent`), so a step rename
 * never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { Json, WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { modelFor, variantFor, type DurableConfigView } from "./config-view.js";
import { phaseNote } from "../lib/phase-notes.js";
import { turnFailed } from "../lib/phase.js";
import { PR_HARVEST_HOOK } from "../lib/fix-loop.js";
import {
  REVIEW_LEDGER_EFFECT,
  REVIEW_PLAN_EFFECT,
  REVIEW_PUBLISH_EFFECT,
  type ReviewLedgerArgs,
  type ReviewPlan,
  type ReviewPlanArgs,
  type ReviewPublishResult,
} from "../lib/review-effects.js";
import { parseTriageMarker, type ReviewTriageScratch } from "../../../engine/review-triage.js";

export const options = z.object({
  triageModel: z.string().default(""),
  triageVariant: z.string().default(""),
  reviewModel: z.string().default(""),
  reviewVariant: z.string().default(""),
  /** `models["review-summary"] || models.default`: the posted summary under the attention boundary (analysis on). */
  summaryModel: z.string().default(""),
  /** `review.triage`: the depth pass on a re-review. Off without a review block (the YAML's `triageEnabled: "false"`). */
  triage: z
    .object({ enabled: z.boolean().default(false), timeoutSeconds: z.number().int().nonnegative().default(0) })
    .default({ enabled: false, timeoutSeconds: 0 }),
  /** `review.analysis.enabled` (operator-only). Refused at dispatch until slice 13b. */
  analysisEnabled: z.boolean().default(false),
  /** `review.trigger`: `post-review`'s stale guard never drops a review under `on-request`. */
  trigger: z.enum(["eager", "after-checks", "on-request"]).default("on-request"),
  /** `review.generatedPaths`: a push touching only these is not material (the stale guard). */
  generatedPaths: z.array(z.string()).default([]),
});

export type PrReviewOptions = z.output<typeof options>;

/**
 * Models and variants as the YAML engine resolves them; the review policy
 * from the run's EFFECTIVE (repo-clamped) `review:` block, frozen. (The YAML
 * post-review reads the stale guard's `trigger` / `generatedPaths` off the
 * OPERATOR's block at post time; the frozen effective block is the one the
 * dispatch gate decided with, so the guard and the gate agree.)
 */
export function configLayer(cfg: DurableConfigView): Partial<PrReviewOptions> {
  return {
    triageModel: modelFor(cfg, "review-triage", "triage"),
    triageVariant: variantFor(cfg, undefined, "triage"),
    reviewModel: modelFor(cfg, "review", "review"),
    reviewVariant: variantFor(cfg, "review", "review"),
    summaryModel: modelFor(cfg, undefined, "review-summary"),
    ...(cfg.review
      ? {
          triage: { enabled: cfg.review.triage.enabled, timeoutSeconds: cfg.review.triage.timeoutSeconds },
          analysisEnabled: cfg.review.analysis.enabled,
          trigger: cfg.review.trigger,
          generatedPaths: [...cfg.review.generatedPaths],
        }
      : {}),
  };
}

/** The typed refusal for `review.analysis` on, until slice 13b ports the evidence pipeline. */
export const ANALYSIS_NOT_PORTED =
  "pr-review with review.analysis.enabled is not ported to the durable engine yet (#435 slice 13b); run it on the YAML engine";

/** Dispatch refuses what the port cannot run yet (`durableDispatchRefusal`). */
export function dispatchRefusal(cfg: DurableConfigView): string | undefined {
  return cfg.review?.analysis.enabled ? ANALYSIS_NOT_PORTED : undefined;
}

/** The `review` phase's YAML `command_policy`, with the pipeline off (`reviewInstallPolicy` absent → `allow`). */
export const REVIEW_COMMAND_POLICY = {
  install: "allow",
  test: "block",
  host: "block",
  reason:
    "This phase does not run the build, the linter or the test suite: CI already answered those, in the Context section. Cite it, or report the claim as unverified. Nothing outside the checkout counts: never search the machine for a missing dependency — stop, and leave the claim unprobed.",
} as const;

/** The YAML run's `scratch.reviewTriage` seed with the pipeline off (`reviewTriageSeed`). */
const FULL_REVIEW: ReviewTriageScratch = { depth: "full", baseline: true };
/** What the YAML harvest writes over it on `REVIEW_DEPTH: light`. */
const LIGHT_REVIEW: ReviewTriageScratch = { depth: "light", light: true };

/**
 * The evidence pipeline's phases ahead of `review`, skipped with
 * `review.analysis` off (the YAML's `analysisEnabled != true`), in
 * declaration order (`reconcile`, after `review`, is skipped there). Slice
 * 13b runs them here instead.
 */
async function skipAnalysisPhases(ctx: WorkflowContext<unknown>): Promise<void> {
  await phaseNote(ctx, "prepare", "skipped");
  await phaseNote(ctx, "facts", "skipped");
  await phaseNote(ctx, "seed", "skipped");
  await phaseNote(ctx, "units", "skipped");
  await phaseNote(ctx, "survey-units", "skipped");
  await phaseNote(ctx, "units-ingest", "skipped");
  await phaseNote(ctx, "site-plan", "skipped");
  await phaseNote(ctx, "site-review", "skipped");
  await phaseNote(ctx, "merge", "skipped");
  await phaseNote(ctx, "select", "skipped");
  await phaseNote(ctx, "site-finalize", "skipped");
  await phaseNote(ctx, "probe-plan", "skipped");
  await phaseNote(ctx, "falsify", "skipped");
}

export async function run(ctx: WorkflowContext<PrReviewOptions>, opts: PrReviewOptions = ctx.options): Promise<WorkflowOutcome> {
  // ── The 13b seam. Dispatch refuses first; this is the backstop. ──────────
  if (opts.analysisEnabled) return { success: false, summary: ANALYSIS_NOT_PORTED };

  // ── triage: how much review this push is owed (a re-review only) ────────
  let depth = FULL_REVIEW;
  let triageError: string | undefined;
  if (opts.triage.enabled && ctx.vars.reviewIsRereview === "true") {
    const triage = await ctx.agent("triage", {
      prompt: "prompts/review-triage.md",
      model: opts.triageModel || undefined,
      variant: opts.triageVariant || undefined,
      ...(opts.triage.timeoutSeconds > 0 ? { timeoutSeconds: opts.triage.timeoutSeconds } : {}),
      access: "review-write",
      turnHook: PR_HARVEST_HOOK,
      deferPhaseRecord: true,
      parse: (output) => parseTriageMarker(output),
    });
    if (triage.success) {
      await phaseNote(ctx, "triage", "success", {}, undefined, "phase");
      if (triage.value === "light") depth = LIGHT_REVIEW;
    } else {
      triageError = turnFailed("triage", triage).summary;
    }
  } else {
    await phaseNote(ctx, "triage", "skipped");
  }

  await skipAnalysisPhases(ctx);

  // ── review: writes .lastlight/pr-review/findings.json ───────────────────
  const review = await ctx.agent("review", {
    prompt: "prompts/review.md",
    skills: ["pr-review", "code-review"],
    model: opts.reviewModel || undefined,
    variant: opts.reviewVariant || undefined,
    access: "review-write",
    commandPolicy: { ...REVIEW_COMMAND_POLICY },
    vars: { scratch: { reviewTriage: depth as unknown as Json } },
    turnHook: PR_HARVEST_HOOK,
    deferPhaseRecord: true,
  });
  if (!review.success) {
    await phaseNote(ctx, "reconcile", "skipped");
    await phaseNote(ctx, "post-review", "skipped");
    return turnFailed("review", review);
  }
  await phaseNote(ctx, "review", "success", {}, undefined, "phase");
  await phaseNote(ctx, "reconcile", "skipped");

  // ── post-review: plan → publish (idempotent) → ledger ───────────────────
  const planArgs: ReviewPlanArgs = {
    policy: { analysisEnabled: opts.analysisEnabled, trigger: opts.trigger, generatedPaths: [...opts.generatedPaths] },
    summaryModel: opts.summaryModel,
  };
  const plan = await ctx.effect<ReviewPlan & Json>("post-review:plan", REVIEW_PLAN_EFFECT, planArgs as unknown as Json);
  if (plan.action === "fail") {
    await phaseNote(ctx, "post-review", "failure", {}, undefined, "phase");
    return { success: false, summary: plan.error };
  }
  let summary = plan.action === "done" ? plan.summary : "";
  if (plan.action === "post") {
    const published = await ctx.effect<ReviewPublishResult & Json>("post-review:publish", REVIEW_PUBLISH_EFFECT, plan as unknown as Json);
    if (!published.success) {
      await phaseNote(ctx, "post-review", "failure", {}, undefined, "phase");
      return { success: false, summary: published.error };
    }
    summary = published.summary;
  }
  const ledgerArgs: ReviewLedgerArgs = { ledger: plan.ledger ?? null, hostRepoDir: plan.hostRepoDir ?? null };
  await ctx.effect("post-review:ledger", REVIEW_LEDGER_EFFECT, ledgerArgs as unknown as Json);
  await phaseNote(ctx, "post-review", "success", {}, undefined, "phase");

  if (triageError) return { success: false, summary: triageError };
  return { success: true, summary };
}

export const definition = defineWorkflow({
  name: "pr-review",
  version: "1",
  description: "Review a single pull request: read the diff, check for issues, and post one\nformal review. Never modifies code.\n",
  options,
  policy: { gitAccess: "review-write", workspace: "per-target-reuse", prScoped: true, prepopulatePrHeadRef: true },
  // Verbatim from the YAML (the `7db4fdb1` block: "approve this PR" is a
  // REVIEW); the router still reads the YAML's copy until the cut-over.
  classification: {
    intent: "review",
    description:
      'REVIEW — The user wants a code review. Either repo-wide ("review cliftonc/repo", "check PRs", "can you review PRs on <repo>?") OR, when the comment is a reply on a PR (ISSUE TITLE present), a request to review THIS PR: "review this", "can you review this?", "please review", "take a look at this PR", "give this a review". Asking the bot to APPROVE or sign off THIS PR is also REVIEW — "can you approve this?", "approve this PR", "please approve", "can you sign this off?", "give it a green tick" — because a review is the only way the bot approves a PR (it approves when the review finds nothing to raise). The deliverable is a formal PR review (inline comments on the diff). Prefer REVIEW over CHAT whenever there\'s a clear "review"/"take a look"/"approve this PR" request on a PR.\n',
    examples: [
      '"please review https://github.com/foo/bar/pull/42" → INTENT: REVIEW, REPO: foo/bar, ISSUE: 42, REASON: NONE',
      '"can you review this?" with ISSUE TITLE "Add HTML sanitizer for messages" → INTENT: REVIEW, REPO: NONE, ISSUE: NONE, REASON: NONE',
      '"take a look at this PR when you get a chance" with ISSUE TITLE "Port fastify adapter" → INTENT: REVIEW, REPO: NONE, ISSUE: NONE, REASON: NONE',
      '"can you approve this?" replying on an existing PR with ISSUE TITLE "fix(backend): stop formSync reverting saves" → INTENT: REVIEW, REPO: NONE, ISSUE: NONE, REASON: NONE',
    ],
  },
  chat: {
    trigger: "review PRs on owner/repo",
    summary: "Review the open PRs on a repo",
    deflect: ["review PRs on <repo>", "check open PRs"],
  },
  run: (ctx) => run(ctx),
});
