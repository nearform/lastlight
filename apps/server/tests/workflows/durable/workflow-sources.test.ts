/**
 * The built-in workflow source snapshots (#435 Phase 6, decision 4):
 * `workflow-sources/<name>@<version>.ts` + `current.json`, data the CLI reads
 * for `lastlight fork` and `--upstream-diff`.
 *
 * - each built-in's snapshot at its current version is byte-identical to its
 *   port's source;
 * - `current.json` names exactly the built-ins and their current versions;
 * - every file in the directory is a `<name>@<version>.ts` snapshot of a
 *   built-in (older versions are kept forever; the script never deletes them).
 *
 * Regenerate with `pnpm --filter lastlight-core sources` and commit
 * workflow-sources/.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  builtInSources,
  currentIndex,
  CURRENT_FILE,
  sourceFileName,
  SOURCES_DIR,
} from "../../../scripts/workflow-sources.js";

const REGENERATE = "out of date: run `pnpm --filter lastlight-core sources` and commit workflow-sources/";

describe("workflow-sources snapshots", () => {
  const sources = builtInSources();

  it("hold each built-in's current port source, byte for byte", () => {
    for (const s of sources) {
      const file = join(SOURCES_DIR, sourceFileName(s.name, s.version));
      expect(existsSync(file), `${sourceFileName(s.name, s.version)} is missing: ${REGENERATE}`).toBe(true);
      expect(readFileSync(file, "utf8"), `${sourceFileName(s.name, s.version)} is ${REGENERATE}`).toBe(s.source);
    }
  });

  it("current.json names every built-in at its current version", () => {
    expect(readFileSync(join(SOURCES_DIR, CURRENT_FILE), "utf8"), `${CURRENT_FILE} is ${REGENERATE}`).toBe(currentIndex());
  });

  it("hold only <built-in>@<version>.ts snapshots beside current.json", () => {
    const names = new Set(sources.map((s) => s.name));
    for (const f of readdirSync(SOURCES_DIR)) {
      if (f === CURRENT_FILE) continue;
      const m = /^(.+)@([^@]+)\.ts$/.exec(f);
      expect(m, `${f}: not a <name>@<version>.ts snapshot`).not.toBeNull();
      expect(names.has(m![1]!), `${f}: no built-in is named ${m![1]}`).toBe(true);
    }
  });
});
