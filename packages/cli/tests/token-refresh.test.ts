import { describe, expect, it } from "vitest";
import { REFRESH_WHEN_UNDER_SECONDS, refreshSavedToken, tokenNeedsRefresh } from "../src/token-refresh.js";

const NOW = 1_800_000_000;
/** An unsigned token shape with `exp` — the CLI never verifies, it only reads the expiry. */
const tokenExpiringIn = (seconds: number) =>
  `${Buffer.from(JSON.stringify({ exp: NOW + seconds })).toString("base64url")}.sig`;

const answer = (status: number, body: unknown = {}) => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
};

describe("tokenNeedsRefresh", () => {
  it.each([
    [12 * 3600, false],
    [REFRESH_WHEN_UNDER_SECONDS + 60, false],
    [REFRESH_WHEN_UNDER_SECONDS, true],
    [60, true],
    [-3600, true],
  ])("%ss left → %s", (left, due) => {
    expect(tokenNeedsRefresh(tokenExpiringIn(left), NOW)).toBe(due);
  });

  it("renews at half of the 12-hour lifetime", () => {
    expect(REFRESH_WHEN_UNDER_SECONDS).toBe(6 * 3600);
  });

  it("is false for a token it cannot read", () => {
    expect(tokenNeedsRefresh("garbage", NOW)).toBe(false);
  });
});

describe("refreshSavedToken", () => {
  const url = "https://ll.example.com";

  it("sends nothing while the token is fresh", async () => {
    const { fetchImpl, calls } = answer(200, { token: "new" });
    expect(await refreshSavedToken({ url, token: tokenExpiringIn(11 * 3600), fetch: fetchImpl, nowSeconds: NOW })).toEqual({ kind: "fresh" });
    expect(calls).toEqual([]);
  });

  it("swaps a due token for the server's new one", async () => {
    const { fetchImpl, calls } = answer(200, { token: "new" });
    expect(await refreshSavedToken({ url, token: tokenExpiringIn(3600), fetch: fetchImpl, nowSeconds: NOW })).toEqual({ kind: "refreshed", token: "new" });
    expect(calls).toEqual([`${url}/admin/api/token/refresh`]);
  });

  it("a refused refresh of an expired token says the session has ended and how to sign in", async () => {
    const { fetchImpl } = answer(401, { error: "unauthorized", reloginRequired: true });
    const outcome = await refreshSavedToken({ url, token: tokenExpiringIn(-60), fetch: fetchImpl, nowSeconds: NOW });
    expect(outcome).toMatchObject({ kind: "refused", expired: true });
    expect((outcome as { message: string }).message).toContain(`lastlight login ${url}`);
  });

  it("a refused refresh of a live token reports when it ends", async () => {
    const { fetchImpl } = answer(401);
    const outcome = await refreshSavedToken({ url, token: tokenExpiringIn(2 * 3600), fetch: fetchImpl, nowSeconds: NOW });
    expect(outcome).toMatchObject({ kind: "refused", expired: false });
    expect((outcome as { message: string }).message).toContain("in 2 h");
  });

  it.each([
    ["a server error", answer(503).fetchImpl],
    ["the network", (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch],
  ])("keeps the old token on %s", async (_name, fetchImpl) => {
    expect(await refreshSavedToken({ url, token: tokenExpiringIn(60), fetch: fetchImpl, nowSeconds: NOW })).toEqual({ kind: "unavailable" });
  });
});
