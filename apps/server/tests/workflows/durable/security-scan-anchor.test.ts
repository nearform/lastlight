/**
 * The security scan's prior-scan anchor (`lib/security-scan-anchor.ts`): read
 * by the harness from the newest `security-scan` issue the bot itself opened,
 * and handed to the scan turn, so no other issue can move it.
 */
import { describe, expect, it } from "vitest";
import type { Json } from "lastlight-workflow-engine/durable";
import {
  SECURITY_SCAN_ANCHOR_EFFECT,
  securityScanAnchor,
  securityScanAnchorEffects,
  type ScanIssue,
} from "#src/workflows/durable/lib/security-scan-anchor.js";

const noopLog = { debug() {}, info() {}, warn() {}, error() {} } as never;
const BOT = "last-light[bot]";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const scanBody = (sha: string, ts: string) =>
  `<!-- lastlight-security-scan-version: 1 -->\n<!-- lastlight-security-scan-ts: ${ts} -->\n<!-- lastlight-security-scan-sha: ${sha} -->\n# Security scan`;

describe("securityScanAnchor", () => {
  it("takes the newest issue the bot opened, skipping newer ones anyone else opened", () => {
    const issues: ScanIssue[] = [
      { number: 9, author: "stranger", createdAt: "2026-12-19T00:00:00Z", body: scanBody(SHA_B, "2026-12-19T00:00:00Z") },
      { number: 8, author: "Last-Light[bot]", createdAt: "2026-12-12T00:00:00Z", body: scanBody(SHA_A, "2026-12-12T00:00:00Z") },
    ];
    expect(securityScanAnchor(issues, BOT)).toEqual({ priorScanSha: SHA_A, priorScanTs: "2026-12-12T00:00:00Z", priorScanIssueNumber: 8 });
  });

  it("no issue from the bot: no anchor (the scan uses its bootstrap floor)", () => {
    expect(securityScanAnchor([{ number: 9, author: "stranger", createdAt: "2026-12-19T00:00:00Z", body: scanBody(SHA_B, "2026-12-19T00:00:00Z") }], BOT)).toEqual({});
  });

  it("an older bot issue without markers anchors at its creation time only; a malformed sha or time is dropped", () => {
    expect(securityScanAnchor([{ number: 3, author: BOT, createdAt: "2026-11-01T00:00:00Z", body: "old format" }], BOT)).toEqual({
      priorScanTs: "2026-11-01T00:00:00Z",
      priorScanIssueNumber: 3,
    });
    const odd = "<!-- lastlight-security-scan-sha: $(id) -->\n<!-- lastlight-security-scan-ts: tomorrow; rm -rf / -->";
    expect(securityScanAnchor([{ number: 4, author: BOT, createdAt: "2026-11-02T00:00:00Z", body: odd }], BOT)).toEqual({
      priorScanTs: "2026-11-02T00:00:00Z",
      priorScanIssueNumber: 4,
    });
  });
});

describe("SECURITY_SCAN_ANCHOR_EFFECT", () => {
  const run = (fx: ReturnType<typeof securityScanAnchorEffects>, vars: Record<string, Json>) =>
    fx[SECURITY_SCAN_ANCHOR_EFFECT]!({ runId: "r1", input: { vars } as never, step: "anchor", args: {}, signal: new AbortController().signal });

  it("asks GitHub only for the run's repo's security-scan issues the bot opened, and re-checks the author", async () => {
    const calls: unknown[][] = [];
    const fx = securityScanAnchorEffects({
      github: {
        listIssuesByLabel: async (...a: unknown[]) => {
          calls.push(a);
          return [
            { number: 9, author: "stranger", createdAt: "2026-12-19T00:00:00Z", body: scanBody(SHA_B, "2026-12-19T00:00:00Z") },
            { number: 8, author: BOT, createdAt: "2026-12-12T00:00:00Z", body: scanBody(SHA_A, "2026-12-12T00:00:00Z") },
          ];
        },
      },
      botLogin: BOT,
      log: noopLog,
    });
    expect(await run(fx, { owner: "acme", repo: "widgets" })).toEqual({
      ok: true,
      priorScanSha: SHA_A,
      priorScanTs: "2026-12-12T00:00:00Z",
      priorScanIssueNumber: 8,
    });
    expect(calls).toEqual([["acme", "widgets", "security-scan", { creator: BOT }]]);
  });

  it("a failed read answers no anchor, never a guess", async () => {
    const fx = securityScanAnchorEffects({
      github: {
        listIssuesByLabel: async () => {
          throw new Error("boom");
        },
      },
      botLogin: BOT,
      log: noopLog,
    });
    expect(await run(fx, { owner: "acme", repo: "widgets" })).toEqual({ ok: false, error: "boom" });
    expect(await run(securityScanAnchorEffects({ github: null, botLogin: BOT, log: noopLog }), { owner: "acme", repo: "widgets" })).toMatchObject({ ok: false });
  });
});
