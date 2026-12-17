/**
 * What an AUTONOMOUS dispatch changes about a run: its effective approval map
 * (`composeRunApproval`) and the merge policy its stage asks for
 * (`resolveAutonomyMerge`). Both are resolved once at dispatch and frozen on
 * the run by `dispatchWorkflow` (`src/server.ts`).
 */
import type { AutonomyStageConfig } from "../config/config.js";

/**
 * Map of approval gate name → enabled. Gate names are arbitrary strings
 * (a YAML `phase.approval_gate`, a durable port's gate); a gate pauses only if
 * the corresponding key is `true` here.
 */
export type ApprovalGateConfig = Record<string, boolean>;

/**
 * The boolean leaves of a gate map read off the untyped dispatch `extra` (an
 * autonomy stage's `_autonomyGates`) or a repo's `autonomy.gates`. Anything
 * else — absent, a non-object, a non-boolean leaf — yields nothing for that key.
 * BOTH `true` and `false` are kept: a `false` clears the gate (see
 * {@link composeRunApproval}).
 */
export function gateMapFrom(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "boolean") out[name] = value;
  }
  return out;
}

/**
 * Did this dispatch come through the autonomous pipeline? Any of the markers the
 * dispatch paths stamp answers yes (`_autonomous`, `_stage`, a stage gate map);
 * none of them ⇒ a human asked for this run. Read defensively off the untyped
 * `extra`, and anything unrecognised is not autonomous.
 */
export function isAutonomousDispatch(extra: Record<string, unknown> | undefined): boolean {
  if (!extra) return false;
  if (extra._autonomous === true) return true;
  if (typeof extra._stage === "string" && extra._stage.trim() !== "") return true;
  const gates = extra._autonomyGates;
  return !!gates && typeof gates === "object" && !Array.isArray(gates);
}

/**
 * THE effective approval map of a run — one definition, used by
 * `dispatchWorkflow` via `effectiveRunApproval` (`engine/issue-dispatch.ts`)
 * and frozen into the run's options at dispatch.
 *
 * Layers, later wins, each leaf `true` OR `false`:
 *
 *   1. operator `approval:`                       every run
 *   2. repo `.lastlight/` `approval:`             every run against the repo
 *   3. operator `autonomy.stages.<stage>.gates`   autonomous runs only
 *   4. repo `.lastlight/` `autonomy.gates`        the repo's autonomous runs only
 *
 * so the autonomous scope beats the every-run scope, and within a scope the repo
 * beats the operator. `base` is layers 1–2, already merged (`repoConfig.approval`,
 * or the operator's map when the repo has no layer); this adds 3–4 when the
 * dispatch is autonomous. A `false` CLEARS the gate: a port's `configLayer`
 * (e.g. `apps/server/workflows/build.ts`) tests `=== true`. That is what lets an operator run an autonomous pipeline
 * without the plan approval it still wants on a human's `@bot build`.
 *
 * Nothing to add (not autonomous, or no gates in 3–4) ⇒ `base` by identity, so a
 * run that crossed no stage behaves exactly as it did before.
 */
export function composeRunApproval<T extends Record<string, boolean> | undefined>(
  base: T,
  extra: Record<string, unknown> | undefined,
  repoAutonomyGates?: Record<string, boolean>,
): T | Record<string, boolean> {
  if (!isAutonomousDispatch(extra)) return base;
  const stageGates = gateMapFrom(extra?._autonomyGates);
  const repoGates = gateMapFrom(repoAutonomyGates);
  if (Object.keys(stageGates).length === 0 && Object.keys(repoGates).length === 0) return base;
  return { ...(base ?? {}), ...stageGates, ...repoGates };
}

/** The merge policy a stage can ask for; anything else reads as `none`. */
type AutonomyMerge = AutonomyStageConfig["on_merge"];

/** The shape `{{autonomyMerge.*}}` renders from. See {@link resolveAutonomyMerge}. */
export interface AutonomyMergeContext {
  /** What the operator wrote for this stage — recorded even when it is not acted on. */
  configured: AutonomyMerge;
  /** What this run may actually act on: `auto`, or `none` for everything else. */
  effective: AutonomyMerge;
  /** `effective === "auto"`, as a boolean the prompt's `{{#if}}` arm can test. */
  auto: boolean;
}

/** The inert answer: park the PR, say nothing about merging. */
const NO_AUTONOMY_MERGE: AutonomyMergeContext = {
  configured: "none",
  effective: "none",
  auto: false,
};

function isAutonomyMerge(raw: unknown): raw is AutonomyMerge {
  return raw === "none" || raw === "auto" || raw === "auto-low-impact";
}

/**
 * The stage's merge policy (`autonomy.stages.<stage>.on_merge`), projected onto
 * the run's template context so `prompts/pr.md` can render the one instruction
 * that acts on it.
 *
 * THREE facts travel, not one, because the template engine's `{{#if}}` is a
 * truthiness test with no equality operator (`core/templates.ts`): a bare
 * string could not express "only when this is exactly `auto`". So `auto` is the
 * boolean the prompt's arm tests, `effective` is what the run may act on, and
 * `configured` is what the operator actually wrote.
 *
 * AUTONOMOUS RUNS ONLY — and this is the invariant the whole projection exists
 * to hold. A human's `@bot build` carries no stage, so it projects `none`
 * however `on_merge` is configured: the operator opted a PIPELINE into
 * auto-merge, not every build anyone can ask for on that repo. Read the dispatch
 * markers defensively (they arrive through the untyped `extra`, exactly as
 * `_autonomyGates` does) and treat anything unrecognised as not-autonomous —
 * every unknown here has to fail toward "a human merges it".
 *
 * `auto-low-impact` is ACCEPTED, RECORDED, and behaves exactly as `none`. There
 * is no impact signal for a feature PR today — `dependencies.autoMergeMaxImpact`
 * scores dependency bumps and nothing else — and the honest response to a
 * missing signal is the conservative branch, not a fabricated score. It is kept
 * on `configured` rather than collapsed away so the run row still records the
 * policy the operator asked for, and so the day a real signal exists there is
 * one obvious place to start honouring it.
 */
export function resolveAutonomyMerge(
  extra: Record<string, unknown> | undefined,
  stages: Record<string, AutonomyStageConfig>,
): AutonomyMergeContext {
  const stage = extra?._stage;
  const stageName = typeof stage === "string" && stage.trim() !== "" ? stage : undefined;
  // Either marker answers: `_stage` is what the router stamps today, and
  // `_autonomous` is the flag the dispatch gate sets beside it. Neither present
  // ⇒ a human asked for this build.
  const autonomous = extra?._autonomous === true || stageName !== undefined;
  if (!autonomous) return NO_AUTONOMY_MERGE;

  const raw = stageName === undefined ? undefined : stages[stageName]?.on_merge;
  const configured: AutonomyMerge = isAutonomyMerge(raw) ? raw : "none";
  const effective: AutonomyMerge = configured === "auto" ? "auto" : "none";
  return { configured, effective, auto: effective === "auto" };
}
