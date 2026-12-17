/**
 * The registry loads the built-ins by name from `apps/server/workflows/`
 * (source) or `dist/builtin-workflows/` (built), since they sit outside
 * core's `src/` and `tsc` cannot import them statically. These pin the name
 * list to the directory, so a new built-in that is never registered (or a
 * registered name with no file) fails here rather than at boot.
 */
import { describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUILT_IN_NAMES, builtInDurableWorkflows, builtInWorkflowUrl } from "#src/workflows/durable/registry.js";

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WORKFLOWS_DIR = join(SERVER, "workflows");

describe("built-in workflow registry", () => {
  it("registers every workflows/*.ts, and nothing else", () => {
    const files = readdirSync(WORKFLOWS_DIR)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => f.slice(0, -3))
      .sort();
    expect([...BUILT_IN_NAMES].sort()).toEqual(files);
  });

  it("each built-in defines the workflow its file is named after", () => {
    expect(builtInDurableWorkflows.map((d) => d.name)).toEqual([...BUILT_IN_NAMES]);
  });

  it("finds a built-in beside the sources, or in dist/builtin-workflows once built", () => {
    const fromSource = pathToFileURL(join(SERVER, "src/workflows/durable/registry.ts")).href;
    const fromDist = pathToFileURL(join(SERVER, "dist/workflows/durable/registry.js")).href;
    expect(fileURLToPath(builtInWorkflowUrl("build", fromSource))).toBe(join(SERVER, "workflows/build.ts"));
    expect(fileURLToPath(builtInWorkflowUrl("build", fromDist))).toBe(join(SERVER, "dist/builtin-workflows/build.js"));
  });
});
