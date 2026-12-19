/**
 * Config → Connections' hint when a provider refuses the public callback as a
 * redirect URI (`lib/mcp-login-hint.ts`).
 */
import { describe, expect, it } from "vitest";
import { mcpLoginHint } from "../src/lib/mcp-login-hint";

describe("mcpLoginHint", () => {
  it("points at the CLI when the authorization server refused the redirect URI", () => {
    for (const message of [
      "sign-in could not start: the authorization server answered invalid_redirect_uri",
      "sign-in could not start: the authorization server answered invalid_client_metadata",
      "sign-in could not start: redirect_uris must be loopback",
    ]) {
      expect(mcpLoginHint("fling", message)).toMatch(/lastlight mcp login fling/);
    }
  });

  it("says nothing for any other failure", () => {
    expect(mcpLoginHint("fling", "sign-in could not start: fetch failed")).toBeUndefined();
    expect(mcpLoginHint("fling", 'No MCP server named "fling" is configured.')).toBeUndefined();
  });
});
