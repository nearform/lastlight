/**
 * The engine package version a run starts under (`workflow_runs.engine_version`,
 * e.g. `openworkflow@0.12.0`), so a run parked across an upgrade says which
 * engine recorded its history. Read off the installed package on disk:
 * openworkflow's `exports` map does not expose its `package.json`.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

let cached: string | undefined;

export function engineVersion(): string {
  if (cached) return cached;
  try {
    // The entry point is `<pkg>/dist/index.js`; walk up to the package root.
    let dir = dirname(createRequire(import.meta.url).resolve("openworkflow"));
    for (let i = 0; i < 4; i++, dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as { name?: string; version?: string };
        if (pkg.name === "openworkflow" && pkg.version) return (cached = `openworkflow@${pkg.version}`);
      } catch {
        // not this level
      }
    }
  } catch {
    // unresolvable: fall through
  }
  return (cached = "openworkflow@unknown");
}
