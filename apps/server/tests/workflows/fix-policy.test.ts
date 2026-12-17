import { describe, it, expect } from "vitest";
import { escalateFixModel, isFlakyPromoted } from "#src/workflows/fix-policy.js";
import { defaultFixConfig } from "#src/config/config.js";
import * as prFix from "#src/workflows/durable/workflows/pr-fix.js";

describe("fix policy resolved at dispatch, frozen into the fix family's options", () => {
  const fix = { ...defaultFixConfig(), escalateModelAfterAttempt: 1, maxFlakyDeferrals: 2 };

  it("escalates the fix model after the configured attempt, for a fix-shaped workflow only", () => {
    const models = { default: "m/d", "pr-fix": "m/base", "pr-fix-retry": "m/strong" };
    // Attempt 1 (empty journal): the base model. Attempt 2: escalated.
    expect(prFix.configLayer({ models: escalateFixModel("pr-fix", models, 0, fix, true)!, variants: {} }).fixModel).toBe("m/base");
    expect(prFix.configLayer({ models: escalateFixModel("pr-fix", models, 1, fix, true)!, variants: {} }).fixModel).toBe("m/strong");
    // Not fix-shaped: untouched.
    expect(escalateFixModel("pr-review", models, 5, fix, false)).toBe(models);
  });

  it("promotes a `flaky` diagnosis once the PR has deferred maxFlakyDeferrals times", () => {
    for (const deferrals of [0, 1, 2, 3]) {
      const promoted = isFlakyPromoted(deferrals, fix);
      expect(promoted).toBe(deferrals >= 2);
      expect(prFix.configLayer({ models: { default: "" }, variants: {}, flakyPromoted: promoted }).skipFlaky).toBe(!promoted);
    }
  });
});
