import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

import { parseArgs } from "../src/args.js";
import { PI_CONFIG_ENV, parsePiRunConfig, resolveTemplate, templateNames, validatePiRunConfig } from "../src/pi-config.js";
import { run } from "../src/index.js";

const BASE = ["--model", "openai/gpt-5.4-nano"];

describe("CLI: --pi-config / AGENTIC_PI_PI_CONFIG / --extension", () => {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env[PI_CONFIG_ENV];
    delete process.env[PI_CONFIG_ENV];
  });
  afterEach(() => {
    if (previous === undefined) delete process.env[PI_CONFIG_ENV];
    else process.env[PI_CONFIG_ENV] = previous;
  });

  test("the env var is read when no flag is given", () => {
    process.env[PI_CONFIG_ENV] = '{"codemode":{"enabled":true},"toolSearch":true}';
    assert.deepEqual(parseArgs(BASE).piConfig, { codemode: { enabled: true }, toolSearch: true });
  });

  test("the flag wins over the env var, wholesale", () => {
    process.env[PI_CONFIG_ENV] = '{"toolSearch":true}';
    const c = parseArgs([...BASE, "--pi-config", '{"codemode":{"enabled":true,"mode":"only"}}']);
    assert.deepEqual(c.piConfig, { codemode: { enabled: true, mode: "only" } });
  });

  test("--extension is repeatable, resolved, and appended to extensionPaths", () => {
    const c = parseArgs([
      ...BASE,
      "--extension",
      "rel/one.ts",
      "--pi-config",
      '{"extensionPaths":["/abs/zero.ts"]}',
      "--extension",
      "/abs/two",
    ]);
    assert.deepEqual(c.piConfig?.extensionPaths, ["/abs/zero.ts", resolve("rel/one.ts"), "/abs/two"]);
  });

  test("--extension alone creates a pi config", () => {
    assert.deepEqual(parseArgs([...BASE, "--extension", "/x.ts"]).piConfig, { extensionPaths: ["/x.ts"] });
  });

  test("no flag, no env: no pi config", () => {
    assert.equal(parseArgs(BASE).piConfig, undefined);
  });

  test("bad JSON is a hard error, from the flag and from the env", () => {
    assert.throws(() => parseArgs([...BASE, "--pi-config", "{nope"]), /--pi-config must be JSON/);
    process.env[PI_CONFIG_ENV] = "[1,2";
    assert.throws(() => parseArgs(BASE), /AGENTIC_PI_PI_CONFIG must be JSON/);
  });

  test("a well-formed but invalid config is a hard error too", () => {
    assert.throws(() => parseArgs([...BASE, "--pi-config", '{"codemode":{"enabled":"yes"}}']), /codemode.enabled/);
  });
});

describe("validatePiRunConfig", () => {
  const bad: Array<[string, unknown, RegExp]> = [
    ["unknown top-level key", { mcp: {} }, /\.mcp: unknown key/],
    ["!command in env", { mcpServers: { s: { command: "x", env: { K: "!cat /etc/passwd" } } } }, /"!command" values are refused/],
    ["!command in headers", { mcpServers: { s: { url: "https://h/mcp", headers: { A: " !gh auth token" } } } }, /"!command"/],
    ["oauth", { mcpServers: { s: { url: "https://h/mcp", oauth: {} } } }, /harness owns MCP sign-in/],
    ["auth", { mcpServers: { s: { url: "https://h/mcp", auth: { provider: "x" } } } }, /harness owns MCP sign-in/],
    ["sse", { mcpServers: { s: { url: "https://h/sse", type: "sse" } } }, /SSE transport is not supported/],
    ["both command and url", { mcpServers: { s: { command: "x", url: "https://h" } } }, /exactly one/],
    ["neither", { mcpServers: { s: { description: "?" } } }, /exactly one/],
    ["bad server name", { mcpServers: { "a b": { command: "x" } } }, /server names/],
    ["unknown server key", { mcpServers: { s: { command: "x", shell: true } } }, /\.shell: unknown key/],
    ["bad exposure", { mcpServers: { s: { command: "x", exposure: "everywhere" } } }, /exposure must be one of/],
    ["headers on stdio", { mcpServers: { s: { command: "x", headers: {} } } }, /only http servers take headers/],
    ["non-http url", { mcpServers: { s: { url: "file:///etc" } } }, /must be http/],
    ["codemode mode", { codemode: { enabled: true, mode: "sometimes" } }, /codemode.mode/],
    ["extensionPaths", { extensionPaths: [""] }, /extensionPaths\[0\]/],
    ["not an object", [], /must be a JSON object/],
  ];
  for (const [name, value, re] of bad) {
    test(`refuses: ${name}`, () => {
      assert.throws(() => validatePiRunConfig(value, "cfg"), re);
    });
  }

  test("accepts the contract's shapes", () => {
    const cfg = {
      settings: { compaction: { enabled: false } },
      codemode: { enabled: true, mode: "on", inlineBudget: 0, models: false },
      toolSearch: false,
      mcpServers: {
        docs: { command: "docs-mcp", args: ["--stdio"], env: { DOCS_KEY: "${DOCS_KEY}" }, exposure: "codemode" },
        web: {
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer ${LASTLIGHT_MCP_TOKEN_WEB}" },
          timeout: 60,
          toolExposure: { "get_*": "direct" },
        },
      },
      extensionPaths: ["/staged/ext.ts"],
    };
    assert.deepEqual(validatePiRunConfig(cfg, "cfg"), cfg);
    assert.deepEqual(parsePiRunConfig(JSON.stringify(cfg), "cfg"), cfg);
  });

  test("accepts every pi exposure, codemode-deferred included, per server and per tool", () => {
    for (const exposure of ["codemode", "codemode-deferred", "deferred", "direct", "hidden"]) {
      const cfg = { mcpServers: { s: { command: "x", exposure, toolExposure: { "a_*": exposure } } } };
      assert.deepEqual(validatePiRunConfig(cfg, "cfg"), cfg);
    }
  });

  test("run() validates piConfig before doing anything", async () => {
    await assert.rejects(
      run({ model: "scripted/never", prompt: "x", piConfig: { mcpServers: { s: { url: "https://h", oauth: {} } } } }),
      /piConfig\.mcpServers\.s\.oauth/,
    );
  });
});

describe("resolveTemplate (braced only, a given map)", () => {
  test("${VAR} resolves; $$ is a literal $", () => {
    assert.deepEqual(resolveTemplate("Bearer ${T}", { T: "abc" }), { value: "Bearer abc", missing: [] });
    assert.deepEqual(resolveTemplate("${A}-${B}", { A: "1", B: "2" }), { value: "1-2", missing: [] });
    assert.deepEqual(resolveTemplate("$$5 $${T}", { T: "abc" }), { value: "$5 ${T}", missing: [] });
  });

  test("a bare $NAME is literal text, never a lookup", () => {
    // A header of "$GIT_TOKEN" must not send the harness's token anywhere.
    assert.deepEqual(resolveTemplate("$GIT_TOKEN", { GIT_TOKEN: "ghs_secret" }), { value: "$GIT_TOKEN", missing: [] });
    assert.deepEqual(resolveTemplate("pa$word $! $ ${", { word: "x" }), { value: "pa$word $! $ ${", missing: [] });
    assert.deepEqual(resolveTemplate("${not a name}", {}), { value: "${not a name}", missing: [] });
  });

  test("templateNames lists the braced references only", () => {
    assert.deepEqual(templateNames("Bearer ${T} $U ${T} $${V}"), ["T"]);
  });

  test("unset and empty are both missing, each named once", () => {
    assert.deepEqual(resolveTemplate("${X}${Y}${X}", { Y: "" }).missing, ["X", "Y"]);
  });
});
