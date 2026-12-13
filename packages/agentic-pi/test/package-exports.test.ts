import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

// The published package grew an `exports` map for `agentic-pi/testing`. Before
// it there was none, so `require("agentic-pi")` (Node 22 require(esm)) and any
// `agentic-pi/dist/...` deep import resolved. These checks keep both working.
// Reads package.json rather than resolving dist/, which `test` does not build.

const pkgDir = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const exportsMap = pkg.exports as Record<string, string | Record<string, string>>;

test("exports keeps the ./dist/* passthrough and package.json", () => {
  assert.equal(exportsMap["./dist/*"], "./dist/*");
  assert.equal(exportsMap["./package.json"], "./package.json");
});

test("every conditional entry resolves for require as well as import", () => {
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (typeof target === "string") continue;
    assert.ok(target.default, `${subpath} needs a "default" condition, not import-only`);
    assert.equal(target.import, undefined, `${subpath}: use "default", not "import"`);
  }
});

test("each conditional entry points at a dist file with a src source", () => {
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (typeof target === "string") continue;
    const src = target.default.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts");
    assert.ok(existsSync(join(pkgDir, src)), `${subpath} → ${target.default} has no ${src}`);
    assert.equal(target.types, target.default.replace(/\.js$/, ".d.ts"));
  }
  assert.equal(exportsMap["."] && (exportsMap["."] as Record<string, string>).default, pkg.main);
});
