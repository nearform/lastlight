/**
 * A stdio MCP server given secrets on a container backend is allowed, but the
 * boot says so: the server runs in the sandbox as the agent's own user, so its
 * environment — the secret included — is readable by the model's shell at
 * `/proc/<pid>/environ` (verified against the real sandbox image). An http
 * server's credential stays inside the agentic-pi process instead.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const warn = vi.hoisted(() => vi.fn());
vi.mock("#src/logging/logger.js", () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), child: () => log };
  return { logger: () => log };
});

import { loadConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import { stdioServersGivenSecrets, unlistedPiServers } from "#src/config/pi-overlay.js";
import { parsePiConfig } from "lastlight-shared/pi-config";

const servers = {
  mcp: {
    servers: {
      docs: { command: "docs-mcp", env: { DOCS_KEY: "${DOCS_KEY}" } },
      plain: { command: "plain-mcp", env: { MODE: "fast" } },
      off: { command: "off-mcp", env: { OFF_KEY: "${OFF_KEY}" }, enabled: false },
      remote: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${REMOTE_TOKEN}" } },
    },
  },
};

describe("stdioServersGivenSecrets", () => {
  const pi = parsePiConfig(servers);

  it("lists the enabled stdio servers whose env references a secret, on container backends", () => {
    for (const backend of ["docker", "smol", "kubernetes"] as const) {
      expect(stdioServersGivenSecrets(pi, backend)).toEqual(["docs"]);
    }
  });

  it("lists none on the in-process backends (which refuse stdio servers anyway)", () => {
    expect(stdioServersGivenSecrets(parsePiConfig({}), "none")).toEqual([]);
    expect(stdioServersGivenSecrets(pi, "gondolin")).toEqual([]);
  });
});

describe("loadConfig warns at boot", () => {
  beforeEach(() => {
    warn.mockClear();
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS"]) vi.stubEnv(k, "");
    vi.stubEnv("DOCS_KEY", "docs-secret-value-123");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
  });

  function overlay(yaml: string): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-stdio-warn-"));
    writeFileSync(join(dir, "config.yaml"), yaml);
    return dir;
  }

  const stdioWarnings = () => warn.mock.calls.filter(([msg]) => String(msg).includes("stdio servers are given secrets"));

  it("names the stdio server given a secret on docker, never its value", () => {
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlay('sandbox:\n  backend: docker\npi:\n  mcp:\n    servers:\n      docs: { command: docs-mcp, env: { DOCS_KEY: "${DOCS_KEY}" } }\n'),
    );
    loadConfig();
    const calls = stdioWarnings();
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toEqual({ servers: ["docs"], backend: "docker" });
    expect(JSON.stringify(calls)).not.toContain("docs-secret-value-123");
  });

  it("is quiet when no stdio server gets a secret", () => {
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlay("sandbox:\n  backend: docker\npi:\n  mcp:\n    servers:\n      plain: { command: plain-mcp, env: { MODE: fast } }\n"),
    );
    loadConfig();
    expect(stdioWarnings()).toHaveLength(0);
  });
});

describe("unlistedPiServers", () => {
  it("names the enabled servers no workflow lists (servers are opt-in per workflow)", () => {
    const pi = parsePiConfig({ ...servers, workflows: { explore: { mcp: { servers: ["remote"] } } } });
    expect(unlistedPiServers(pi)).toEqual(["docs", "plain"]);
  });

  it("is empty when every enabled server is listed somewhere", () => {
    const pi = parsePiConfig({ ...servers, workflows: { a: { mcp: { servers: ["docs", "plain"] } }, b: { mcp: { servers: ["remote"] } } } });
    expect(unlistedPiServers(pi)).toEqual([]);
  });
});
