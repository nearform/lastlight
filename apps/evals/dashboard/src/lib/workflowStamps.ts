import type { InstanceResult } from "../types";

/** One distinct workflow code a run executed, and the arms (labels) that ran it. */
export interface WorkflowStampRow {
  /** `name@version`, plus `#<hash8>` when hashed. */
  text: string;
  /** Hover text: origin, full hash, forkedFrom, and the arms when not all of them. */
  title: string;
  origin: "built-in" | "overlay";
  /** The arm labels that ran it; empty when every arm with a stamp did. */
  arms: string[];
}

/**
 * The workflow code behind a run's results (#435 Phase 6, slice 5): one row
 * per distinct `InstanceResult.workflowStamp` (name + version + source hash),
 * overlay workflows first. A row names its arms only when the arms disagree,
 * which is exactly the case the stamp exists for: two arms over different
 * edits of one fork. Results from before the stamp contribute nothing.
 */
export function workflowStampRows(results: InstanceResult[], label: (arm: string) => string = (a) => a): WorkflowStampRow[] {
  const byKey = new Map<string, { stamp: NonNullable<InstanceResult["workflowStamp"]>; arms: Set<string> }>();
  const allArms = new Set<string>();
  for (const r of results) {
    const s = r.workflowStamp;
    if (!s) continue;
    allArms.add(r.model);
    const key = `${s.name}@${s.version}#${s.hash ?? ""}`;
    const row = byKey.get(key) ?? { stamp: s, arms: new Set<string>() };
    row.arms.add(r.model);
    byKey.set(key, row);
  }
  return [...byKey.values()]
    .sort((a, b) => (a.stamp.origin === b.stamp.origin ? a.stamp.name.localeCompare(b.stamp.name) : a.stamp.origin === "overlay" ? -1 : 1))
    .map(({ stamp, arms }) => {
      const every = arms.size === allArms.size;
      const armLabels = every ? [] : [...arms].map(label).sort();
      return {
        text: `${stamp.name}@${stamp.version}${stamp.hash ? ` #${stamp.hash.slice(0, 8)}` : ""}`,
        title: [
          stamp.origin === "overlay" ? "overlay workflow (the workspace's workflows/*.ts)" : "built-in workflow",
          stamp.forkedFrom ? `forked from ${stamp.forkedFrom.workflow}@${stamp.forkedFrom.version}` : undefined,
          stamp.hash ? `source hash ${stamp.hash}` : "no source hash recorded",
          armLabels.length ? `arms: ${armLabels.join(", ")}` : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
        origin: stamp.origin,
        arms: armLabels,
      };
    });
}
