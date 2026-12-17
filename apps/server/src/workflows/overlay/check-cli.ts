#!/usr/bin/env node
/**
 * `lastlight-workflows` — validate an overlay against this core before it is
 * deployed (#435 Phase 6, slice 4; review fix: deploy safety). Ships in the
 * agent image (on PATH there), where `lastlight server update` and the
 * overlay's `validate.yml` run it:
 *
 * ```
 * docker run --rm --entrypoint lastlight-workflows -v "$PWD:/overlay:ro" \
 *   ghcr.io/nearform/lastlight-agent:<version> check /overlay [--previous-hashes <file>]
 * ```
 *
 * `check <overlayDir>`: the overlay's TypeScript workflows (typecheck, the
 * loader's checks) and every DB-free boot refusal (`runBootChecks`, the same
 * function boot runs; config, catalog, triggers, option blocks), with or
 * without `workflows/*.ts`. `<overlay>/secrets/.env` is read first when
 * present, as the container's entrypoint reads it, so config that depends on
 * the deployment's env is checked as it will boot. `--previous-hashes <file>`
 * (the JSON `hashes` prints) applies the version rule too. `--no-secrets`
 * (the overlay's PR CI, which has no `secrets/`) skips ONLY the presence of
 * secrets the config requires (e.g. `JIRA_*` with `jira.enabled`); every
 * structural check still runs. Exit 0: valid.
 * Exit 1: problems, one per line as `file:line:col: message`, paths relative
 * to the overlay. Exit 2: usage.
 *
 * `hashes`: run INSIDE the running agent container (`docker compose exec`),
 * prints the overlay-workflow source records its last boot stored in the state
 * db (`harness_settings` `overlay-workflow-sources`) as JSON, `{}` when none.
 *
 * Output goes to stdout/stderr directly rather than through the logger: this
 * is a foreground tool a human or CI log reads, not the harness process.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadDotEnv } from "../../config/config.js";
import { checkOverlay, formatProblem } from "./check.js";
import type { OverlaySourceRecords } from "./versions.js";

const USAGE = "usage: lastlight-workflows check <overlayDir> [--previous-hashes <file>] [--no-secrets]\n       lastlight-workflows hashes\n";

function readPreviousHashes(file: string): OverlaySourceRecords {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`--previous-hashes ${file}: expected a JSON object of { version, hash } records`);
  }
  return parsed as OverlaySourceRecords;
}

async function check(args: string[]): Promise<number> {
  const [dir, ...rest] = args;
  let previousFile: string | undefined;
  let requireSecrets = true;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--previous-hashes" && rest[i + 1]) previousFile = rest[++i];
    else if (rest[i] === "--no-secrets") requireSecrets = false;
    else {
      process.stderr.write(USAGE);
      return 2;
    }
  }
  if (!dir) {
    process.stderr.write(USAGE);
    return 2;
  }
  const root = resolve(dir);
  if (requireSecrets) loadDotEnv(join(root, "secrets", ".env"));
  const previousHashes = previousFile ? readPreviousHashes(previousFile) : undefined;
  const result = await checkOverlay(root, { ...(previousHashes ? { previousHashes } : {}), requireSecrets });
  if (!result.problems.length) {
    process.stdout.write(
      result.workflows.length
        ? `${result.workflows.length} overlay workflow(s) OK: ${result.workflows.join(", ")}\n`
        : `No overlay workflows in ${root}/workflows; config and workflow catalog OK.\n`,
    );
    if (!previousHashes && result.workflows.length) {
      process.stdout.write("Version rule not checked (no running server's records given); boot still enforces it.\n");
    }
    return 0;
  }
  for (const p of result.problems) process.stderr.write(`${formatProblem(p)}\n`);
  process.stderr.write(`\n${result.problems.length} problem(s) in ${root}\n`);
  return 1;
}

async function hashes(): Promise<number> {
  const { loadConfig } = await import("../../config/config.js");
  const { StateDb } = await import("../../state/db.js");
  const { readOverlaySourceRecords } = await import("./versions.js");
  const config = loadConfig();
  const target = config.database.url ?? config.dbPath;
  // A SQLite file that does not exist yet means no boot has recorded anything.
  if (!config.database.url && !existsSync(target)) {
    process.stdout.write("{}\n");
    return 0;
  }
  const db = await StateDb.open(target, { driver: config.database.driver, poolMax: 1 });
  try {
    process.stdout.write(`${JSON.stringify(await readOverlaySourceRecords(db))}\n`);
    return 0;
  } finally {
    await db.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "check") return check(rest);
  if (cmd === "hashes" && rest.length === 0) return hashes();
  process.stderr.write(USAGE);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`lastlight-workflows: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  },
);
