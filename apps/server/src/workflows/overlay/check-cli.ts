#!/usr/bin/env node
/**
 * `lastlight-workflows` — validate an overlay's TypeScript workflows against
 * this core (#435 Phase 6, slice 4). Ships in the agent image (on PATH there),
 * where `lastlight server update` and the overlay's `validate.yml` run it:
 *
 * ```
 * docker run --rm --entrypoint lastlight-workflows -v "$PWD:/overlay:ro" \
 *   ghcr.io/nearform/lastlight-agent:<version> check /overlay
 * ```
 *
 * Exit 0: valid (or no `workflows/*.ts`). Exit 1: problems, one per line as
 * `file:line:col: message`, paths relative to the overlay. Exit 2: usage.
 *
 * Output goes to stdout/stderr directly rather than through the logger: this
 * is a foreground tool a human or CI log reads, not the harness process.
 */
import { resolve } from "node:path";
import { checkOverlay, formatProblem } from "./check.js";

const USAGE = "usage: lastlight-workflows check <overlayDir>\n";

async function main(argv: string[]): Promise<number> {
  const [cmd, dir] = argv;
  if (cmd !== "check" || !dir) {
    process.stderr.write(USAGE);
    return 2;
  }
  const root = resolve(dir);
  const result = await checkOverlay(root);
  if (!result.workflows.length) {
    process.stdout.write(`No overlay workflows in ${root}/workflows: nothing to check.\n`);
    return 0;
  }
  if (!result.problems.length) {
    process.stdout.write(`${result.workflows.length} overlay workflow(s) OK: ${result.workflows.join(", ")}\n`);
    return 0;
  }
  for (const p of result.problems) process.stderr.write(`${formatProblem(p)}\n`);
  process.stderr.write(`\n${result.problems.length} problem(s) in ${root}\n`);
  return 1;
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
