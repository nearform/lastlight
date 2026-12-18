/**
 * The operator's `pi:` block beyond `trustProject` (see pi-trust-project.test.ts):
 * codemode, tool search, pi settings, MCP servers, extensions and per-workflow
 * overrides — the parse and its refusals, the overlay's `pi/` files as bases,
 * per-workflow resolution, the backend refusals, the egress hosts and the
 * `/config` redaction.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

vi.mock("#src/logging/logger.js", () => {
  const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger };
  return { logger: () => noopLogger };
});

import {
  getPiConfig,
  getPiExtensionFile,
  getPublicConfig,
  loadConfig,
  resetRuntimeConfigForTests,
} from "#src/config/config.js";
import { assertPiSupported } from "#src/config/pi-overlay.js";
import { defaultAllowlist, dockerSandboxAllowlist } from "#src/sandbox/egress-allowlist.js";
import { redactSecrets, resetSecretsForTest } from "#src/security/secret-redaction.js";
import {
  assertPiWorkflowsRegistered,
  isEmptyPiRun,
  mcpTokenEnvName,
  parsePiConfig,
  resolvePiForWorkflow,
} from "lastlight-shared/pi-config";

describe("parsePiConfig — the full block", () => {
  it("defaults to nothing configured", () => {
    const pi = parsePiConfig(undefined);
    expect(pi).toEqual({
      trustProject: false,
      codemode: { enabled: false },
      toolSearch: false,
      settings: {},
      mcp: { servers: {} },
      extensions: [],
      workflows: {},
    });
    expect(isEmptyPiRun(resolvePiForWorkflow(pi, "pr-review"))).toBe(true);
  });

  it("takes every key", () => {
    const pi = parsePiConfig(
      {
        codemode: { enabled: true, mode: "only", inlineBudget: 2000, models: false },
        toolSearch: true,
        settings: { compaction: { enabled: false } },
        mcp: {
          servers: {
            docs: { command: "docs-mcp", args: ["--stdio"], env: { DOCS_KEY: "${DOCS_KEY}" } },
            sentry: { url: "https://mcp.sentry.dev/mcp", oauth: { scope: "read" }, exposure: "codemode" },
          },
        },
        extensions: ["my-tools"],
        workflows: { "pr-review": { mcp: { servers: ["sentry"] }, extensions: [] } },
      },
      { extensionNames: ["my-tools"] },
    );
    expect(pi.codemode).toEqual({ enabled: true, mode: "only", inlineBudget: 2000, models: false });
    expect(pi.mcp.servers.docs!.command).toBe("docs-mcp");
    expect(pi.workflows["pr-review"]).toEqual({ mcp: { servers: ["sentry"] }, extensions: [] });
  });

  const bad: [string, unknown, RegExp, { extensionNames?: string[]; settings?: unknown; mcp?: unknown }?][] = [
    ["an unknown pi key", { codemod: {} }, /^Invalid config: pi\.codemod is not a known key/],
    ["an unknown codemode key", { codemode: { enable: true } }, /^Invalid config: pi\.codemode\.enable is not a known key/],
    ["a bad codemode mode", { codemode: { mode: "always" } }, /pi\.codemode\.mode must be "on" or "only"/],
    ["a !command in settings", { settings: { shell: "!whoami" } }, /pi\.settings\.shell uses `!command`/],
    ["a !command in a server's env", { mcp: { servers: { a: { command: "x", env: { K: "!cat key" } } } } }, /pi\.mcp\.servers\.a\.env\.K uses `!command`/],
    ["an sse server", { mcp: { servers: { a: { type: "sse", url: "https://x.example.com/sse" } } } }, /pi\.mcp\.servers\.a\.type sse is not supported/],
    ["oauth on a stdio server", { mcp: { servers: { a: { command: "x", oauth: {} } } } }, /pi\.mcp\.servers\.a\.oauth is for http servers only/],
    [
      "both oauth and an Authorization header",
      { mcp: { servers: { a: { url: "https://x.example.com", oauth: {}, headers: { authorization: "Bearer ${T}" } } } } },
      /pi\.mcp\.servers\.a sets both oauth and an Authorization header/,
    ],
    ["neither command nor url", { mcp: { servers: { a: { description: "?" } } } }, /pi\.mcp\.servers\.a must set exactly one of command/],
    ["both command and url", { mcp: { servers: { a: { command: "x", url: "https://x.example.com" } } } }, /must set exactly one of command/],
    ["a url that isn't one", { mcp: { servers: { a: { url: "not a url" } } } }, /pi\.mcp\.servers\.a\.url is not a URL/],
    ["an unknown server key", { mcp: { servers: { a: { command: "x", transport: "y" } } } }, /pi\.mcp\.servers\.a\.transport is not a known key/],
    ["a bad server name", { mcp: { servers: { "a.b": { command: "x" } } } }, /pi\.mcp\.servers\.a\.b must be named/],
    ["an unknown oauth key", { mcp: { servers: { a: { url: "https://x.example.com", oauth: { callbackPort: 1 } } } } }, /oauth\.callbackPort is not a known key/],
    ["a bad exposure", { mcp: { servers: { a: { command: "x", exposure: "always" } } } }, /pi\.mcp\.servers\.a\.exposure must be one of/],
    ["a lower-case variable", { mcp: { servers: { a: { command: "x", env: { K: "${key}" } } } } }, /references \$\{key\}: a variable name is UPPER_SNAKE_CASE/],
    ["a harness variable", { mcp: { servers: { a: { command: "x", env: { T: "${GITHUB_TOKEN}" } } } } }, /references \$\{GITHUB_TOKEN\}/],
    ["the reserved token variable", { mcp: { servers: { a: { url: "https://x.example.com", headers: { A: "${LASTLIGHT_MCP_TOKEN_A}" } } } } }, /LASTLIGHT_MCP_TOKEN_A/],
    ["an extension with no file", { extensions: ["ghost"] }, /pi\.extensions\[0\] "ghost" has no file/],
    ["a workflow naming an undefined server", { workflows: { w: { mcp: { servers: ["nope"] } } } }, /pi\.workflows\.w\.mcp\.servers\[0\] "nope" is not a server defined/],
    ["a workflow naming an unlisted extension", { workflows: { w: { extensions: ["x"] } } }, /pi\.workflows\.w\.extensions\[0\] "x" is not an extension listed/, { extensionNames: ["x"] }],
    ["an unknown workflow key", { workflows: { w: { model: "x" } } }, /pi\.workflows\.w\.model is not a known key/],
    ["a mcp.json key other than mcpServers", {}, /pi\/mcp\.json servers is not a known key/, { mcp: { servers: {} } }],
    ["a settings.json that isn't an object", {}, /pi\/settings\.json must hold a JSON object/, { settings: [1] }],
    ["a mcp.json server that is invalid", {}, /pi\/mcp\.json mcpServers\.a\.type sse/, { mcp: { mcpServers: { a: { type: "sse", url: "https://x.example.com" } } } }],
  ];
  for (const [label, raw, message, files] of bad) {
    it(`refuses ${label}`, () => {
      expect(() => parsePiConfig(raw, files)).toThrow(message);
    });
  }
});

describe("parsePiConfig — the overlay's pi/ files are the base", () => {
  it("deep-merges pi.settings over settings.json, config.yaml winning", () => {
    const pi = parsePiConfig(
      { settings: { compaction: { enabled: false }, theme: "dark" } },
      { settings: { compaction: { enabled: true, reserveTokens: 100 }, theme: "light", quietStartup: true } },
    );
    expect(pi.settings).toEqual({ compaction: { enabled: false, reserveTokens: 100 }, theme: "dark", quietStartup: true });
  });

  it("merges servers by name, a config.yaml entry replacing the file's whole", () => {
    const pi = parsePiConfig(
      { mcp: { servers: { docs: { url: "https://docs.example.com/mcp" } } } },
      {
        mcp: {
          mcpServers: {
            docs: { command: "docs-mcp", env: { K: "${DOCS_KEY}" } },
            files: { command: "files-mcp" },
          },
        },
      },
    );
    expect(pi.mcp.servers).toEqual({
      docs: { url: "https://docs.example.com/mcp" },
      files: { command: "files-mcp" },
    });
  });
});

describe("resolvePiForWorkflow", () => {
  const pi = parsePiConfig(
    {
      codemode: { enabled: false, mode: "on" },
      settings: { a: { b: 1 } },
      mcp: {
        servers: {
          docs: { command: "docs-mcp", env: { DOCS_KEY: "${DOCS_KEY}" } },
          example: { url: "https://mcp.example.com/mcp", headers: { "X-Key": "key ${EXAMPLE_KEY}" } },
          sentry: { url: "https://mcp.sentry.dev/mcp", oauth: { authServerMetadataUrl: "https://auth.sentry.dev/.well-known" } },
          off: { command: "off-mcp", enabled: false },
        },
      },
      extensions: ["tools", "more"],
      workflows: {
        "pr-review": { codemode: { enabled: true }, settings: { a: { c: 2 } }, mcp: { servers: ["sentry"] }, extensions: ["tools"] },
        triage: { mcp: { servers: [] }, extensions: [] },
      },
    },
    { extensionNames: ["tools", "more"] },
  );

  it("gives a workflow without overrides every enabled server and extension", () => {
    const r = resolvePiForWorkflow(pi, "build");
    expect(Object.keys(r.run.mcpServers!)).toEqual(["docs", "example", "sentry"]);
    expect(r.run.extensionPaths).toEqual(["tools", "more"]);
    expect(r.run.codemode).toBeUndefined(); // off globally
    expect(r.run.settings).toEqual({ a: { b: 1 } });
    expect(r.envVars.sort()).toEqual(["DOCS_KEY", "EXAMPLE_KEY"]);
    expect(r.oauthServers).toEqual(["sentry"]);
    expect(r.hosts.sort()).toEqual(["auth.sentry.dev", "mcp.example.com", "mcp.sentry.dev"]);
  });

  it("replaces the server and extension sets with the workflow's, and deep-merges the rest", () => {
    const r = resolvePiForWorkflow(pi, "pr-review");
    expect(Object.keys(r.run.mcpServers!)).toEqual(["sentry"]);
    expect(r.run.extensionPaths).toEqual(["tools"]);
    expect(r.run.codemode).toEqual({ enabled: true, mode: "on" });
    expect(r.run.settings).toEqual({ a: { b: 1, c: 2 } });
    expect(r.envVars).toEqual([]);
  });

  it("an empty subset means none", () => {
    const r = resolvePiForWorkflow(pi, "triage");
    expect(r.run.mcpServers).toBeUndefined();
    expect(r.run.extensionPaths).toBeUndefined();
    expect(r.oauthServers).toEqual([]);
  });

  it("hands a turn an OAuth server with oauth stripped and a token placeholder for its bearer header", () => {
    const sentry = resolvePiForWorkflow(pi, "pr-review").run.mcpServers!.sentry!;
    expect(sentry).not.toHaveProperty("oauth");
    expect(sentry.headers).toEqual({ Authorization: "Bearer ${LASTLIGHT_MCP_TOKEN_SENTRY}" });
  });

  it("names the token env var upper-cased, - as _", () => {
    expect(mcpTokenEnvName("sentry-prod")).toBe("LASTLIGHT_MCP_TOKEN_SENTRY_PROD");
  });

  it("holds no secret: values stay ${VAR} references", () => {
    expect(JSON.stringify(resolvePiForWorkflow(pi, "build"))).toContain("${DOCS_KEY}");
  });
});

describe("assertPiWorkflowsRegistered", () => {
  it("refuses a pi.workflows block naming no registered workflow", () => {
    const pi = parsePiConfig({ workflows: { "pr-reveiw": { toolSearch: true } } });
    expect(() => assertPiWorkflowsRegistered(pi, ["pr-review", "build"])).toThrow(/pi\.workflows\.pr-reveiw/);
    expect(() => assertPiWorkflowsRegistered(parsePiConfig({ workflows: { build: {} } }), ["build"])).not.toThrow();
  });
});

describe("assertPiSupported — per backend", () => {
  const stdio = parsePiConfig({ mcp: { servers: { docs: { command: "docs-mcp" } } } });
  const ext = parsePiConfig({ extensions: ["t"] }, { extensionNames: ["t"] });

  it("refuses a stdio server in-process, where it would run on the host", () => {
    expect(() => assertPiSupported(stdio, "gondolin")).toThrow(/pi\.mcp\.servers\.docs is a stdio server/);
    expect(() => assertPiSupported(stdio, "none")).toThrow(/stdio server/);
    for (const b of ["docker", "smol", "kubernetes"] as const) expect(() => assertPiSupported(stdio, b)).not.toThrow();
  });

  it("ignores a disabled stdio server", () => {
    const off = parsePiConfig({ mcp: { servers: { docs: { command: "docs-mcp", enabled: false } } } });
    expect(() => assertPiSupported(off, "none")).not.toThrow();
  });

  it("refuses extensions on kubernetes", () => {
    expect(() => assertPiSupported(ext, "kubernetes")).toThrow(/pi\.extensions is not supported on the kubernetes backend/);
    for (const b of ["docker", "smol", "gondolin", "none"] as const) expect(() => assertPiSupported(ext, b)).not.toThrow();
  });
});

describe("loadConfig — pi from the overlay", () => {
  let overlay: string;

  beforeEach(() => {
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS", "LASTLIGHT_SANDBOX"]) {
      vi.stubEnv(k, "");
    }
    overlay = mkdtempSync(join(tmpdir(), "pi-overlay-"));
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlay);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
    resetSecretsForTest();
    rmSync(overlay, { recursive: true, force: true });
  });

  const write = (rel: string, text: string) => {
    mkdirSync(join(overlay, rel, ".."), { recursive: true });
    writeFileSync(join(overlay, rel), text);
  };

  it("reads pi/settings.json, pi/mcp.json and pi/extensions/, config.yaml laid over them", () => {
    write("config.yaml", "sandbox:\n  backend: docker\npi:\n  settings: { theme: dark }\n  extensions: [one, two]\n");
    write("pi/settings.json", JSON.stringify({ theme: "light", quietStartup: true }));
    write("pi/mcp.json", JSON.stringify({ mcpServers: { docs: { command: "docs-mcp" } } }));
    write("pi/extensions/one.ts", "export default () => {};\n");
    write("pi/extensions/two/index.ts", "export default () => {};\n");
    loadConfig();
    const pi = getPiConfig();
    expect(pi.settings).toEqual({ theme: "dark", quietStartup: true });
    expect(Object.keys(pi.mcp.servers)).toEqual(["docs"]);
    expect(pi.extensions).toEqual(["one", "two"]);
    expect(getPiExtensionFile("one")).toBe(join(overlay, "pi/extensions/one.ts"));
    expect(getPiExtensionFile("two")).toBe(join(overlay, "pi/extensions/two"));
    expect(getPiExtensionFile("three")).toBeUndefined();
  });

  it("fails the load on an invalid pi/mcp.json, naming it", () => {
    write("config.yaml", "botName: x\n");
    write("pi/mcp.json", "{ not json");
    expect(() => loadConfig()).toThrow(/^Invalid config: pi\/mcp\.json is not valid JSON/);
  });

  it("fails the load on an extension the overlay doesn't ship", () => {
    write("config.yaml", "pi:\n  extensions: [missing]\n");
    expect(() => loadConfig()).toThrow(/pi\.extensions\[0\] "missing" has no file/);
  });

  it("fails the load on a stdio server on the in-process default backend", () => {
    write("config.yaml", "pi:\n  mcp:\n    servers:\n      docs: { command: docs-mcp }\n");
    expect(() => loadConfig()).toThrow(/pi\.mcp\.servers\.docs is a stdio server, which the gondolin backend/);
  });

  it("adds every enabled HTTP server's host to the egress allowlist, on every backend", () => {
    write(
      "config.yaml",
      "pi:\n  mcp:\n    servers:\n" +
        "      example: { url: 'https://mcp.example.com/mcp' }\n" +
        "      sentry: { url: 'https://mcp.sentry.dev/mcp', oauth: { authServerMetadataUrl: 'https://auth.sentry.dev/x' } }\n" +
        "      off: { url: 'https://off.example.org/mcp', enabled: false }\n",
    );
    loadConfig();
    for (const list of [defaultAllowlist(), dockerSandboxAllowlist()]) {
      expect(list).toContain("mcp.example.com");
      expect(list).toContain("mcp.sentry.dev");
      expect(list).toContain("auth.sentry.dev");
      expect(list).not.toContain("off.example.org");
    }
    resetRuntimeConfigForTests();
    expect(defaultAllowlist()).not.toContain("mcp.example.com");
  });

  it("refuses a server host the allowlist would never take (a non-loopback IP, a metadata name)", () => {
    write("config.yaml", "pi:\n  mcp:\n    servers:\n      lan: { url: 'http://10.0.0.5:9000/mcp' }\n");
    expect(() => loadConfig()).toThrow(/pi\.mcp\.servers\.lan\.url.*is an IP address/);
    resetRuntimeConfigForTests();
    write("config.yaml", "pi:\n  mcp:\n    servers:\n      v6: { url: 'http://[fd00::1]:9000/mcp' }\n");
    expect(() => loadConfig()).toThrow(/pi\.mcp\.servers\.v6\.url.*is an IP address/);
    resetRuntimeConfigForTests();
    write("config.yaml", "pi:\n  mcp:\n    servers:\n      meta: { url: 'http://metadata.google.internal/mcp' }\n");
    expect(() => loadConfig()).toThrow(/pi\.mcp\.servers\.meta\.url.*internal or cloud-metadata/);
  });

  it("accepts a loopback server (localhost, 127.0.0.1, [::1]) and adds it to no allowlist", () => {
    write(
      "config.yaml",
      "pi:\n  mcp:\n    servers:\n" +
        "      a: { url: 'http://127.0.0.1:9000/mcp' }\n" +
        "      b: { url: 'http://localhost:9001/mcp', oauth: { authServerMetadataUrl: 'http://127.0.0.1:9002/meta' } }\n" +
        "      c: { url: 'http://[::1]:9003/mcp' }\n",
    );
    loadConfig();
    expect(Object.keys(getPiConfig().mcp.servers)).toEqual(["a", "b", "c"]);
    for (const list of [defaultAllowlist(), dockerSandboxAllowlist()]) {
      for (const host of ["127.0.0.1", "localhost", "[::1]", "::1"]) expect(list).not.toContain(host);
    }
  });

  it("masks every env / headers value and oauth.clientSecret in /config", () => {
    write(
      "config.yaml",
      "sandbox:\n  backend: docker\npi:\n  mcp:\n    servers:\n" +
        "      docs: { command: docs-mcp, env: { DOCS_KEY: 'literal-pasted-key-123' } }\n" +
        "      example: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer pasted-token-456' } }\n" +
        "      sentry: { url: 'https://mcp.sentry.dev/mcp', oauth: { clientId: abc, clientSecret: '${SENTRY_SECRET}' } }\n",
    );
    loadConfig();
    const shown = JSON.stringify(getPublicConfig());
    expect(shown).not.toContain("literal-pasted-key-123");
    expect(shown).not.toContain("pasted-token-456");
    expect(shown).not.toContain("SENTRY_SECRET");
    const servers = (getPublicConfig().merged as { pi: { mcp: { servers: Record<string, Record<string, unknown>> } } }).pi.mcp.servers;
    expect(servers.docs!.env).toEqual({ DOCS_KEY: "[redacted]" });
    expect(servers.example!.headers).toEqual({ Authorization: "[redacted]" });
    expect(servers.sentry!.oauth).toEqual({ clientId: "abc", clientSecret: "[redacted]" });
    expect(servers.example!.url).toBe("https://mcp.example.com/mcp"); // routing stays legible
  });

  it("masks the values the servers reference from boot, like a provider key", () => {
    vi.stubEnv("EXAMPLE_KEY", "example-secret-value-789");
    write("config.yaml", "pi:\n  mcp:\n    servers:\n      example: { url: 'https://mcp.example.com/mcp', headers: { X-Key: '${EXAMPLE_KEY}' } }\n");
    loadConfig();
    expect(redactSecrets("got example-secret-value-789")).not.toContain("example-secret-value-789");
  });
});
