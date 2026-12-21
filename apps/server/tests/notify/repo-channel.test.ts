import { describe, it, expect, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("#src/logging/logger.js", () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), child: () => log };
  return { logger: () => log };
});

import { resolveRepoChannel } from "#src/notify/repo-channel.js";

describe("resolveRepoChannel: a repo-chosen channel needs the operator's allowance", () => {
  const routing = { repoChannels: { "acme/widgets": "C0MAP" }, deliveryChannel: "C0FALLBACK" };
  const repoChose = (channel: string | null) =>
    ({
      notifications: { slack: { channel } },
      sources: { notifications: { "slack.channel": "repo" } },
    }) as never;

  it("takes the repo's own channel when the operator allows it for that repo, its owner or every repo", () => {
    for (const allowedRepoChannels of <Array<Record<string, string[]>>>[
      { "acme/widgets": ["C0REPO"] },
      { acme: ["C0REPO"] },
      { "*": ["C0REPO"] },
    ]) {
      expect(resolveRepoChannel("acme/widgets", { ...routing, allowedRepoChannels }, repoChose("C0REPO"))).toEqual({
        channel: "C0REPO",
        source: "repo",
      });
    }
    // The operator's own mapped channel for the repo needs no allowlist entry.
    expect(resolveRepoChannel("acme/widgets", routing, repoChose("C0MAP"))).toEqual({ channel: "C0MAP", source: "repo" });
  });

  it("ignores a repo channel the operator has not allowed for that repo, with a warning", () => {
    warn.mockClear();
    const allowedRepoChannels = { "acme/other": ["C0OTHER"], beta: ["C0OTHER"] };
    expect(resolveRepoChannel("acme/widgets", { ...routing, allowedRepoChannels }, repoChose("C0OTHER"))).toEqual({
      channel: "C0MAP",
      source: "operator-map",
    });
    expect(resolveRepoChannel("acme/widgets", routing, repoChose("C0TENANTB"))).toEqual({
      channel: "C0MAP",
      source: "operator-map",
    });
    expect(warn).toHaveBeenCalled();
  });

  it("still honours a repo's explicit null as an opt-out", () => {
    expect(resolveRepoChannel("acme/widgets", routing, repoChose(null))).toEqual({ source: "none" });
  });
});
