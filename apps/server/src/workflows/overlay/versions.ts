/**
 * Overlay workflow versions (#435 Phase 6, decision 3).
 *
 * A parked run resumes by replaying its workflow's code from the top, so code
 * that changes under a run must change its `version` too: the retired-version
 * sweep then fails the old version's runs cleanly instead of replaying them
 * against different steps. Core's own ports are held to that by the graph
 * gate in CI; an overlay has no CI of ours, so boot holds it instead. Each
 * overlay workflow's source hash and version are recorded in the state db
 * (`harness_settings`, key {@link OVERLAY_SOURCES_SETTING}); a boot that finds
 * a workflow whose hash changed while its version did not is refused, naming
 * the file.
 */

import type { StateDb } from "../../state/db.js";
import type { OverlayWorkflow } from "./load.js";

/** The `harness_settings` key holding `{ [workflow]: { version, hash } }`. */
export const OVERLAY_SOURCES_SETTING = "overlay-workflow-sources";

export interface OverlaySourceRecord {
  version: string;
  hash: string;
}

/** `{ [workflow]: { version, hash } }`, as recorded at the last boot. */
export type OverlaySourceRecords = Record<string, OverlaySourceRecord>;

/** One overlay workflow edited without a version bump. */
export interface OverlayVersionProblem {
  /** The workflow's file, as loaded. */
  file: string;
  workflow: string;
  message: string;
}

/**
 * THE rule (decision 3), shared by boot ({@link checkOverlayVersions}) and the
 * deploy check (`check.ts`, given the running server's records): a workflow
 * whose recorded version equals its current one while its source hash
 * differs. A workflow with no record, or a bumped version, passes.
 */
export function overlayVersionProblems(
  stored: OverlaySourceRecords,
  loaded: readonly Pick<OverlayWorkflow, "definition" | "file" | "hash">[],
): OverlayVersionProblem[] {
  const problems: OverlayVersionProblem[] = [];
  for (const w of loaded) {
    const prev = stored[w.definition.name];
    if (prev && prev.version === w.definition.version && prev.hash !== w.hash) {
      problems.push({
        file: w.file,
        workflow: w.definition.name,
        message:
          `workflow "${w.definition.name}" changed since the last boot but its version is still ` +
          `"${w.definition.version}". Bump \`version\` in its defineWorkflow (runs parked under the old version ` +
          "are then stopped with a re-run link instead of replaying changed code).",
      });
    }
  }
  return problems;
}

/** The records the last boot wrote (empty when none). */
export async function readOverlaySourceRecords(db: Pick<StateDb, "getSetting">): Promise<OverlaySourceRecords> {
  return (await db.getSetting<OverlaySourceRecords>(OVERLAY_SOURCES_SETTING))?.value ?? {};
}

/**
 * Check every loaded overlay workflow against the last recorded boot, then
 * record this boot's. Throws naming each file edited without a version bump;
 * records nothing in that case. Entries of workflows no longer in the overlay
 * stay recorded: one re-added later under the same version must match.
 */
export async function checkOverlayVersions(
  db: Pick<StateDb, "getSetting" | "setSetting">,
  loaded: readonly OverlayWorkflow[],
): Promise<void> {
  if (!loaded.length) return;
  const stored = await readOverlaySourceRecords(db);
  const problems = overlayVersionProblems(stored, loaded);
  if (problems.length) throw new Error(problems.map((p) => `${p.file}: ${p.message}`).join("\n"));
  const next: OverlaySourceRecords = { ...stored };
  for (const w of loaded) next[w.definition.name] = { version: w.definition.version, hash: w.hash };
  if (JSON.stringify(next) !== JSON.stringify(stored)) await db.setSetting(OVERLAY_SOURCES_SETTING, next, "lastlight");
}
