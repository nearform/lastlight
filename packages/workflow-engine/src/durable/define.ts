/**
 * `defineWorkflow` — a code-defined Last Light workflow (#435).
 *
 * The YAML runtime-policy keys (`git_access`, `workspace`, `pr_scoped`, …) and
 * the routing metadata (`classification`, `chat`) become typed fields. Every
 * setting the workflow honours is declared in its `options` zod schema, with a
 * default (decision 20). The phases become an ordinary async function over
 * {@link WorkflowContext}.
 *
 * A port exports both its `definition` and its `run`, so an overlay can shadow
 * a built-in by composing it (Phase 6).
 */

import type { z } from "zod";
import type { GitAccessProfile } from "../core/types.js";
import type { WorkflowContext } from "./context.js";
import type { Json } from "./step.js";
import { validateTriggerMatchers, type TriggerMatcher } from "./triggers.js";

export interface WorkflowPolicy {
  gitAccess: GitAccessProfile;
  workspace: "per-run" | "per-target-reuse" | "per-target-recreate";
  prScoped?: boolean;
  prepopulateSynthBranch?: boolean;
  prepopulatePrHeadRef?: boolean;
  prFixShaped?: boolean;
  /**
   * Dispatch fetches the issue's real body and its comment thread, screens
   * them once and hands them to the run as `combinedContext` (clearing
   * `issueBody`): the YAML path does this for `build`, `pr-fix` and `explore`.
   */
  enrichIssueThread?: boolean;
}

export interface WorkflowOutcome {
  success: boolean;
  /** Terminal summary (the run's closing phase marker / failure message). */
  summary: string;
  prNumber?: number;
  /**
   * The YAML `on_success.set_phase` marker: on success the app appends it to
   * the run's phase ledger as the row finishes (e.g. `complete`).
   */
  terminalPhase?: string;
}

/** What a workflow declares it uses (`WorkflowSpec.assets`). */
export interface WorkflowAssets {
  /** Prompt templates, relative to `workflows/` (e.g. `prompts/review.md`). */
  prompts: readonly string[];
  /** Skill names (`skills/<name>/SKILL.md`). */
  skills: readonly string[];
}

/** Any zod schema whose output is a plain object. */
export type OptionsSchema = z.ZodType<Record<string, unknown>>;

export interface WorkflowSpec<S extends OptionsSchema> {
  /** Lower-case kebab-case, e.g. `issue-triage`. */
  name: string;
  /**
   * Bump only when a change is not replay-compatible with parked runs. The
   * graph gate (decision 21) says when; most changes never need one.
   */
  version: string;
  description?: string;
  /**
   * Every setting the workflow honours, each with a default. Resolved once at
   * dispatch, stored in the run input and read as `ctx.options` — never
   * re-resolved on resume, so a parked run keeps the options it started with.
   */
  options: S;
  policy: WorkflowPolicy;
  classification?: { intent: string; description: string; examples?: string[] };
  chat?: { trigger?: string; summary: string; deflect?: string[]; reply?: string };
  /**
   * The in-place status checklist (the YAML `status_checklist: true`): one
   * GitHub comment / Slack message seeded with these steps when the run
   * starts, then edited in place by `ctx.notify(…, { step, status })` and
   * `{ footer: true }`. Absent: every message is a plain post. `key` is what
   * `NotifyMeta.step` names; `label` is what people see.
   */
  checklist?: { steps: { key: string; label: string }[] };
  /**
   * The prompts and skills the workflow uses (#435 Phase 6, decision 9). Boot
   * checks each resolves on the asset layers and is not disabled; `lastlight
   * fork` reads it to list what a fork travels with. Absent: nothing is
   * checked (a workflow that names no assets, or a test fixture).
   */
  assets?: WorkflowAssets;
  /**
   * Set by `lastlight fork` on an overlay copy of a built-in: the built-in's
   * name and the version the copy was taken from (decision 3), so an upstream
   * diff knows its base.
   */
  forkedFrom?: { workflow: string; version: string };
  /**
   * What the workflow reacts to (#435 Phase 6, slice 2): events, typed
   * `@bot <verb>` commands and classified requests, each optionally narrowed
   * by a guard. Absent: the workflow is only ever dispatched directly (crons,
   * `/api/run`, another workflow).
   */
  on?: readonly TriggerMatcher[];
  run(ctx: WorkflowContext<z.output<S>>): Promise<WorkflowOutcome>;
}

export type WorkflowDefinition<S extends OptionsSchema = OptionsSchema> = Readonly<WorkflowSpec<S>>;

/** The resolved options type of a definition. */
export type OptionsOf<D> = D extends WorkflowDefinition<infer S> ? z.output<S> : never;

const NAME = /^[a-z][a-z0-9-]*$/;

/**
 * Validate and freeze a workflow definition. Throws when the name is invalid
 * or the options schema does not accept `{}`: every option needs a default,
 * so a workflow always runs with no configuration at all.
 *
 * Tagged for `openworkflow-graph`, which extracts each port's flow graph
 * from `run` (decisions 10 and 21).
 *
 * @openworkflow-workflow spec=0 fn=0.run
 */
export function defineWorkflow<S extends OptionsSchema>(spec: WorkflowSpec<S>): WorkflowDefinition<S> {
  if (!NAME.test(spec.name)) throw new Error(`invalid workflow name "${spec.name}" (lower-case kebab-case)`);
  if (!spec.version.trim()) throw new Error(`workflow "${spec.name}": version must not be empty`);
  const empty = spec.options.safeParse({});
  if (!empty.success) {
    throw new Error(
      `workflow "${spec.name}": every option needs a default, but the options schema rejects {}: ${empty.error.message}`,
    );
  }
  const keys = spec.checklist?.steps.map((st) => st.key) ?? [];
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup !== undefined) throw new Error(`workflow "${spec.name}": checklist step "${dup}" is declared twice`);
  for (const kind of ["prompts", "skills"] as const) {
    const list = spec.assets?.[kind] ?? [];
    const twice = list.find((a, i) => list.indexOf(a) !== i);
    if (twice !== undefined) throw new Error(`workflow "${spec.name}": ${kind} asset "${twice}" is declared twice`);
  }
  if (spec.on !== undefined) validateTriggerMatchers(spec.name, spec.on);
  return Object.freeze({ ...spec });
}

// ── Option resolution (decision 20) ──────────────────────────────────────────

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** Deep merge of plain objects; arrays and scalars in a later layer replace. `undefined` never overrides. */
export function mergeOptionLayers(layers: readonly unknown[]): Record<string, unknown> {
  const merge = (base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(over)) {
      if (v === undefined) continue;
      out[k] = isPlainObject(v) && isPlainObject(out[k]) ? merge(out[k], v) : v;
    }
    return out;
  };
  return layers.reduce<Record<string, unknown>>((acc, layer) => (isPlainObject(layer) ? merge(acc, layer) : acc), {});
}

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const child of Object.values(v)) deepFreeze(child);
  }
  return v;
}

export class WorkflowOptionsError extends Error {
  constructor(
    readonly workflow: string,
    readonly issues: string,
  ) {
    super(`workflow "${workflow}": invalid options: ${issues}`);
    this.name = "WorkflowOptionsError";
  }
}

/**
 * Resolve a run's options at dispatch: the schema's defaults, then each layer
 * in order (lowest precedence first — `config/default.yaml`, the overlay, the
 * repo's `.lastlight/` within its bounds, an eval arm's override). The result
 * is validated, deep-frozen and JSON-safe, ready to store in the run input.
 */
export function resolveWorkflowOptions<S extends OptionsSchema>(
  def: WorkflowDefinition<S>,
  layers: readonly unknown[] = [],
): z.output<S> {
  const parsed = def.options.safeParse(mergeOptionLayers(layers));
  if (!parsed.success) throw new WorkflowOptionsError(def.name, parsed.error.message);
  // Round-trip through JSON: the run input is recorded as JSON, so the value a
  // first execution sees must be exactly what a resumed one reads back.
  return deepFreeze(JSON.parse(JSON.stringify(parsed.data)) as z.output<S>);
}

/** The persisted input of a run: everything `ctx` is rebuilt from on resume. */
export interface WorkflowInput {
  /** Template variables for prompts and messages (owner, repo, issueNumber, branch, taskId, …). */
  vars: Record<string, Json>;
  /** The options resolved at dispatch ({@link resolveWorkflowOptions}). */
  options: Record<string, Json>;
}
