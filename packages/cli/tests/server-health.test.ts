/**
 * `lastlight status` on a degraded server: `/health` answers 503 with
 * `{ status: "degraded", since }` while the state directory cannot be written.
 * The server answered, so it must not read as unreachable.
 */
import { describe, expect, it } from "vitest";
import { renderServerHealth, serverHealth } from "../src/cli-format.js";

describe("serverHealth", () => {
  it("a 2xx is healthy", () => {
    expect(serverHealth({ ok: true, status: 200 }, { status: "ok" })).toEqual({ kind: "healthy" });
  });

  it("a 503 saying degraded is degraded, with since", () => {
    expect(serverHealth({ ok: false, status: 503 }, { status: "degraded", since: "2026-12-05T10:00:00Z" })).toEqual({
      kind: "degraded",
      since: "2026-12-05T10:00:00Z",
    });
    expect(serverHealth({ ok: false, status: 503 }, { status: "degraded" })).toEqual({ kind: "degraded" });
  });

  it("no answer, another error, or a 503 without the degraded body is unreachable", () => {
    expect(serverHealth(null, null)).toEqual({ kind: "unreachable" });
    expect(serverHealth({ ok: false, status: 502 }, null)).toEqual({ kind: "unreachable" });
    expect(serverHealth({ ok: false, status: 503 }, null)).toEqual({ kind: "unreachable" });
    expect(serverHealth({ ok: false, status: 500 }, { status: "degraded" })).toEqual({ kind: "unreachable" });
  });

  it("renders degraded distinctly from unreachable", () => {
    const degraded = renderServerHealth({ kind: "degraded", since: new Date(Date.now() - 5 * 60_000).toISOString() });
    expect(degraded).toContain("degraded");
    expect(degraded).toContain("since 5m ago");
    expect(renderServerHealth({ kind: "unreachable" })).toContain("unreachable");
  });
});
