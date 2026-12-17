import { describe, it, expect } from "vitest";
import { resolveTemplatedNumber, type TemplateContext } from "lastlight-workflow-engine";

// Config-only budgets (#385): a `{ from }` budget has no numeric fallback.
describe("resolveTemplatedNumber — config-only budgets (#385)", () => {
  it("throws, naming the key, when { from } has no default and the key is missing", () => {
    const bare = { owner: "acme", repo: "widget" } as unknown as TemplateContext;
    expect(() => resolveTemplatedNumber({ from: "gate.timeoutSeconds" }, bare, "guardrails_gate.timeout_seconds")).toThrow(
      /guardrails_gate\.timeout_seconds: `from: gate\.timeoutSeconds` did not resolve/,
    );
    expect(() =>
      resolveTemplatedNumber({ from: "gate.timeoutSeconds" }, { ...bare, gate: { timeoutSeconds: 0 } }, "x"),
    ).toThrow(/gate\.timeoutSeconds/);
  });

  it("resolves { from } with no default when the key is present", () => {
    const ctx = { owner: "acme", repo: "widget", gate: { timeoutSeconds: 900 } } as unknown as TemplateContext;
    expect(resolveTemplatedNumber({ from: "gate.timeoutSeconds" }, ctx, "x")).toBe(900);
  });
});
