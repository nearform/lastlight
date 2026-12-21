import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const warn = vi.fn();
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...a: unknown[]) => warn(...a),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

import { loadConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import { PROVIDERS } from "lastlight-shared/providers";
import { gatewayEndpoints, gatewayRoutes, loadModelCatalogue, GATEWAY_UNFORWARDABLE_BUILTINS } from "#src/sandbox/model-gateway.js";
import { resolveModelCredentials } from "#src/engine/agent-executor.js";
import { dockerSandboxAllowlist } from "#src/sandbox/egress-allowlist.js";

/**
 * On docker the model gateway is the default: every provider whose key the
 * deployment holds goes through it, so no provider key reaches a sandbox's
 * environment, unless the operator opts out (and is warned).
 */
function overlayWith(block: string): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-default-config-"));
  writeFileSync(join(dir, "config.yaml"), block);
  return dir;
}

const KEY_VARS = [...new Set(PROVIDERS.map((p) => p.envKey))];

describe("loadConfig — the model gateway is the docker default", () => {
  beforeEach(() => {
    warn.mockClear();
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS", "LASTLIGHT_SANDBOX",
      "LASTLIGHT_MODEL_GATEWAY", "ACME_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", ...KEY_VARS]) {
      vi.stubEnv(k, "");
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
  });

  const gated = () => gatewayEndpoints().map((e) => e.prefix).sort();

  it("gates every built-in whose key is set, with no providers: block at all", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-real");
    vi.stubEnv("OPENAI_API_KEY", "sk-not-real");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("botName: test-bot\n"));
    const cfg = loadConfig();
    expect(cfg.sandbox).toBe("docker");
    expect(gated()).toEqual(["anthropic", "openai"]);
    // A turn gets no key: only a gateway token.
    const env = await resolveModelCredentials("anthropic/claude-x", "docker", mkdtempSync(join(tmpdir(), "gw-")));
    expect(env.ANTHROPIC_API_KEY).not.toBe("sk-ant-not-real");
  });

  it("leaves out a provider whose key isn't set, and one the gateway can't forward (warning about the latter)", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-real");
    vi.stubEnv("GEMINI_API_KEY", "gem-not-real");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("botName: test-bot\n"));
    loadConfig();
    expect(gated()).toEqual(["anthropic"]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("readable"),
      expect.objectContaining({ providers: ["google"] }),
    );
  });

  it("gates a custom https provider with its key set; leaves a plain-http one direct", () => {
    vi.stubEnv("ACME_API_KEY", "acme-not-real");
    vi.stubEnv("LOCAL_API_KEY", "local-not-real");
    vi.stubEnv("LASTLIGHT_ALLOW_INSECURE_PROVIDER_URLS", "1");
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlayWith(
        "providers:\n  acme:\n    baseUrl: https://gw.example/v1\n  local:\n    baseUrl: http://127.0.0.1:8080/v1\n",
      ),
    );
    loadConfig();
    expect(gated()).toEqual(["acme"]);
  });

  it("a provider's explicit sandboxGateway: false wins, with a warning naming it", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-real");
    vi.stubEnv("OPENAI_API_KEY", "sk-not-real");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("providers:\n  openai:\n    sandboxGateway: false\n"));
    loadConfig();
    expect(gated()).toEqual(["anthropic"]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("readable"),
      expect.objectContaining({ providers: ["openai"] }),
    );
  });

  it("sandbox.modelGateway: false turns the default off, with a warning", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-real");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("sandbox:\n  modelGateway: false\n"));
    const cfg = loadConfig();
    expect(gated()).toEqual([]);
    expect(cfg.sandboxModelGateway).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("readable"), expect.objectContaining({ providers: ["anthropic"] }));
  });

  it("LASTLIGHT_MODEL_GATEWAY=false turns it off too", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-real");
    vi.stubEnv("LASTLIGHT_MODEL_GATEWAY", "false");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("botName: test-bot\n"));
    loadConfig();
    expect(gated()).toEqual([]);
  });

  it("is a docker default only: the in-process backends call providers host-side", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-real");
    vi.stubEnv("LASTLIGHT_SANDBOX", "none");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("botName: test-bot\n"));
    loadConfig();
    expect(gated()).toEqual([]);
  });

  it("keeps the Anthropic API on the strict list for the claude-code runtime when its token is set", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-real");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("botName: test-bot\n"));
    loadConfig();
    expect(dockerSandboxAllowlist()).not.toContain("anthropic.com");
    resetRuntimeConfigForTests();
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat-not-real");
    loadConfig();
    expect(dockerSandboxAllowlist()).toContain("anthropic.com");
  });
});

describe("the built-ins the gateway can't forward", () => {
  it("are exactly the ones pi's catalogue puts wholly in a dialect the gateway doesn't speak", async () => {
    const catalogue = await loadModelCatalogue();
    const refused = PROVIDERS.filter((p) => {
      try {
        gatewayRoutes({ prefix: p.prefix, baseUrl: p.baseUrl, api: p.api, envKey: p.envKey, custom: false, envKeyOverridden: false, baseUrlOverridden: false, sandboxGateway: true }, catalogue);
        return false;
      } catch {
        return true;
      }
    }).map((p) => p.prefix);
    expect([...GATEWAY_UNFORWARDABLE_BUILTINS].sort()).toEqual(refused.sort());
  });
});
