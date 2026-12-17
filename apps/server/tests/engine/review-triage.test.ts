/**
 * The review DEPTH marker, its parse and the scratch it reads (issue #378).
 *
 * The whole tier mechanism is one line of agent output. `REVIEW_DEPTH: light`
 * has to survive from the `triage` phase's output to the `skip_if` of seven
 * later phases and to three mutually exclusive arms of the review prompt, and
 * every way it can fail to do so must leave a FULL review behind.
 *
 * These tests are written against that direction rather than against the happy
 * path: most of them are malformed, absent or unrecognised markers, and each
 * asserts that the dispatch-time seed is left standing.
 */

import { describe, it, expect } from "vitest";
import { parseTriageMarker } from "#src/engine/review-triage.js";

describe("parseTriageMarker", () => {
  it("reads the two values it recognises", () => {
    expect(parseTriageMarker("REVIEW_DEPTH: light")).toBe("light");
    expect(parseTriageMarker("REVIEW_DEPTH: full")).toBe("full");
  });

  it("tolerates the transcription slips, which are not decisions", () => {
    expect(parseTriageMarker("  REVIEW_DEPTH:light")).toBe("light");
    expect(parseTriageMarker("REVIEW_DEPTH:   LIGHT")).toBe("light");
    expect(parseTriageMarker("prose above\n\nREVIEW_DEPTH: Light\n")).toBe("light");
  });

  // An unrecognised value is `null`, never coerced — `lightweight` must not
  // become a light review.
  it("refuses to coerce an unrecognised value", () => {
    for (const out of ["REVIEW_DEPTH: lightweight", "REVIEW_DEPTH: shallow", "REVIEW_DEPTH:"]) {
      expect(parseTriageMarker(out), out).toBeNull();
    }
  });

  it("answers null for output carrying no marker at all", () => {
    expect(parseTriageMarker("")).toBeNull();
    expect(parseTriageMarker("I read the diff and it is small.")).toBeNull();
    expect(parseTriageMarker(undefined as unknown as string)).toBeNull();
  });

  // The prompt asks for the line at the END, and a model that reasons out loud
  // may mention it first.
  it("lets the LAST marker win", () => {
    expect(parseTriageMarker("I will answer REVIEW_DEPTH: light\n…\nREVIEW_DEPTH: full")).toBe("full");
  });

  it("never throws on hostile input", () => {
    expect(() => parseTriageMarker("REVIEW_DEPTH: ".repeat(5000))).not.toThrow();
  });
});
