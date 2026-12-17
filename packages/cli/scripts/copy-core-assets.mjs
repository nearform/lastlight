#!/usr/bin/env node
// Stage the built-ins `lastlight fork` copies FROM into this package, as data,
// so fork works offline in an overlay repo with no core checkout and always
// matches this CLI's version (#435 Phase 6 — user decision 2026-12-16).
//
// Source of truth is `apps/server/` (lastlight-core). Copying its files is a
// data dependency only: the CLI never imports core code (root CLAUDE.md
// invariant). Staged into `core-assets/`, laid out exactly like a core root so
// fork-cli reads it the same way it reads a checkout (`--home`):
//
//   core-assets/workflow-assets.json      which prompts + skills each built-in declares
//   core-assets/workflow-sources/**       every version's source snapshot (--upstream-diff needs old ones)
//   core-assets/workflows/prompts/**      the prompt templates (--with-assets, fork all, classifier)
//   core-assets/skills/**                 the skill directories (--with-assets, fork all)
//   core-assets/agent-context/*.md        soul/rules/security (fork agent-context)
//
// A BUILD ARTIFACT — gitignored here, shipped via `files`. Runs on `prebuild`
// and `prepack` (fails loudly if a source is missing, so a tarball can never
// ship without it) and on `prepare` with `--if-present` (a plain `pnpm install`
// in a context that has no apps/server — the docker install stage — skips).
// `tests/core-assets-bundle.test.ts` pins the staged copy to the sources.
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const coreRoot = resolve(pkgRoot, "..", "..", "apps", "server");
const dest = join(pkgRoot, "core-assets");
const ifPresent = process.argv.includes("--if-present");

/** Paths (relative to apps/server) staged verbatim. Keep in step with the test. */
const CORE_ASSET_PATHS = [
  "workflow-assets.json",
  "workflow-sources",
  "workflows/prompts",
  "skills",
  "agent-context",
];

const missing = CORE_ASSET_PATHS.filter((p) => !existsSync(join(coreRoot, p)));
if (missing.length) {
  if (ifPresent) {
    console.log(`[copy-core-assets] ${coreRoot} not present — skipped (built-ins staged at build time)`);
    process.exit(0);
  }
  console.error(`[copy-core-assets] source missing under ${coreRoot}: ${missing.join(", ")}`);
  process.exit(1);
}

rmSync(dest, { recursive: true, force: true });
for (const rel of CORE_ASSET_PATHS) {
  const to = join(dest, rel);
  mkdirSync(dirname(to), { recursive: true });
  cpSync(join(coreRoot, rel), to, { recursive: true });
}
console.log(`[copy-core-assets] staged ${CORE_ASSET_PATHS.join(", ")} from ${coreRoot}`);
