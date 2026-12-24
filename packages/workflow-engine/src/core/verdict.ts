/**
 * The single parser for a reviewer phase's verdict.
 *
 * A reviewer agent is asked to end its output with a `VERDICT:` marker line —
 * either `VERDICT: APPROVED` or `VERDICT: REQUEST_CHANGES`. The last such line
 * outside code fences and quotes is the verdict. When it's absent we fall back to a fragile heuristic
 * (preserved here exactly as both runner sites had it): treat the output as
 * approved only when it does NOT mention `REQUEST_CHANGES` and DOES start with
 * `APPROVED`. `viaFallback` lets callers warn when the marker was missing.
 *
 * Hardening the fallback is deliberately out of scope — this parser is
 * behaviour-neutral on verdict semantics.
 */

export type ReviewerVerdict = "APPROVED" | "REQUEST_CHANGES";

export interface ParsedVerdict {
  verdict: ReviewerVerdict;
  viaFallback: boolean;
}

/** A fenced code block's opening or closing line: three or more backticks or tildes. */
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
/** The marker, alone on its line. */
const MARKER = /^\s*VERDICT:\s*(APPROVED|REQUEST_CHANGES)\s*$/i;

/**
 * The LAST marker line of the output, skipping fenced code blocks and quoted
 * (`>`) lines — a reviewer that quotes the PR, or changes its mind, must not
 * have an earlier or echoed marker read as its verdict.
 */
function lastMarker(output: string): ReviewerVerdict | null {
  let fence: string | null = null;
  let found: ReviewerVerdict | null = null;
  for (const line of output.split(/\r?\n/)) {
    const f = FENCE.exec(line);
    if (f) {
      const run = f[1]!;
      if (fence === null) fence = run;
      else if (run[0] === fence[0] && run.length >= fence.length && line.trim() === run) fence = null;
      continue;
    }
    if (fence !== null || /^\s*>/.test(line)) continue;
    const m = MARKER.exec(line);
    if (m) found = m[1]!.toUpperCase() === "APPROVED" ? "APPROVED" : "REQUEST_CHANGES";
  }
  return found;
}

export function parseReviewerVerdict(output: string): ParsedVerdict {
  const marker = lastMarker(output);
  if (marker) return { verdict: marker, viaFallback: false };

  const upper = output.toUpperCase();
  const hasRequestChanges = /\bREQUEST_CHANGES\b/.test(upper);
  const isApproved = !hasRequestChanges && /^APPROVED\b/.test(upper);
  return {
    verdict: isApproved ? "APPROVED" : "REQUEST_CHANGES",
    viaFallback: true,
  };
}

/**
 * Whether `output` gives a verdict at all: the marker, or what
 * {@link parseReviewerVerdict}'s loose fallback reads as one (a
 * `REQUEST_CHANGES` anywhere, or `APPROVED` at the start). Without one, that
 * parse defaults to REQUEST_CHANGES, which is no verdict but looks like one:
 * the review loop treats such a turn as a review that didn't complete (#655).
 */
export function hasReviewerVerdict(output: string): boolean {
  if (lastMarker(output)) return true;
  const upper = output.toUpperCase();
  return /\bREQUEST_CHANGES\b/.test(upper) || /^APPROVED\b/.test(upper);
}
