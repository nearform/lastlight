/**
 * Source snapshots of the built-in workflows (#435 Phase 6, decision 4).
 *
 *   pnpm --filter lastlight-core sources        # write workflow-sources/
 *
 * Writes `workflow-sources/<name>@<version>.ts`, a byte copy of each port's
 * source at its current version, and `workflow-sources/current.json`
 * (`{ <name>: <version> }`). Both ship in core's `files`, as data the CLI
 * reads (it may never import core):
 *
 * - `lastlight fork <wf>` copies `<wf>@<current>.ts` into the overlay;
 * - `lastlight fork <wf> --upstream-diff` diffs the snapshot of the version a
 *   fork was taken from (its `forkedFrom.version`) against the current one.
 *
 * A snapshot of an older version is never deleted or rewritten: it is the base
 * every fork taken from that version diffs against. Only the current version's
 * snapshot follows the source (a port edited without a version bump, which a
 * port with no park point may do, rewrites it).
 *
 * `tests/workflows/durable/workflow-sources.test.ts` pins the current
 * snapshots and `current.json` to the ports.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtInDurableWorkflows } from "../src/workflows/durable/workflows/index.js";

export const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCES_DIR = join(SERVER, "workflow-sources");
export const PORTS_DIR = join(SERVER, "src/workflows/durable/workflows");
export const CURRENT_FILE = "current.json";

export const sourceFileName = (name: string, version: string): string => `${name}@${version}.ts`;

/** Each built-in's name, version and port source. */
export function builtInSources(): { name: string; version: string; source: string }[] {
  return [...builtInDurableWorkflows]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((d) => ({ name: d.name, version: d.version, source: readFileSync(join(PORTS_DIR, `${d.name}.ts`), "utf8") }));
}

/** `current.json`'s text: each built-in's current version. */
export function currentIndex(): string {
  const index: Record<string, string> = {};
  for (const s of builtInSources()) index[s.name] = s.version;
  return `${JSON.stringify(index, null, 2)}\n`;
}

function generate(): number {
  mkdirSync(SOURCES_DIR, { recursive: true });
  for (const s of builtInSources()) {
    writeFileSync(join(SOURCES_DIR, sourceFileName(s.name, s.version)), s.source);
    process.stdout.write(`${sourceFileName(s.name, s.version)}\n`);
  }
  writeFileSync(join(SOURCES_DIR, CURRENT_FILE), currentIndex());
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = generate();
}
