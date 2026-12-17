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
 * review step's vars, in the {@link ReviewTriageScratch} shape below.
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
