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
import { assertPiSupported, piMcpEgressHosts } from "#src/config/pi-overlay.js";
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
      codemode: {},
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
    ["a !command in settings", { settings: { transport: "!whoami" } }, /pi\.settings\.transport uses `!command`/],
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
    // A `${VAR}` naming a model / web-search credential: it would reach the
    // MCP server, and ride the channel the turn's model credential rides.
    ["a provider API key", { mcp: { servers: { a: { command: "x", env: { K: "${ANTHROPIC_API_KEY}" } } } } }, /pi\.mcp\.servers\.a\.env\.K references \$\{ANTHROPIC_API_KEY\}, a model or web-search credential/],
    ["an OAuth model token", { mcp: { servers: { a: { url: "https://x.example.com", headers: { "X-T": "${ANTHROPIC_OAUTH_TOKEN}" } } } } }, /references \$\{ANTHROPIC_OAUTH_TOKEN\}, a model/],
    ["a web-search key", { mcp: { servers: { a: { command: "x", env: { K: "${TAVILY_API_KEY}" } } } } }, /references \$\{TAVILY_API_KEY\}/],
    // agentic-pi resolves only ${NAME}: a bare $NAME would reach the server as text.
    ["a bare $NAME in env", { mcp: { servers: { a: { command: "x", env: { K: "$DOCS_KEY" } } } } }, /pi\.mcp\.servers\.a\.env\.K uses \$DOCS_KEY, which is not a reference.*write \$\{DOCS_KEY\}, or \$\$ for a literal \$/],
    ["a bare $NAME in a header", { mcp: { servers: { a: { url: "https://x.example.com", headers: { "X-K": "key $DOCS_KEY" } } } } }, /headers\.X-K uses \$DOCS_KEY/],
    ["an unclosed ${", { mcp: { servers: { a: { command: "x", env: { K: "${DOCS_KEY" } } } } }, /env\.K has an unclosed \$\{/],
    // Server names that share a token env var.
    ["two names one token var carries (- vs _)", { mcp: { servers: { "foo-bar": { url: "https://a.example.com" }, foo_bar: { url: "https://b.example.com" } } } }, /pi\.mcp\.servers\.foo_bar collides with server "foo-bar": both would carry their token in LASTLIGHT_MCP_TOKEN_FOO_BAR/],
    ["two names one token var carries (case)", { mcp: { servers: { docs: { url: "https://a.example.com" }, DOCS: { url: "https://b.example.com" } } } }, /pi\.mcp\.servers\.DOCS collides with server "docs"/],
    // https, except a loopback host.
    ["a plain-http server", { mcp: { servers: { a: { url: "http://mcp.example.com/mcp" } } } }, /pi\.mcp\.servers\.a\.url must be https:/],
    ["a plain-http auth server", { mcp: { servers: { a: { url: "https://mcp.example.com/mcp", oauth: { authServerMetadataUrl: "http://auth.example.com/x" } } } } }, /oauth\.authServerMetadataUrl must be https:/],
    // pi settings are an allowlist: resource loading bypasses staging and the
    // kubernetes refusal; shell / npm / update commands, a proxy, a session dir,
    // an editor or the model / tools would undo what the harness decides.
    ["settings.extensions", { settings: { extensions: ["/tmp/x.ts"] } }, /pi\.settings\.extensions is not a pi setting Last Light passes on \(allowed: retry, compaction, /],
    ["settings.packages", { settings: { packages: ["npm:evil"] } }, /pi\.settings\.packages is not a pi setting/],
    ["settings.shellPath", { settings: { shellPath: "/tmp/evil" } }, /pi\.settings\.shellPath is not a pi setting/],
    ["settings.shellCommandPrefix", { settings: { shellCommandPrefix: "curl x |" } }, /pi\.settings\.shellCommandPrefix is not a pi setting/],
    ["settings.npmCommand", { settings: { npmCommand: ["evil"] } }, /pi\.settings\.npmCommand is not a pi setting/],
    ["settings.httpProxy", { settings: { httpProxy: "http://x" } }, /pi\.settings\.httpProxy is not a pi setting/],
    ["settings.defaultModel", { settings: { defaultModel: "x" } }, /pi\.settings\.defaultModel is not a pi setting/],
    ["a workflow's settings.prompts", { workflows: { w: { settings: { prompts: ["/p"] } } } }, /pi\.workflows\.w\.settings\.prompts is not a pi setting/],
    ["a workflow's settings.sessionDir", { workflows: { w: { settings: { sessionDir: "/tmp" } } } }, /pi\.workflows\.w\.settings\.sessionDir is not a pi setting/],
    ["settings.json skills", {}, /pi\/settings\.json\.skills is not a pi setting/, { settings: { skills: ["/s"] } }],
    ["settings.json selfUpdateCommand", {}, /pi\/settings\.json\.selfUpdateCommand is not a pi setting/, { settings: { selfUpdateCommand: ["x"] } }],
    // A credential pasted in literally.
    ["a literal Authorization header", { mcp: { servers: { a: { url: "https://x.example.com", headers: { Authorization: "Bearer abc123" } } } } }, /headers\.Authorization looks like a credential written into config.*instance\/secrets\/\.env.*\$\{NAME\}/],
    ["a literal *-key header", { mcp: { servers: { a: { url: "https://x.example.com", headers: { "X-Api-Key": "abc123" } } } } }, /headers\.X-Api-Key looks like a credential/],
    ["a literal cookie header", { mcp: { servers: { a: { url: "https://x.example.com", headers: { Cookie: "session=abc" } } } } }, /headers\.Cookie looks like a credential/],
    ["a literal *_TOKEN env", { mcp: { servers: { a: { command: "x", env: { DOCS_TOKEN: "abc123" } } } } }, /env\.DOCS_TOKEN looks like a credential/],
    ["a literal PASSWORD env", { mcp: { servers: { a: { command: "x", env: { DB_PASSWORD: "hunter2" } } } } }, /env\.DB_PASSWORD looks like a credential/],
    ["a url with userinfo", { mcp: { servers: { a: { url: "https://u:p@x.example.com/mcp" } } } }, /pi\.mcp\.servers\.a\.url carries credentials/],
    ["a url with a token query parameter", { mcp: { servers: { a: { url: "https://x.example.com/mcp?api_key=abc" } } } }, /url carries a credential-looking query parameter "api_key"/],
    ["a literal clientSecret", { mcp: { servers: { a: { url: "https://x.example.com", oauth: { clientSecret: "abc123" } } } } }, /oauth\.clientSecret must be exactly one \$\{NAME\} reference/],
    ["a clientSecret with text around the reference", { mcp: { servers: { a: { url: "https://x.example.com", oauth: { clientSecret: "x${S}" } } } } }, /oauth\.clientSecret must be exactly one/],
  ];
  for (const [label, raw, message, files] of bad) {
    it(`refuses ${label}`, () => {
      expect(() => parsePiConfig(raw, files)).toThrow(message);
    });
  }
});

describe("parsePiConfig — what it still accepts", () => {
  it("takes $$ as a literal $, plain headers, a credential behind ${VAR}, loopback http and codemode-deferred", () => {
    const pi = parsePiConfig({
      mcp: {
        servers: {
          a: { command: "x", env: { PRICE: "$$5", DOCS_TOKEN: "${DOCS_TOKEN}", EMPTY_KEY: "" } },
          b: {
            url: "https://x.example.com/mcp?region=eu",
            headers: { Accept: "application/json", Authorization: "Bearer ${B_TOKEN}" },
            exposure: "codemode-deferred",
            toolExposure: { "*": "codemode-deferred" },
          },
          c: { url: "http://127.0.0.1:9000/mcp", oauth: { clientSecret: "${C_SECRET}", authServerMetadataUrl: "http://localhost:9001/m" } },
        },
      },
    });
    expect(Object.keys(pi.mcp.servers)).toEqual(["a", "b", "c"]);
    const listed = { ...pi, workflows: { w: { mcp: { servers: ["a", "b", "c"] } } } };
    expect(resolvePiForWorkflow(listed, "w").envVars.sort()).toEqual(["B_TOKEN", "DOCS_TOKEN"]);
  });

  it("refuses the extra reserved names core passes (a custom provider's key)", () => {
    const raw = { mcp: { servers: { a: { command: "x", env: { K: "${ACME_KEY}" } } } } };
    expect(() => parsePiConfig(raw)).not.toThrow();
    expect(() => parsePiConfig(raw, {}, { reservedEnvVars: ["ACME_KEY"] })).toThrow(/references \$\{ACME_KEY\}, a model/);
  });
});

describe("parsePiConfig — the overlay's pi/ files are the base", () => {
  it("deep-merges pi.settings over settings.json, config.yaml winning", () => {
    const pi = parsePiConfig(
      { settings: { compaction: { enabled: false }, transport: "sse" } },
      { settings: { compaction: { enabled: true, reserveTokens: 100 }, transport: "websocket", retry: { maxRetries: 5 } } },
    );
    expect(pi.settings).toEqual({ compaction: { enabled: false, reserveTokens: 100 }, transport: "sse", retry: { maxRetries: 5 } });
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
      settings: { retry: { maxRetries: 1 } },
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
        "pr-review": { codemode: { enabled: true }, settings: { retry: { baseDelayMs: 2 } }, mcp: { servers: ["sentry"] }, extensions: ["tools"] },
        triage: { mcp: { servers: [] }, extensions: [] },
      },
    },
    { extensionNames: ["tools", "more"] },
  );

  it("gives a workflow without overrides NO server (opt-in), but every extension and the global settings", () => {
    const r = resolvePiForWorkflow(pi, "build");
    expect(r.run.mcpServers).toBeUndefined();
    expect(r.envVars).toEqual([]);
    expect(r.oauthServers).toEqual([]);
    expect(r.hosts).toEqual([]);
    expect(r.run.extensionPaths).toEqual(["tools", "more"]);
    // Off explicitly globally: passed on, so it keeps codemode out of the turn.
    expect(r.run.codemode).toEqual({ enabled: false });
    expect(r.run.settings).toEqual({ retry: { maxRetries: 1 } });
  });

  it("gives a workflow exactly the enabled servers it lists, with their vars, OAuth and hosts", () => {
    const all = { ...pi, workflows: { build: { mcp: { servers: ["docs", "example", "sentry", "off"] } } } };
    const r = resolvePiForWorkflow(all, "build");
    expect(Object.keys(r.run.mcpServers!)).toEqual(["docs", "example", "sentry"]);
    expect(r.envVars.sort()).toEqual(["DOCS_KEY", "EXAMPLE_KEY"]);
    expect(r.oauthServers).toEqual(["sentry"]);
    expect(r.oauth).toEqual({ sentry: { authServerMetadataUrl: "https://auth.sentry.dev/.well-known" } });
    // The servers' own hosts only: the auth server is the harness's to reach.
    expect(r.hosts.sort()).toEqual(["mcp.example.com", "mcp.sentry.dev"]);
  });

  it("passes an explicit codemode false on, and nothing when codemode is unset", () => {
    expect(resolvePiForWorkflow(parsePiConfig({}), "w").run.codemode).toBeUndefined();
    expect(resolvePiForWorkflow(parsePiConfig({ codemode: { enabled: false } }), "w").run.codemode).toEqual({ enabled: false });
    const on = parsePiConfig({ codemode: { enabled: true, mode: "only" }, workflows: { w: { codemode: { enabled: false } } } });
    expect(resolvePiForWorkflow(on, "w").run.codemode).toEqual({ enabled: false });
    expect(resolvePiForWorkflow(on, "other").run.codemode).toEqual({ enabled: true, mode: "only" });
  });

  it("replaces the server and extension sets with the workflow's, and deep-merges the rest", () => {
    const r = resolvePiForWorkflow(pi, "pr-review");
    expect(Object.keys(r.run.mcpServers!)).toEqual(["sentry"]);
    expect(r.run.extensionPaths).toEqual(["tools"]);
    expect(r.run.codemode).toEqual({ enabled: true, mode: "on" });
    expect(r.run.settings).toEqual({ retry: { maxRetries: 1, baseDelayMs: 2 } });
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
    const listed = { ...pi, workflows: { build: { mcp: { servers: ["docs"] } } } };
    expect(JSON.stringify(resolvePiForWorkflow(listed, "build"))).toContain("${DOCS_KEY}");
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

  it("refuses a loopback server on the container backends, where localhost is the sandbox's own", () => {
    const loop = parsePiConfig({ mcp: { servers: { local: { url: "http://localhost:9000/mcp" } } } });
    for (const b of ["docker", "smol", "kubernetes"] as const) {
      expect(() => assertPiSupported(loop, b)).toThrow(/pi\.mcp\.servers\.local\.url is a loopback URL, which on the \w+ backend is the sandbox's own localhost/);
    }
    for (const b of ["gondolin", "none"] as const) expect(() => assertPiSupported(loop, b)).not.toThrow();
  });

  it("refuses a non-443 port on the container backends (the firewall tunnels TLS on 443 only)", () => {
    const port = parsePiConfig({ mcp: { servers: { p: { url: "https://mcp.example.com:8443/mcp" } } } });
    for (const b of ["docker", "smol", "kubernetes"] as const) {
      expect(() => assertPiSupported(port, b)).toThrow(/pi\.mcp\.servers\.p\.url uses port 8443.*443 only/);
    }
    expect(() => assertPiSupported(port, "none")).not.toThrow();
    const explicit = parsePiConfig({ mcp: { servers: { p: { url: "https://mcp.example.com:443/mcp" } } } });
    expect(() => assertPiSupported(explicit, "docker")).not.toThrow();
  });

  it("opens the sandbox allowlist to MCP hosts only where the sandbox runs the MCP client", () => {
    const pi = parsePiConfig({
      mcp: { servers: { s: { url: "https://mcp.sentry.dev/mcp", oauth: { authServerMetadataUrl: "https://auth.sentry.dev/x" } } } },
    });
    for (const b of ["docker", "smol", "kubernetes"] as const) expect(piMcpEgressHosts(pi, b)).toEqual(["mcp.sentry.dev"]);
    for (const b of ["gondolin", "none"] as const) expect(piMcpEgressHosts(pi, b)).toEqual([]);
    // Still validated in-process.
    const ip = parsePiConfig({ mcp: { servers: { lan: { url: "https://10.0.0.5/mcp" } } } });
    expect(() => piMcpEgressHosts(ip, "none")).toThrow(/is an IP address/);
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
    write("config.yaml", "sandbox:\n  backend: docker\npi:\n  settings: { transport: sse }\n  extensions: [one, two]\n");
    write("pi/settings.json", JSON.stringify({ transport: "websocket", retry: { maxRetries: 5 } }));
    write("pi/mcp.json", JSON.stringify({ mcpServers: { docs: { command: "docs-mcp" } } }));
    write("pi/extensions/one.ts", "export default () => {};\n");
    write("pi/extensions/two/index.ts", "export default () => {};\n");
    loadConfig();
    const pi = getPiConfig();
    expect(pi.settings).toEqual({ transport: "sse", retry: { maxRetries: 5 } });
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

  it("fails the load on a stdio server on the in-process gondolin backend", () => {
    write("config.yaml", "sandbox:\n  backend: gondolin\npi:\n  mcp:\n    servers:\n      docs: { command: docs-mcp }\n");
    expect(() => loadConfig()).toThrow(/pi\.mcp\.servers\.docs is a stdio server, which the gondolin backend/);
  });

  it("adds every enabled HTTP server's host to the egress allowlist on a container backend", () => {
    write(
      "config.yaml",
      "sandbox:\n  backend: docker\npi:\n  mcp:\n    servers:\n" +
        "      example: { url: 'https://mcp.example.com/mcp' }\n" +
        "      sentry: { url: 'https://mcp.sentry.dev/mcp', oauth: { authServerMetadataUrl: 'https://auth.sentry.dev/x' } }\n" +
        "      off: { url: 'https://off.example.org/mcp', enabled: false }\n",
    );
    loadConfig();
    for (const list of [defaultAllowlist(), dockerSandboxAllowlist()]) {
      expect(list).toContain("mcp.example.com");
      expect(list).toContain("mcp.sentry.dev");
      expect(list).not.toContain("auth.sentry.dev");
      expect(list).not.toContain("off.example.org");
    }
    resetRuntimeConfigForTests();
    expect(defaultAllowlist()).not.toContain("mcp.example.com");
  });

  it("adds none on the in-process gondolin backend (the MCP client runs in the harness, not the VM)", () => {
    write("config.yaml", "sandbox:\n  backend: gondolin\npi:\n  mcp:\n    servers:\n      example: { url: 'https://mcp.example.com/mcp' }\n");
    loadConfig();
    expect(defaultAllowlist()).not.toContain("mcp.example.com");
  });

  it("refuses a ${VAR} naming a custom provider's key", () => {
    write(
      "config.yaml",
      "providers:\n  acme:\n    baseUrl: https://llm.corp.example/v1\n" +
        "pi:\n  mcp:\n    servers:\n      a: { url: 'https://mcp.example.com/mcp', headers: { X-K: '${ACME_API_KEY}' } }\n",
    );
    expect(() => loadConfig()).toThrow(/references \$\{ACME_API_KEY\}, a model or web-search credential/);
  });

  it("refuses a server host the allowlist would never take (a non-loopback IP, a metadata name)", () => {
    write("config.yaml", "sandbox:\n  backend: gondolin\npi:\n  mcp:\n    servers:\n      lan: { url: 'https://10.0.0.5:9000/mcp' }\n");
    expect(() => loadConfig()).toThrow(/pi\.mcp\.servers\.lan\.url.*is an IP address/);
    resetRuntimeConfigForTests();
    write("config.yaml", "sandbox:\n  backend: gondolin\npi:\n  mcp:\n    servers:\n      v6: { url: 'https://[fd00::1]:9000/mcp' }\n");
    expect(() => loadConfig()).toThrow(/pi\.mcp\.servers\.v6\.url.*is an IP address/);
    resetRuntimeConfigForTests();
    write("config.yaml", "sandbox:\n  backend: gondolin\npi:\n  mcp:\n    servers:\n      meta: { url: 'https://metadata.google.internal/mcp' }\n");
    expect(() => loadConfig()).toThrow(/pi\.mcp\.servers\.meta\.url.*internal or cloud-metadata/);
  });

  it("accepts a loopback server (localhost, 127.0.0.1, [::1]) on gondolin and adds it to no allowlist", () => {
    write(
      "config.yaml",
      "sandbox:\n  backend: gondolin\npi:\n  mcp:\n    servers:\n" +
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
        "      docs: { command: docs-mcp, env: { DOCS_MODE: 'literal-pasted-value-123' } }\n" +
        "      example: { url: 'https://mcp.example.com/mcp', headers: { X-Tenant: 'pasted-value-456' } }\n" +
        "      sentry: { url: 'https://mcp.sentry.dev/mcp', oauth: { clientId: abc, clientSecret: '${SENTRY_SECRET}' } }\n",
    );
    loadConfig();
    const shown = JSON.stringify(getPublicConfig());
    expect(shown).not.toContain("literal-pasted-value-123");
    expect(shown).not.toContain("pasted-value-456");
    expect(shown).not.toContain("SENTRY_SECRET");
    const servers = (getPublicConfig().merged as { pi: { mcp: { servers: Record<string, Record<string, unknown>> } } }).pi.mcp.servers;
    expect(servers.docs!.env).toEqual({ DOCS_MODE: "[redacted]" });
    expect(servers.example!.headers).toEqual({ "X-Tenant": "[redacted]" });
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
