import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  loadWebSearchExtension,
  isMisconfigurationSkip,
  DEFAULT_MAX_CALLS,
} from "../../../src/extensions/web-search/index.js";

describe("loadWebSearchExtension", () => {
  test("no keys present → silent skip, no tools", () => {
    const r = loadWebSearchExtension({ env: {} });
    assert.equal(r.status, "skipped");
    assert.equal(r.reason, "no-credentials");
    assert.equal(r.customTools.length, 0);
    assert.equal(r.toolNames.length, 0);
    assert.equal(isMisconfigurationSkip(r), false);
  });

  test("--no-web-search → skipped, disabled-by-flag, no tools", () => {
    const r = loadWebSearchExtension({
      webSearch: false,
      env: { TAVILY_API_KEY: "tvly-x" },
    });
    assert.equal(r.status, "skipped");
    assert.equal(r.reason, "disabled-by-flag");
    assert.equal(r.customTools.length, 0);
  });

  test("Tavily key set → configured, two tools, default max calls", () => {
    const r = loadWebSearchExtension({ env: { TAVILY_API_KEY: "tvly-x" } });
    assert.equal(r.status, "configured");
    assert.equal(r.provider, "tavily");
    assert.deepEqual(r.toolNames.sort(), ["web_fetch", "web_search"]);
    assert.equal(r.maxCalls, DEFAULT_MAX_CALLS);
  });

  test("custom max calls is honored and clamped to >=1", () => {
    const r1 = loadWebSearchExtension({
      env: { TAVILY_API_KEY: "tvly-x" },
      webSearchMaxCalls: 5,
    });
    assert.equal(r1.maxCalls, 5);

    const r2 = loadWebSearchExtension({
      env: { TAVILY_API_KEY: "tvly-x" },
      webSearchMaxCalls: 0,
    });
    assert.equal(r2.maxCalls, 1);
  });

  test("explicit provider with missing key → misconfig skip", () => {
    const r = loadWebSearchExtension({
      webSearchProvider: "brave",
      env: { TAVILY_API_KEY: "tvly-x" },
    });
    assert.equal(r.status, "skipped");
    assert.equal(r.reason, "no-credentials");
    assert.equal(r.provider, "brave");
    assert.equal(isMisconfigurationSkip(r), true);
  });
});

describe("loadWebSearchExtension — base URL override", () => {
  async function searchUrl(env: Record<string, string>): Promise<string> {
    const urls: string[] = [];
    const r = loadWebSearchExtension({
      env,
      fetchImpl: (async (url: string) => {
        urls.push(url);
        return new Response(JSON.stringify({ results: [], web: { results: [] } }), {
          headers: { "content-type": "application/json" },
        });
      }) as never,
    });
    assert.equal(r.status, "configured");
    const search = r.customTools.find((t) => t.name === "web_search")!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (search.execute as any)("id", { query: "q" }, undefined, undefined, {});
    return urls[0];
  }

  test("each provider's <KEY>_BASE_URL env var moves its endpoint", async () => {
    assert.equal(await searchUrl({ TAVILY_API_KEY: "k", TAVILY_API_BASE_URL: "http://gw/t/" }), "http://gw/t/search");
    assert.equal(await searchUrl({ EXA_API_KEY: "k", EXA_API_BASE_URL: "http://gw/e" }), "http://gw/e/search");
    assert.ok((await searchUrl({ BRAVE_SEARCH_API_KEY: "k", BRAVE_SEARCH_API_BASE_URL: "http://gw/b/res/v1" })).startsWith("http://gw/b/res/v1/web/search?"));
  });

  test("a base URL that is not http(s) is a misconfiguration skip", () => {
    const r = loadWebSearchExtension({ env: { TAVILY_API_KEY: "k", TAVILY_API_BASE_URL: "file:///etc" } });
    assert.equal(r.status, "skipped");
    assert.equal(r.reason, "invalid-config");
    assert.equal(isMisconfigurationSkip(r), true);
  });
});
