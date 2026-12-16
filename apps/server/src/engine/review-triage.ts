/**
 * The review DEPTH marker — parsed, and harvested onto the run's scratch
 * (issue #378).
 *
 * `prompts/review-triage.md` asks the triage phase to end with exactly one
 * machine-readable line:
 *
 * ```
 * REVIEW_DEPTH: full | light
 * ```
 *
 * That one line is the whole tier mechanism. The durable `pr-review` port
 * (`src/workflows/durable/workflows/pr-review.ts`) parses it with
 * {@link parseTriageMarker} and skips the evidence pipeline on `light`; the
 * depth reaches `prompts/review.md` as `{{scratch.reviewTriage.*}}` in the
 * review step's vars, in the {@link ReviewTriageScratch} shape below. (The
 * retired YAML engine wrote it to the run row's `scratch` instead, through
 * {@link harvestReviewTriage}; that helper, {@link reviewTriageSeed} and
 * {@link readReviewTriage} are now exercised only by their tests.)
 *
 * Modelled on the pure/impure split of `./fix-markers.ts` + `./fix-harvest.ts`,
 * and it inherits both traps that module's header documents:
 *
 * - **`phase` is a LABEL, not a phase name.** A loop iteration arrives as
 *   `triage_iter_1`, a soft retry as `triage_iter_1_retry`. Nothing here keys
 *   on the label — the marker line is self-identifying, so every phase of the
 *   run is scanned and the LAST marker wins, which is also the right answer for
 *   a loop.
 * - **`mergeScratch` is a TOP-LEVEL shallow merge.** The namespace is written
 *   whole, never patched leaf-by-leaf.
 *
 * ## Why `light` REPLACES the namespace
 *
 * The seed is `{ depth: "full", baseline: true }` (the port's `FULL_REVIEW`),
 * and exactly one of `baseline` / `light` must be true so exactly one arm of
 * `prompts/review.md` renders — the template engine has no `else` and no
 * nesting, so mutually exclusive keys are how a choice is expressed. Writing
 * `{ depth: "light", light: true }` over the seed clears `baseline` — and
 * `skipReview` — by replacement.
 *
 * ## Failure direction
 *
 * Every one of them is "full review". A malformed marker, an unrecognised
 * value, a phase that emitted nothing, a harvest that threw — all leave the
 * dispatch-time seed standing.
 */

import type { StateDb } from "../state/db.js";
import { logger } from "../logging/logger.js";

const log = logger("review-triage");

/** The `scratch` key the review prompt reads the depth under. */
export const REVIEW_TRIAGE_SCRATCH_KEY = "reviewTriage";

/** How much review the rest of the run owes. */
export type ReviewDepth = "full" | "light";

/** The namespace as it sits on `workflow_runs.scratch`. */
export interface ReviewTriageScratch {
  /** What the seven analysis phases' `skip_if` compares against. */
  depth: ReviewDepth;
  /** Render the light single-pass arm of `prompts/review.md`. */
  light?: boolean;
  /** Render the whole-review arm — the one a full review runs when `review` does. */
  baseline?: boolean;
  /**
   * Skip the `review` phase: the pipeline is on, so `site-finalize` writes
   * findings.json. Read by `review`'s
   * `skip_if: "scratch.reviewTriage.skipReview == true"`.
   *
   * It lives HERE, not on the render context, because the skip is "pipeline
   * on AND not light", `skip_if` lists are OR-ed, and `light` is only known
   * mid-run. The light harvest replaces the whole namespace, which drops this
   * flag — so a light review always runs `review`, the only phase that then
   * writes findings.json. Absent reads as false: every failure direction runs
   * the review pass.
   */
  skipReview?: boolean;
}

/**
 * The dispatch-time seed — `{ depth: "full", baseline: true }`, and
 * `skipReview` when the pipeline is on. Pure over the render context's string
 * projection `analysisEnabled` (from `specContext`), read the way the phases'
 * own guards read it.
 */
export function reviewTriageSeed(ctx: Record<string, unknown>): ReviewTriageScratch {
  const on = (v: unknown) => v === "true" || v === true;
  const seed: ReviewTriageScratch = { depth: "full", baseline: true };
  if (on(ctx.analysisEnabled)) seed.skipReview = true;
  return seed;
}

/**
 * The one marker line, or `null` when the output carries none.
 *
 * Never throws — this is agent output, which is to say untrusted text produced
 * under time pressure by a language model. Case-insensitive on the value and
 * tolerant of surrounding whitespace, because those are transcription slips
 * rather than decisions; an unrecognised value is `null`, never coerced, so
 * `REVIEW_DEPTH: lightweight` cannot become a `light` review.
 *
 * The LAST marker in the output wins. A model that reasons out loud may mention
 * the line before it emits it, and the prompt asks for it at the end.
 */
export function parseTriageMarker(output: string): ReviewDepth | null {
  if (typeof output !== "string" || !output) return null;
  let found: ReviewDepth | null = null;
  const re = /^[^\S\r\n]*REVIEW_DEPTH:[^\S\r\n]*([A-Za-z]+)/gm;
  for (const m of output.matchAll(re)) {
    const value = (m[1] ?? "").toLowerCase();
    if (value === "full" || value === "light") found = value;
  }
  return found;
}

/**
 * Read a run row's triage namespace, or `null` when it has none.
 *
 * `null` — "nothing seeded here" — is distinguishable from a seeded `full`, and
 * both mean the same thing to every consumer: run everything. Tolerates every
 * shape the scratch column can hold, including rows written before this key
 * existed.
 */
export function readReviewTriage(
  run: { scratch?: Record<string, unknown> | null } | null | undefined,
): ReviewTriageScratch | null {
  const slot = run?.scratch?.[REVIEW_TRIAGE_SCRATCH_KEY];
  if (!slot || typeof slot !== "object" || Array.isArray(slot)) return null;
  const raw = slot as Record<string, unknown>;
  return {
    depth: raw.depth === "light" ? "light" : "full",
    light: raw.light === true,
    baseline: raw.baseline === true,
    skipReview: raw.skipReview === true,
  };
}

/**
 * Harvest a `REVIEW_DEPTH` marker off one phase's output.
 *
 * The YAML engine's hook (its `onPhaseEnd`); nothing in the durable runtime
 * calls it — the `pr-review` port parses the marker itself.
 *
 * Never throws: a failed harvest must not fail the phase that produced the
 * output it was reading.
 */
export async function harvestReviewTriage(
  db: StateDb,
  runId: string,
  phase: string,
  output: string,
): Promise<void> {
  try {
    const depth = parseTriageMarker(output ?? "");
    // `full` and "no marker" are the same instruction: leave the seed alone.
    // Only a downgrade is ever written, so a later phase's output cannot
    // silently re-arm the pipeline a triage already skipped.
    if (depth !== "light") return;
    const next: ReviewTriageScratch = { depth: "light", light: true };
    await db.runs.mergeScratch(runId, { [REVIEW_TRIAGE_SCRATCH_KEY]: next });
    log.info("Triage downgraded this review to a single pass", { runId, phase });
  } catch (err: unknown) {
    log.warn("Triage harvest failed", { runId, phase, err });
  }
}
