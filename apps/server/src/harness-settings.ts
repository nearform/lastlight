import type { StateDb } from "./state/db.js";

/**
 * Live operator settings the dashboard stores in `harness_settings`. Once a
 * key has a row, that row wins over the matching YAML, so every such key needs
 * a way back: deleting the row hands control to the YAML again.
 *
 * Each caller passes its own cache drop (the in-memory copy the setting is
 * read from) and runs this inside its own write queue, so a reset cannot
 * interleave with that key's read-modify-write.
 */
export async function resetHarnessSetting(
  db: Pick<StateDb, "deleteSetting">,
  key: string,
  dropCache: () => void,
): Promise<{ existed: boolean }> {
  const existed = await db.deleteSetting(key);
  dropCache();
  return { existed };
}
