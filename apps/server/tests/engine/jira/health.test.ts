import { describe, it, expect, vi, beforeEach } from "vitest";

const log = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock("#src/logging/logger.js", () => ({ logger: () => log }));

import { JiraHealth, JIRA_HEALTH_LOG_INTERVAL_MS } from "#src/engine/jira/health.js";

describe("JiraHealth (#501 plan §11)", () => {
  let now = 0;
  beforeEach(() => {
    now = Date.parse("2026-12-11T10:00:00.000Z");
    vi.clearAllMocks();
  });

  it("counts every rejected signature, with the time of the last, but warns at most once per interval", () => {
    const h = new JiraHealth(() => now);
    h.signatureRejected();
    now += 60_000;
    h.signatureRejected();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn.mock.calls[0]![0]).toContain("Re-run `lastlight jira webhook sync`");
    expect(h.snapshot().signatureRejected).toEqual({ count: 2, lastAt: "2026-12-11T10:01:00.000Z" });

    now += JIRA_HEALTH_LOG_INTERVAL_MS;
    h.signatureRejected();
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("reports a rejected token at error level, with the fix, rate-limited the same way", () => {
    const h = new JiraHealth(() => now);
    h.tokenRejected();
    h.tokenRejected();
    expect(log.error).toHaveBeenCalledOnce();
    expect(log.error.mock.calls[0]![0]).toContain("update JIRA_API_TOKEN, issuing a new token if necessary");
    expect(h.snapshot().tokenRejected.count).toBe(2);
  });

  it("starts clean", () => {
    expect(new JiraHealth().snapshot()).toEqual({
      signatureRejected: { count: 0, lastAt: null },
      tokenRejected: { count: 0, lastAt: null },
    });
  });
});
