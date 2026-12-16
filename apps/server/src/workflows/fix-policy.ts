/**
 * Per-attempt fix policy (issue #251 — 04-retry.md §4.4, 09-state-machine.md
 * §S1), resolved at dispatch: the model escalation (`escalateFixModel`) and
 * the `flaky` promotion predicate (`isFlakyPromoted`). Moved out of
 * `simple.ts` (#435); the durable fix family freezes both into its options.
 *
 * Both read `attempt` / `flakyDeferrals` — facts about the PR that
 * `renderContext` puts on the dispatch context. Absent (every non-PR route,
 * and every route that predates the snapshot) they are inert, so nothing
 * outside the fix family can observe them.
 */
import type { FixConfig, ModelConfig } from "../config/config.js";
import { isPrFixShaped } from "./target-policy.js";

/** The `models` key both fix workflows' `fix` phase renders. */
const FIX_MODEL_KEY = "pr-fix";
/** The optional escalation model. Unset ⇒ today's behaviour, exactly. */
const FIX_RETRY_MODEL_KEY = "pr-fix-retry";

/**
 * Substitute `models["pr-fix-retry"]` for `models["pr-fix"]` once this PR has
 * spent more than `fix.escalateModelAfterAttempt` attempts.
 *
 * ## Why this keys on `priorAttempts`, not on `attempt`
 *
 * Locked decision 10 (03-retry-intervention.md). `attempt` is a BUDGET
 * position: it re-arms to 1 whenever the problem becomes fresh, which is now
 * true for a recorded retry as well as for a push. Keying the model on it meant
 * a PR that had already failed three times on the escalated model was retried
 * on the BASE model the moment a maintainer asked for another go — the exact
 * opposite of what asking for another go means.
 *
 * `priorAttempts` is the journal, and locked decision 8 makes it the field that
 * SURVIVES a retry. So its length is the thing that actually knows how many
 * times this has been tried, and `attempt` goes back to being purely a budget.
 * A push still wipes the journal, which is right: the code changed, so the
 * earlier attempts are not evidence that this one needs a stronger model.
 *
 * The journal also carries a one-line SEAM per retry, so the count runs one
 * ahead of the attempt count per intervention. That is the conservative
 * direction — it escalates the model slightly sooner on a PR a human has
 * already had to intervene on — and it keeps this a plain `length` read rather
 * than a parse of the rendered lines.
 *
 * `resolveModelVariant` renders `model:` templates against `run.ctx` **only**,
 * so `{{attempt}}` inside a `model:` template cannot work without an engine
 * change. Rewriting the map here is the cheapest correct route: no engine
 * change, no YAML change, and it composes with the per-repo `models` override
 * (issue #180) for free because the map handed in is already the merged
 * `base ⊕ repo` one.
 *
 * Done BEFORE the map is persisted on `context.models`, deliberately: the admin
 * panel renders that map, so an operator can see which model an attempt actually
 * used — and `resume.ts` reads a resumed run's models back off that same stored
 * value rather than re-deriving one, so a restart mid-attempt does not silently
 * demote the model. (A repo layer that pins its own `pr-fix` re-applies that
 * leaf on restore, which is the one case where the escalation does not survive.)
 *
 * Returns the map **by identity** when nothing applies, so a deployment with no
 * `pr-fix-retry` key cannot tell this function exists.
 */
export function escalateFixModel(
  workflowName: string,
  models: ModelConfig | undefined,
  /** How many lines `PrState.priorAttempts` carries — see the note above. */
  priorAttempts: number | undefined,
  fix: FixConfig,
  /** Whether the workflow is fix-shaped: its YAML `pr_fix_shaped`, or a durable port's `policy.prFixShaped`. */
  fixShaped: boolean = isPrFixShaped(workflowName),
): ModelConfig | undefined {
  // Only the fix family reads `models["pr-fix"]`. Every PR-scoped dispatch
  // carries a journal (the snapshot is resolved for `pr-review` and
  // `dependabot-pr-merge` too), so without this guard a review run would record
  // a rewritten map it never used.
  if (!fixShaped) return models;
  if (!models) return models;
  const retry = models[FIX_RETRY_MODEL_KEY];
  if (!retry) return models;
  // The config leaf is expressed in ATTEMPTS, and stays that way — an operator
  // who wrote `escalateModelAfterAttempt: 1` meant "attempt 2 onwards". An
  // empty journal is attempt 1, which is also what a dispatch with no snapshot
  // at all reads as. `escalateModelAfterAttempt: 0` is legal and means
  // "escalate from attempt 1".
  const attempt = (priorAttempts ?? 0) + 1;
  if (attempt <= fix.escalateModelAfterAttempt) return models;
  if (models[FIX_MODEL_KEY] === retry) return models;
  return { ...models, [FIX_MODEL_KEY]: retry };
}

/**
 * Has this PR deferred on `flaky` often enough that THIS run must treat a
 * `flaky` diagnosis as reproducible (`fix.maxFlakyDeferrals`)? The one
 * predicate behind {@link promoteFlakyDiagnosis} (the YAML run's `skip_if`
 * edit) and a durable fix port's frozen `skipFlaky` option, resolved at
 * dispatch.
 */
export function isFlakyPromoted(flakyDeferrals: number | undefined, fix: Pick<FixConfig, "maxFlakyDeferrals">): boolean {
  return (flakyDeferrals ?? 0) >= fix.maxFlakyDeferrals;
}
