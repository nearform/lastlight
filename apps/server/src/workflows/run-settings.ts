/**
 * The repo settings a run was queued under, and whether any became STRICTER
 * since.
 *
 * A run is configured once, at dispatch, and may then wait: in the admission
 * queue, parked at an approval gate, or parked on a usage limit. If the
 * operator tightens the repo's settings meanwhile (un-manages it, turns its
 * Builds off, requires an approval it did not, lowers a fix / dependencies /
 * review ceiling), the run must not go on under the looser settings it
 * captured. Admission (`admission.ts`) asks {@link tightenedRunSettings} before
 * it admits a queued row, and every resume reaches the queue first (a gate
 * decision and a usage park both requeue), so the check covers both. A run
 * whose settings tightened is cancelled with reason {@link SETTINGS_CHANGED},
 * which goes to the run log and the dashboard and never to GitHub. A setting
 * that only LOOSENED changes nothing: the run continues under what it stored.
 *
 * "Stricter" is defined per setting in {@link SETTING_RULES}, the one table.
 */
import type { DependenciesConfig, FixConfig, ReviewConfig } from "lastlight-shared/config-types";
import { DEPENDENCY_IMPACT_LEVELS, reviewTriggerRank } from "lastlight-shared/config-types";
import { getAutonomyConfig, getRuntimeConfig, isAutonomousRepo } from "../config/config.js";
import { isManagedRepo, isManagedRepoListSettled } from "../managed-repos.js";
import { effectiveRunApproval } from "../engine/issue-dispatch.js";
import type { WorkflowRun } from "../state/workflow-run-store.js";
import { clampRepoPolicyLeaves, operatorDependencies, operatorFix, operatorReview, type RepoConfigRunRecord } from "./repo-run-config.js";

/** The cancel reason a tightened run gets. */
export const SETTINGS_CHANGED = "repo settings changed";

/**
 * The settings a run is held to, as stored on its row at dispatch
 * (`context.runSettings`). Only the ceilings: every other knob in these
 * blocks shapes HOW a run works, not whether it may.
 */
export interface RunSettings {
  /** The run's effective approval map (gate → required). */
  approval: Record<string, boolean>;
  fix: Pick<FixConfig, "maxAttempts" | "localIterations" | "maxFlakyDeferrals" | "maxCostUsd" | "retryableClasses">;
  dependencies: Pick<DependenciesConfig, "autoMergeMaxImpact" | "requireSettledChecks" | "minSettledChecks">;
  review: Pick<ReviewConfig, "trigger" | "skipDraft" | "generatedPaths">;
}

/** Project a run's effective blocks onto {@link RunSettings}. */
export function runSettingsOf(i: {
  approval: Record<string, boolean> | undefined;
  fix: FixConfig;
  dependencies: DependenciesConfig;
  review: ReviewConfig;
}): RunSettings {
  return {
    approval: { ...(i.approval ?? {}) },
    fix: {
      maxAttempts: i.fix.maxAttempts,
      localIterations: i.fix.localIterations,
      maxFlakyDeferrals: i.fix.maxFlakyDeferrals,
      maxCostUsd: i.fix.maxCostUsd,
      retryableClasses: [...i.fix.retryableClasses],
    },
    dependencies: {
      autoMergeMaxImpact: i.dependencies.autoMergeMaxImpact,
      requireSettledChecks: i.dependencies.requireSettledChecks,
      minSettledChecks: i.dependencies.minSettledChecks,
    },
    review: { trigger: i.review.trigger, skipDraft: i.review.skipDraft, generatedPaths: [...i.review.generatedPaths] },
  };
}

const lower = (stored: number, current: number) => current < stored;
const impactRank = (v: string) => (DEPENDENCY_IMPACT_LEVELS as readonly string[]).indexOf(v);

/**
 * One row per setting: its name and whether `current` is stricter than
 * `stored`. A setting not in this table never cancels a run.
 */
export const SETTING_RULES: ReadonlyArray<{ name: string; tightened: (stored: RunSettings, current: RunSettings) => boolean }> = [
  {
    // A gate the run did not have to pass is now required.
    name: "approval",
    tightened: (s, c) => Object.entries(c.approval).some(([gate, on]) => on === true && s.approval[gate] !== true),
  },
  { name: "fix.maxAttempts", tightened: (s, c) => lower(s.fix.maxAttempts, c.fix.maxAttempts) },
  { name: "fix.localIterations", tightened: (s, c) => lower(s.fix.localIterations, c.fix.localIterations) },
  { name: "fix.maxFlakyDeferrals", tightened: (s, c) => lower(s.fix.maxFlakyDeferrals, c.fix.maxFlakyDeferrals) },
  {
    // `null` is no ceiling, the loosest value there is.
    name: "fix.maxCostUsd",
    tightened: (s, c) => c.fix.maxCostUsd !== null && (s.fix.maxCostUsd === null || c.fix.maxCostUsd < s.fix.maxCostUsd),
  },
  {
    // A failure class the run could retry no longer can be.
    name: "fix.retryableClasses",
    tightened: (s, c) => s.fix.retryableClasses.some((cls) => !c.fix.retryableClasses.includes(cls)),
  },
  {
    name: "dependencies.autoMergeMaxImpact",
    tightened: (s, c) => impactRank(c.dependencies.autoMergeMaxImpact) < impactRank(s.dependencies.autoMergeMaxImpact),
  },
  {
    name: "dependencies.requireSettledChecks",
    tightened: (s, c) => c.dependencies.requireSettledChecks && !s.dependencies.requireSettledChecks,
  },
  {
    name: "dependencies.minSettledChecks",
    tightened: (s, c) => c.dependencies.minSettledChecks > s.dependencies.minSettledChecks,
  },
  {
    // Less automation (`on-request` < `after-checks` < `eager`).
    name: "review.trigger",
    tightened: (s, c) => reviewTriggerRank(c.review.trigger) < reviewTriggerRank(s.review.trigger),
  },
  { name: "review.skipDraft", tightened: (s, c) => c.review.skipDraft && !s.review.skipDraft },
  {
    // A path the run would review is now skipped as generated.
    name: "review.generatedPaths",
    tightened: (s, c) => c.review.generatedPaths.some((p) => !s.review.generatedPaths.includes(p)),
  },
];

/** The names of the settings in {@link SETTING_RULES} that `current` tightens. */
export function tightenedSettings(stored: RunSettings, current: RunSettings): string[] {
  return SETTING_RULES.filter((r) => r.tightened(stored, current)).map((r) => r.name);
}

/** The run's repository as `owner/name`, when it has one. */
function runRepo(run: Pick<WorkflowRun, "owner" | "repo">): string | undefined {
  if (!run.repo) return undefined;
  if (run.repo.includes("/")) return run.repo;
  return run.owner ? `${run.owner}/${run.repo}` : undefined;
}

/**
 * What the run's settings would be if it were dispatched NOW: the operator's
 * current blocks, the repo's leaves the run recorded re-clamped against them
 * (`clampRepoPolicyLeaves`), and the run's own autonomy markers.
 */
export function currentRunSettings(context: Record<string, unknown>): RunSettings {
  const runtime = getRuntimeConfig();
  const record = context.repoConfig as RepoConfigRunRecord | undefined;
  const applied = record?.applied ?? {};
  const operator = { fix: operatorFix(), dependencies: operatorDependencies(), review: operatorReview() };
  const leaves = clampRepoPolicyLeaves(applied, operator);
  // An autonomous run's stage gates as the operator configures them NOW.
  const stage = typeof context._stage === "string" ? getAutonomyConfig().stages[context._stage] : undefined;
  const autonomyContext = stage ? { ...context, _autonomyGates: { ...(stage.gates ?? {}) } } : context;
  return runSettingsOf({
    approval: effectiveRunApproval({ ...(runtime?.approval ?? {}), ...(applied.approval ?? {}) }, autonomyContext, applied.autonomyGates),
    fix: { ...operator.fix, ...leaves.fix },
    dependencies: { ...operator.dependencies, ...leaves.dependencies },
    review: { ...operator.review, ...leaves.review },
  });
}

/**
 * Why a run may no longer go on under the settings it was queued with, one
 * sentence per tightened setting; empty when none tightened. Never throws.
 */
export function tightenedRunSettings(run: Pick<WorkflowRun, "owner" | "repo" | "context">): string[] {
  const reasons: string[] = [];
  const context = (run.context ?? {}) as Record<string, unknown>;
  const repo = runRepo(run);
  // An installation-scoped list still loading (boot) is not a revocation.
  if (repo && isManagedRepoListSettled() && !isManagedRepo(repo)) reasons.push(`${repo} is no longer a managed repository`);
  if (repo && context._autonomous === true && !isAutonomousRepo(repo)) reasons.push(`Builds are off for ${repo}`);
  const stored = context.runSettings as RunSettings | undefined;
  if (stored && typeof stored === "object" && stored.fix && stored.dependencies && stored.review) {
    for (const name of tightenedSettings(stored, currentRunSettings(context))) reasons.push(`${name} is stricter`);
  }
  return reasons;
}
