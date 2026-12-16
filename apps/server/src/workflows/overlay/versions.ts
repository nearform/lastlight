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

type Records = Record<string, OverlaySourceRecord>;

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
  const stored = (await db.getSetting<Records>(OVERLAY_SOURCES_SETTING))?.value ?? {};
  const problems: string[] = [];
  for (const w of loaded) {
    const prev = stored[w.definition.name];
    if (prev && prev.version === w.definition.version && prev.hash !== w.hash) {
      problems.push(
        `${w.file}: workflow "${w.definition.name}" changed since the last boot but its version is still ` +
          `"${w.definition.version}". Bump \`version\` in its defineWorkflow (runs parked under the old version ` +
          "are then stopped with a re-run link instead of replaying changed code).",
      );
    }
  }
  if (problems.length) throw new Error(problems.join("\n"));
  const next: Records = { ...stored };
  for (const w of loaded) next[w.definition.name] = { version: w.definition.version, hash: w.hash };
  if (JSON.stringify(next) !== JSON.stringify(stored)) await db.setSetting(OVERLAY_SOURCES_SETTING, next, "lastlight");
}
