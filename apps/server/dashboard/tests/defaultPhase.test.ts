/**
 * The phase a run's detail view opens on (`lib/default-phase.ts`): the first
 * phase that ran, so a run whose leading phases were skipped (a durable
 * pr-review with analysis off) does not open on "Session not captured".
 */
import { describe, expect, it } from "vitest";
import { defaultPhase } from "../src/lib/default-phase";

const prReview = [
  { name: "triage" },
  { name: "prepare", type: "bash" },
  { name: "review" },
  { name: "post-review", type: "post-review" },
];

describe("defaultPhase", () => {
  it("skips leading phases that never ran", () => {
    const executions = [
      { phase: "triage", sessionId: null },
      { phase: "prepare" },
      { phase: "review", sessionId: "s1" },
    ];
    expect(defaultPhase(prReview, executions)).toBe("review");
  });

  it("falls back to the first non-context phase before anything has a session", () => {
    expect(defaultPhase([{ name: "phase_0", type: "context" }, ...prReview], [])).toBe("triage");
  });

  it("follows declaration order, not execution order", () => {
    const executions = [
      { phase: "review", sessionId: "s2" },
      { phase: "triage", sessionId: "s1" },
    ];
    expect(defaultPhase(prReview, executions)).toBe("triage");
  });

  it("answers null for a definition with no phases", () => {
    expect(defaultPhase([], [])).toBeNull();
  });
});
