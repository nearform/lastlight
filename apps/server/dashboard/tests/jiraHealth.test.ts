/**
 * The Jira warning strip's text (`lib/jira-health.ts`, #501 plan §11).
 */
import { describe, expect, it } from "vitest";
import { jiraHealthWarnings } from "../src/lib/jira-health";

const at = (iso: string) => `T(${iso})`;
const zero = { count: 0, lastAt: null };

describe("jiraHealthWarnings", () => {
  it("says nothing when Jira is off or healthy", () => {
    expect(jiraHealthWarnings({ enabled: false }, at)).toEqual([]);
    expect(jiraHealthWarnings({ enabled: true, signatureRejected: zero, tokenRejected: zero }, at)).toEqual([]);
  });

  it("names a rejected token first, as an error, with its fix", () => {
    const w = jiraHealthWarnings(
      {
        enabled: true,
        signatureRejected: { count: 3, lastAt: "2026-12-11T10:00:00.000Z" },
        tokenRejected: { count: 1, lastAt: "2026-12-11T10:05:00.000Z" },
      },
      at,
    );
    expect(w.map((x) => x.severity)).toEqual(["error", "warning"]);
    expect(w[0]!.text).toBe("Jira rejected the runtime token, last at T(2026-12-11T10:05:00.000Z): it may be expired, revoked or wrong.");
    expect(w[0]!.fix).toContain("update JIRA_API_TOKEN (issuing a new token if necessary)");
    expect(w[1]!.text).toBe("Jira: 3 webhook deliveries rejected for a bad signature, last at T(2026-12-11T10:00:00.000Z).");
    expect(w[1]!.fix).toContain("lastlight jira webhook sync");
  });

  it("counts a single delivery in the singular", () => {
    const w = jiraHealthWarnings({ enabled: true, signatureRejected: { count: 1, lastAt: null }, tokenRejected: zero }, at);
    expect(w[0]!.text).toBe("Jira: 1 webhook delivery rejected for a bad signature.");
  });
});
