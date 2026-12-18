/**
 * The dashboard's hand-mirrored `McpServerStatus` (Config → Connections),
 * pinned against core's type. `dashboard/src/api.ts` has no import edge to
 * core, so the copy is read as TEXT, like dashboard-config-mirror.test.ts: a
 * field added to the route's answer and not to the mirror would never render.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import type { McpServerStatus } from "#src/engine/mcp-oauth.js";

const API = readFileSync(join(import.meta.dirname, "../../dashboard/src/api.ts"), "utf8");

const FIELDS: Record<keyof McpServerStatus, true> = {
  name: true,
  transport: true,
  url: true,
  auth: true,
  enabled: true,
  signedIn: true,
  expiresAt: true,
  refreshable: true,
  signInPending: true,
  lastError: true,
};

describe("dashboard's MCP connections mirror", () => {
  it("declares every McpServerStatus field", () => {
    const start = API.indexOf("export interface McpServerStatus {");
    expect(start, "dashboard api.ts no longer declares McpServerStatus").toBeGreaterThanOrEqual(0);
    const body = API.slice(start, API.indexOf("\n}\n", start));
    for (const k of Object.keys(FIELDS)) expect(body, `dashboard McpServerStatus is missing "${k}"`).toMatch(new RegExp(`\\b${k}\\??:`));
  });

  it("calls the routes the server serves", () => {
    expect(API).toContain('req<{ servers: McpServerStatus[] }>("/mcp")');
    expect(API).toContain("`/mcp/${encodeURIComponent(server)}/login`");
  });
});
