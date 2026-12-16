/**
 * Scorecard rendering + SWE-bench-compatible artifacts.
 *
 *  - A stdout table comparing models on resolved% / triage-correct% / tokens /
 *    cost / latency.
 *  - `scorecard.json`  — the structured roll-up.
 *  - `predictions.jsonl` — SWE-bench predictions shape
 *    (`{ instance_id, model_name_or_path, model_patch }`), so the same artifact
 *    is consumable by SWE-bench's own harness.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { InstanceResult } from "./schema.js";
import type { CoreProvenance } from "./bootstrap.js";
import { fLabel } from "./grade.js";
import {
  summariseMicroReport,
  type MicroSurveyEntry,
  type MicroSurveyIndex,
} from "./micro-survey.js";
import {
  summariseUnitSurveyReport,
  UNIT_SURVEY_DIR,
  type UnitSurveyEntry,
  type UnitSurveyIndex,
} from "./unit-survey-index.js";
import {
  PHASE_REPLAY_DIR,
  summarisePhaseReplay,
  type PhaseReplayEntry,
  type PhaseReplayIndex,
} from "./phase-replay.js";
import {
  boundaryMetrics,
  DETECTION_FLOOR_MICRO_RECALL,
  familyFunnels,
  microReview,
  type BoundaryMetrics,
  type FamilyFunnel,
  type MicroReview,
} from "./review-metrics.js";

/** A case still running / queued (live runs only — surfaced in the dashboard). */
export interface PendingCase {
  tier: string;
  model: string;
  instance_id: string;
  status: "running" | "pending";
  /** For a running case: the archived session jsonl path (live-updated during
   * the run), so the dashboard can open + follow the transcript as it streams. */
  sessionLog?: string;
}

/**
 * Which repeat of an arm-level `--repeats N` band this run is.
 *
 * Repeats are SIBLING run directories, never nested: `indexTier`/`buildIndex`
 * below and `clean.ts` both walk exactly `<resultsRoot>/<tierKey>/<runId>/`, so a
 * `<runId>/rep-2/` would be invisible to the dashboard index AND to `clean`.
 * Membership of a band is therefore a fact in `meta`, not in the filesystem.
 *
 * `group` is the FIRST repeat's `runId` — stable, already unique, and present on
 * disk, so a consumer can find the band's other members without a manifest.
 * Absent on an ordinary single run (a band of one is not a band; see
 * `VarianceRollup.band`, which refuses to report a zero spread for one point).
 */
export interface RepeatRef {
  /** `runId` of the first repeat in this band. */
  group: string;
  /** 1-based position in the band. */
  index: number;
  /** How many repeats the band was launched with. */
  of: number;
  /**
   * `--repeat-concurrency N` when the band's repeats ran OVERLAPPED (absent =
   * sequential, the default). Stamped because overlap contaminates the latency
   * instrument: per-phase `durationMs`/`agentMs` on such a run include
   * contention from sibling repeats, so latency reads must be discounted.
   * Verdicts, cost, and recall/precision are unaffected.
   */
  concurrency?: number;
}

/**
 * The invocation this run actually measured — every knob that changes what the
 * numbers MEAN, recorded beside them.
 *
 * `RunMeta` used to stamp the model, git SHA, core provenance and concurrency but
 * NOT the overlay: for a `models` run the overlay (which carries
 * `review.analysis.enabled` — the whole evidence-pipeline switch) appeared
 * nowhere at all, and for a `config` run only indirectly, via the arm label. A
 * globally-installed harness once ran the *baseline* while reporting itself as
 * the pipeline arm and nothing in the artifact could contradict it.
 *
 * Every field is optional: runs measured before this existed have none of it, and
 * a missing field must read as "not recorded", never as "off".
 *
 * These sit FLAT on {@link RunMeta} (which extends this), matching how `gitSha` /
 * `concurrency` / `core` already read, and grouped into a named type only so the
 * documentation has one home. (`--repeat-concurrency` is the one knob recorded
 * elsewhere — on `meta.repeat.concurrency`, beside the band it contaminates; see
 * {@link RepeatRef}.)
 */
export interface RunProvenance {
  /** The PRIMARY `--overlay` — the one that wired discovery and the initial asset
   * bootstrap, and whose `review:` policy every `models` arm carries. */
  overlay?: string;
  /** All `--overlay` values in order (a `config` run repeats the flag, one arm per
   * overlay). `[0]` is {@link overlay}. Absent ⇒ built-in assets only. */
  overlays?: string[];
  /** `--datasets` (or `LASTLIGHT_EVALS_DATASETS`, or the auto-detected
   * `./evals/datasets`) — the extra tier root this run discovered from. */
  datasets?: string;
  /** `--sandbox` backend (`none` | `gondolin`). */
  sandbox?: string;
  /** The workflow engine the cases ran on: `durable` (always, since the YAML engine was removed), `yaml` on older runs that chose `--engine yaml`. Absent ⇒ a run from before the durable engine, i.e. `yaml`. */
  engine?: string;
  /** The F-beta β the pr-review judge actually used. */
  fBeta?: number;
  /** `--judge-with-diff`. */
  judgeWithDiff?: boolean;
  /** Repo-context injection was ON (the default). `false` = `--no-inject-context`,
   * i.e. the clean A/B control — the single biggest silent difference between two
   * otherwise-identical pr-review arms. */
  injectContext?: boolean;
  /** `--keep-workspace`. */
  keepWorkspace?: boolean;
  /** `--instance` filter (exact instance_ids). */
  instances?: string[];
  /** `--limit` (cases per tier). */
  limit?: number;
  /** `--repeats N`, when the run was launched as a band. */
  repeats?: number;
  /** The pr-review judge model this run would use (`EVAL_JUDGE_MODEL`, else the
   * default for whichever provider key is present). Undefined when no key
   * resolves one. */
  judgeModel?: string;
  /** The `lastlight-facts` binary that resolved for this run
   * (`LASTLIGHT_FACTS_BIN` → `PATH` → the baked path). `null` = nothing resolved,
   * which is what explains an evidence-pipeline arm reporting `coverage: "none"`.
   * Absent (vs null) = the run predates this stamp. */
  factsBin?: string | null;
  /** `lastlight-facts toolchain` → the probed binaries, flattened to
   * `tool → "<resolved> (<status>)"`. Same shape and spirit as the per-case
   * {@link ReviewPipelineStats.toolchain}, at run level: silent version drift
   * between the host that measured a rung and the image that ships it is
   * otherwise undetectable. Absent when no binary resolved or the probe failed. */
  toolchain?: Record<string, string>;
  /** The eval harness itself — version + resolved package root. `core` answers
   * "which lastlight-core"; this answers "which lastlight-evals", which is the
   * half the globally-installed-harness incident turned on. */
  harness?: { version: string; root: string };
  /** The command line, verbatim (`argv.slice(2)`). The backstop for every knob
   * not enumerated above, including ones added after this run was measured. */
  argv?: string[];
}

/**
 * Run-level metadata persisted into `scorecard.json` so the dashboard can label,
 * order, and live-poll runs without re-deriving from the current config.
 */
export interface RunMeta extends RunProvenance {
  runId: string;
  generatedAt: string;
  tiers: string[];
  /**
   * The comparison axis for this run. `"models"` (default) compares N models,
   * each forced across every workflow step. `"config"` compares N deployment
   * configs (per-step model maps merged from an overlay's `config.yaml`) — the
   * setup you actually ship. Absent ⇒ `"models"` (back-compat with older runs).
   */
  runType?: "models" | "config";
  /** Axis labels under test (model ids in `models` runs, config/overlay names
   * in `config` runs) — what the scorecard table displays as rows. */
  models: string[];
  /** Trials per case (`--runs N`). */
  runs: number;
  /**
   * Cases of one arm run at once (`--concurrency N`; 1 = serial, and absent on
   * runs measured before the flag existed).
   *
   * Stamped because it changes how the run's numbers may be READ, not what they
   * are: each case's `durationMs` stays honest, but the arm's wall clock is no
   * longer the sum of them, so a serial run and a concurrent one are not
   * comparable on elapsed time. Per-case and per-phase timings still are.
   */
  concurrency?: number;
  /**
   * This run's place in an arm-level `--repeats N` band (sibling run dirs, one
   * per repeat). Absent on a single run. See {@link RepeatRef}.
   *
   * Repeats are NOT `--runs`: `--runs` repeats each CASE and folds the trials
   * into one worst-case result, destroying the per-trial hit vectors. A band
   * keeps every repeat as a whole, separate run, which is the only shape
   * `varianceRollup` can compute union/intersection recall from.
   */
  repeat?: RepeatRef;
  /** Short git SHA of the code/workflows under test, when in a repo. */
  gitSha?: string;
  /** Which `lastlight-core` produced this run — a working tree or the published
   * package. Stamped because `gitSha` is the CWD's repo (often the evals
   * workspace, not the monorepo), so it does not answer this on its own. See
   * {@link CoreProvenance}. */
  core?: CoreProvenance;
  /** Display labels keyed by model id (so the dashboard reads them off disk). */
  labels?: Record<string, string>;
  /** While the run is in flight: the dashboard polls + shows a "live" badge.
   * Absent/false on the final write so the published scorecard is static. */
  live?: boolean;
  /** Progress text for the live badge (e.g. "7/30"). */
  progress?: string;
  /** Cases not yet finished (live runs): shown as running/queued rows. */
  pending?: PendingCase[];
  /** PID of the process writing this scorecard — liveness check for `clean`. */
  pid?: number;
  /** ISO timestamp refreshed by the run's heartbeat ticker while in flight. A
   * `live` run whose heartbeat is stale (or absent — i.e. an older orphaned run)
   * was killed/crashed: the index treats it as {@link RunMeta.interrupted}. */
  heartbeat?: string;
  /** Set when a run was finalized as killed/crashed (by `clean`, or derived at
   * read time from a stale heartbeat). Distinguishes it from a clean finish. */
  interrupted?: boolean;
  /** pr-review only: where this run's model(s) would rank among Martian's Code
   * Review Bench tools, scored over EXACTLY the PRs this run covered (subset-fair).
   * Absent when the tier ships no `martian-leaderboard.json` sidecar or nothing
   * graded. {@link computeMartianRanking}. */
  martian?: MartianRanking;
}

/** One Martian tool's tp/fp/fn on one PR, from the shipped sidecar. */
export interface MartianToolMetric {
  tp: number;
  fp: number;
  fn: number;
}

/**
 * The shipped `datasets/pr-review/martian-leaderboard.json` — Martian's per-tool,
 * per-PR tp/fp/fn (one judge model), keyed by OUR `instance_id`, so a run can be
 * ranked against Martian's tools with no external checkout. Generated by
 * `scripts/gen-martian-leaderboard.ts`.
 */
export interface MartianSidecar {
  judgeModel: string;
  toolDisplayNames: Record<string, string>;
  instances: Record<string, { url: string; toolMetrics: Record<string, MartianToolMetric> }>;
}

/** A tool's (or our model's) micro-aggregated score over the covered PR subset. */
export interface MartianScore {
  /** Tool key (e.g. `"gemini"`) or the model arm label for our own row. */
  key: string;
  /** Display name (Martian's for tools; the model label for ours). */
  name: string;
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
}

/** Our model's placement among the tools over the covered subset. */
export interface MartianModelRank extends MartianScore {
  /** 1-based rank once this model is slotted into the sorted tool list. */
  rank: number;
  /** Total ranked entries (tools that cover every PR + 1 for this model). */
  of: number;
}

/**
 * "Where would we rank?" — Martian's tools and our model(s), each micro-scored
 * over the SAME covered PRs. Subset-fair by construction; cross-judge (our reviews
 * are graded by our judge, Martian's tools by `judgeModel`) — the UI says so.
 */
export interface MartianRanking {
  judgeModel: string;
  /** Covered PRs = graded instances that exist in the sidecar. */
  prCount: number;
  coveredInstances: string[];
  /** Martian tools that cover every one of the `prCount` PRs, sorted desc by F1. */
  tools: MartianScore[];
  /** Our arm(s), each with its rank among `tools`. */
  models: MartianModelRank[];
}

/** A live run's heartbeat must be refreshed within this window to count as
 * genuinely running; beyond it the writer is presumed dead. Comfortably larger
 * than the run loop's 20s heartbeat ticker. */
export const HEARTBEAT_STALE_MS = 90_000;

/** True if a heartbeat timestamp is recent enough that the writer is presumed
 * alive. Absent/unparseable ⇒ not fresh (older orphaned runs have no heartbeat). */
export function heartbeatFresh(heartbeat: string | undefined, nowMs: number): boolean {
  if (!heartbeat) return false;
  const t = Date.parse(heartbeat);
  return Number.isFinite(t) && nowMs - t <= HEARTBEAT_STALE_MS;
}

export interface Scorecard {
  models: ModelSummary[];
  results: InstanceResult[];
  /** Present on the final, on-disk scorecard; absent on live in-flight writes. */
  meta?: RunMeta;
}

export interface ModelSummary {
  model: string;
  total: number;
  codeFixResolved: number;
  codeFixTotal: number;
  behavioralOk: number;
  behavioralTotal: number;
  /** PR-review tier: N cases graded by the judge + mean precision/recall/F-beta. */
  reviewTotal: number;
  avgPrecision: number;
  avgRecall: number;
  avgFbeta: number;
  /** The β the graded cases used (F1 by default). Undefined when nothing graded. */
  reviewBeta?: number;
  /**
   * Micro-aggregated review metrics — **the headline for recall-first work**.
   *
   * The `avg*` fields above are means of per-case ratios, which weight a 1-gold
   * case the same as a 6-gold one and hand a free 1.00 to a case with no gold at
   * all. `micro` sums the counts first and divides once. Both are reported: the
   * Martian leaderboard comparison needs the F1 mean, and steering this work
   * needs micro-recall + SNR. Absent when nothing graded.
   */
  micro?: MicroReview;
  /** Internal recall vs. posted vs. inline — the attention boundary WP6
   * introduces. Absent for an arm that emits no evidence packet. */
  boundaries?: BoundaryMetrics;
  /** Per-family funnel (obligations → hypotheses → posted → matched), so a
   * measurement says WHICH kind of reasoning improved. Absent for an arm that
   * emits no evidence packet. */
  families?: FamilyFunnel[];
  avgInputTokens: number;
  avgCachedTokens: number;
  avgOutputTokens: number;
  totalCostUsd: number;
  p50DurationMs: number;
  errors: number;
}

/**
 * Fold N trials of ONE case (same model + instance) into a single result:
 *   - binary verdicts (behavioral / resolved) are WORST-case — true only if
 *     every non-errored trial passed (a reliability measure), with the pass
 *     count kept alongside for variance.
 *   - cost / tokens / latency are the MEAN across non-errored trials.
 * A single trial is returned unchanged. If every trial errored, the aggregate
 * carries that error.
 */
export function aggregateTrials(trials: InstanceResult[]): InstanceResult {
  if (trials.length === 1) return trials[0];
  const base = trials[0];
  const ok = trials.filter((t) => !t.error);
  if (!ok.length) {
    return { ...base, trials: 0, trialErrors: trials.length, error: base.error ?? "all trials errored" };
  }

  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const out: InstanceResult = {
    ...base,
    error: undefined,
    inputTokens: Math.round(mean(ok.map((t) => t.inputTokens))),
    cachedTokens: Math.round(mean(ok.map((t) => t.cachedTokens))),
    outputTokens: Math.round(mean(ok.map((t) => t.outputTokens))),
    costUsd: mean(ok.map((t) => t.costUsd)),
    durationMs: Math.round(mean(ok.map((t) => t.durationMs))),
    githubMutations: Math.round(mean(ok.map((t) => t.githubMutations ?? 0))),
    trials: ok.length,
    trialErrors: trials.length - ok.length,
    // Worst-case (matches resolved/behavioral): marked blocked only if every
    // non-errored trial was a deliberate gate block.
    blocked: ok.every((t) => t.blocked) || undefined,
  };

  // behavioral: worst-case ok, checks AND'd by name, keep a failing detail.
  if (ok.some((t) => t.behavioral)) {
    const passes = ok.filter((t) => t.behavioral?.ok).length;
    const names = [...new Set(ok.flatMap((t) => t.behavioral?.checks.map((c) => c.name) ?? []))];
    const checks = names.map((name) => {
      const perTrial = ok.map((t) => t.behavioral?.checks.find((c) => c.name === name));
      const failing = perTrial.find((c) => c && !c.ok);
      return { name, ok: perTrial.every((c) => c?.ok), detail: failing?.detail };
    });
    out.behavioral = { ok: passes === ok.length, checks };
    out.behavioralPass = passes;
  }

  // resolved: worst-case; keep a failing trial's test breakdown + a patch.
  if (ok.some((t) => t.resolved !== undefined)) {
    const passes = ok.filter((t) => t.resolved).length;
    const rep = ok.find((t) => !t.resolved) ?? ok[0];
    out.resolved = passes === ok.length;
    out.resolvedPass = passes;
    out.failToPass = rep.failToPass;
    out.passToPass = rep.passToPass;
    out.executionLog = rep.executionLog; // log of the same trial the breakdown came from
    out.model_patch = (ok.find((t) => t.resolved) ?? ok[0]).model_patch;
  }

  // review (pr-review): mean the metrics across non-errored trials; carry a
  // representative trial's FP/FN lists (the worst — lowest F-beta — for inspection).
  const rev = ok.filter((t) => t.review);
  if (rev.length) {
    const rep = [...rev].sort((a, b) => (a.review!.fbeta - b.review!.fbeta))[0];
    out.review = {
      precision: mean(rev.map((t) => t.review!.precision)),
      recall: mean(rev.map((t) => t.review!.recall)),
      fbeta: mean(rev.map((t) => t.review!.fbeta)),
      beta: rev[0].review!.beta,
      posted: Math.round(mean(rev.map((t) => t.review!.posted))),
      gold: rev[0].review!.gold,
      matched: Math.round(mean(rev.map((t) => t.review!.matched))),
      falsePositives: rep.review!.falsePositives,
      falseNegatives: rep.review!.falseNegatives,
      trace: rep.review!.trace,
      // Pipeline telemetry comes from the SAME representative trial as the
      // FP/FN lists and the trace, so the mechanism counts and the findings they
      // explain always describe one run. Averaging them would produce a funnel
      // no single trial ever had.
      pipeline: rep.review!.pipeline,
    };
    out.reviewTrials = rev.length;
  }

  return out;
}

/** Per-model aggregation over a set of results (one tier or all of them). */
export function summarizeModels(results: InstanceResult[]): ModelSummary[] {
  const byModel = new Map<string, InstanceResult[]>();
  for (const r of results) {
    const list = byModel.get(r.model) ?? [];
    list.push(r);
    byModel.set(r.model, list);
  }

  const models: ModelSummary[] = [];
  for (const [model, list] of byModel) {
    const codeFix = list.filter((r) => r.resolved !== undefined);
    const behavioral = list.filter((r) => r.behavioral !== undefined && !r.error);
    const review = list.filter((r) => r.review !== undefined && !r.error);
    const durations = list.map((r) => r.durationMs).sort((a, b) => a - b);
    models.push({
      model,
      total: list.length,
      codeFixResolved: codeFix.filter((r) => r.resolved).length,
      codeFixTotal: codeFix.length,
      behavioralOk: behavioral.filter((r) => r.behavioral?.ok).length,
      behavioralTotal: behavioral.length,
      reviewTotal: review.length,
      avgPrecision: avg(review.map((r) => r.review!.precision)),
      avgRecall: avg(review.map((r) => r.review!.recall)),
      avgFbeta: avg(review.map((r) => r.review!.fbeta)),
      reviewBeta: review[0]?.review!.beta,
      micro: review.length ? microReview(list) : undefined,
      boundaries: boundaryMetrics(list),
      families: familyFunnels(list),
      avgInputTokens: avg(list.map((r) => r.inputTokens)),
      avgCachedTokens: avg(list.map((r) => r.cachedTokens)),
      avgOutputTokens: avg(list.map((r) => r.outputTokens)),
      totalCostUsd: list.reduce((s, r) => s + r.costUsd, 0),
      p50DurationMs: durations[Math.floor(durations.length / 2)] ?? 0,
      errors: list.filter((r) => r.error).length,
    });
  }
  return models;
}

export function summarize(results: InstanceResult[]): Scorecard {
  return { models: summarizeModels(results), results };
}

// ── Repeat bands (`--repeats N`) ────────────────────────────────────────────

/**
 * The band a scorecard belongs to.
 *
 * A run launched WITHOUT `--repeats` is its own band of one — it gets its
 * `runId` back rather than `undefined`, so a caller can group a mixed pile of
 * scorecards with one rule instead of two. A card with neither `repeat` nor a
 * `runId` (an in-flight write with no meta at all) is genuinely ungroupable.
 */
export function repeatGroupOf(card: Scorecard): string | undefined {
  return card.meta?.repeat?.group ?? card.meta?.runId;
}

/** One `--repeats N` band: its group id and its repeats, in run order. */
export interface RepeatBand {
  group: string;
  /** `meta.repeat.of` from the first card that declares one; `cards.length` for
   * an implicit band of ungrouped runs. A band with fewer cards than `of` was
   * INTERRUPTED — a consumer must be able to see that rather than read a
   * truncated band as a complete one. */
  of: number;
  cards: Scorecard[];
}

/**
 * Group scorecards into `--repeats` bands, ordered by `meta.repeat.index`.
 *
 * Feed the `cards` of one band straight to `varianceRollup` (filter by arm first
 * if a card carries more than one). Cards with no meta at all are dropped: they
 * cannot be attributed to a band, and silently folding them into one would
 * fabricate a repeat that was never run.
 */
export function groupRepeats(cards: Scorecard[]): RepeatBand[] {
  const bands = new Map<string, Scorecard[]>();
  for (const card of cards) {
    const group = repeatGroupOf(card);
    if (!group) continue;
    const list = bands.get(group);
    if (list) list.push(card);
    else bands.set(group, [card]);
  }
  return [...bands].map(([group, list]) => {
    // Index-ordered; a card without an index keeps its arrival order behind the
    // indexed ones rather than being sorted to a position it never claimed.
    const sorted = [...list].sort(
      (a, b) => (a.meta?.repeat?.index ?? Number.MAX_SAFE_INTEGER) - (b.meta?.repeat?.index ?? Number.MAX_SAFE_INTEGER),
    );
    const declared = sorted.find((c) => c.meta?.repeat)?.meta?.repeat?.of;
    return { group, of: declared ?? sorted.length, cards: sorted };
  });
}

/** Load a tier's Martian leaderboard sidecar, or undefined if it ships none. */
export function loadMartianSidecar(tierRoot: string): MartianSidecar | undefined {
  const path = join(tierRoot, "martian-leaderboard.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as MartianSidecar;
  } catch {
    return undefined; // a malformed sidecar just hides the panel, never breaks a run
  }
}

const f1Of = (tp: number, fp: number, fn: number) => {
  const p = tp + fp ? tp / (tp + fp) : 0;
  const r = tp + fn ? tp / (tp + fn) : 0;
  return { precision: p, recall: r, f1: p + r ? (2 * p * r) / (p + r) : 0 };
};

/**
 * Rank this run's model(s) against Martian's Code Review Bench tools over EXACTLY
 * the PRs the run covered (subset-fair). For each covered PR we have Martian's
 * per-tool tp/fp/fn (from the sidecar) and our own (matched / posted-matched /
 * gold-matched from the judge). Everything is micro-aggregated — summed then
 * P/R/F1 — matching Martian's own `overall_metrics`. A tool is ranked only if it
 * has data on EVERY covered PR, so every row is scored on the identical PR set.
 * Returns undefined when nothing graded overlaps the sidecar (⇒ no panel).
 */
export function computeMartianRanking(
  results: InstanceResult[],
  sidecar: MartianSidecar,
): MartianRanking | undefined {
  // Covered PRs: graded (has a review) AND present in the sidecar. Dedup because a
  // multi-model run repeats each instance_id once per model.
  const covered = [...new Set(results.filter((r) => r.review && sidecar.instances[r.instance_id]).map((r) => r.instance_id))].sort();
  if (!covered.length) return undefined;

  // Martian tools that appear on EVERY covered PR — only those are comparable on
  // the identical subset. Micro-aggregate each across the covered PRs.
  const onAll = covered
    .map((id) => new Set(Object.keys(sidecar.instances[id].toolMetrics)))
    .reduce((acc, s) => new Set([...acc].filter((t) => s.has(t))));
  const tools: MartianScore[] = [...onAll]
    .map((key) => {
      let tp = 0, fp = 0, fn = 0;
      for (const id of covered) {
        const m = sidecar.instances[id].toolMetrics[key];
        tp += m.tp; fp += m.fp; fn += m.fn;
      }
      return { key, name: sidecar.toolDisplayNames[key] ?? key, tp, fp, fn, ...f1Of(tp, fp, fn) };
    })
    .sort((a, b) => b.f1 - a.f1);

  // Our arm(s): micro-aggregate the judge's matched/posted/gold over the covered
  // PRs the arm actually graded, then slot into the tool ranking by F1.
  const byModel = new Map<string, InstanceResult[]>();
  for (const r of results) {
    if (r.review && sidecar.instances[r.instance_id]) (byModel.get(r.model) ?? byModel.set(r.model, []).get(r.model)!).push(r);
  }
  const models: MartianModelRank[] = [...byModel.entries()]
    .map(([key, list]) => {
      let tp = 0, fp = 0, fn = 0;
      for (const r of list) {
        const rev = r.review!;
        tp += rev.matched;
        fp += Math.max(0, rev.posted - rev.matched);
        fn += Math.max(0, rev.gold - rev.matched);
      }
      const score = f1Of(tp, fp, fn);
      // Rank = 1 + (tools strictly better). `of` counts the tool field plus us.
      const rank = 1 + tools.filter((t) => t.f1 > score.f1).length;
      return { key, name: key, tp, fp, fn, ...score, rank, of: tools.length + 1 };
    })
    .sort((a, b) => b.f1 - a.f1);

  return { judgeModel: sidecar.judgeModel, prCount: covered.length, coveredInstances: covered, tools, models };
}

export function renderTable(card: Scorecard, labels: Record<string, string> = {}): string {
  // Show the pr-review columns only when some run graded a review — otherwise
  // keep the table lean for triage/code-fix. The F-beta column is labelled by the
  // β the run used (F1 by default). `μrec` is micro-recall — matched ÷ gold over
  // the whole arm — and it sits LEFT of the per-case means because it is the
  // headline; `SNR` is the over-generation guardrail that replaces precision.
  const hasReview = card.models.some((m) => m.reviewTotal > 0);
  const fCol = fLabel(card.models.find((m) => m.reviewBeta !== undefined)?.reviewBeta ?? 1);
  const header = [
    "model",
    "code-fix",
    "behavioral",
    ...(hasReview ? ["μrec", "SNR", "prec", "rec", fCol] : []),
    "in tok",
    "cached",
    "out tok",
    "cost $",
    "p50",
    "err",
  ];
  const rows = card.models.map((m) => [
    labels[m.model] ?? m.model,
    m.codeFixTotal ? `${m.codeFixResolved}/${m.codeFixTotal}` : "—",
    m.behavioralTotal ? `${m.behavioralOk}/${m.behavioralTotal}` : "—",
    ...(hasReview
      ? [
          fmtRatio(m.micro?.microRecall),
          fmtRatio(m.micro?.snr),
          m.reviewTotal ? m.avgPrecision.toFixed(2) : "—",
          m.reviewTotal ? m.avgRecall.toFixed(2) : "—",
          m.reviewTotal ? m.avgFbeta.toFixed(2) : "—",
        ]
      : []),
    fmtTokens(m.avgInputTokens),
    fmtTokens(m.avgCachedTokens),
    fmtTokens(m.avgOutputTokens),
    m.totalCostUsd.toFixed(4),
    fmtMs(m.p50DurationMs),
    String(m.errors),
  ]);
  const out = [table([header, ...rows])];
  if (hasReview) out.push(renderReviewNotes(card));
  return out.filter(Boolean).join("\n");
}

/**
 * The footnotes that stop a pr-review table being misread:
 *
 *  - the **empty-gold canary** (AC2). A case with no gold findings scores 1.00
 *    for posting nothing, so it inflates every per-case mean while contributing
 *    nothing to recall. Naming it is the difference between a precision canary
 *    and a free point nobody noticed.
 *  - the **detection floor**. On a 25-finding gold set, one extra hit is p=0.50 —
 *    a coin flip. A reader who does not know that will read any movement as
 *    progress.
 *  - **not-measured families**, which must never be read as "did not convert".
 */
function renderReviewNotes(card: Scorecard): string {
  const notes: string[] = [];

  const canaries = [...new Set(card.models.flatMap((m) => m.micro?.emptyGoldCases ?? []))].sort();
  if (canaries.length) {
    notes.push(
      `  ⚠ empty-gold case${canaries.length > 1 ? "s" : ""} (precision canary — scores 1.00 for posting nothing, ` +
        `inflates prec/rec/F but NOT μrec): ${canaries.join(", ")}`,
    );
  }

  const gold = card.models.find((m) => m.micro)?.micro?.gold ?? 0;
  if (gold > 0 && gold < 100) {
    notes.push(
      `  ⚠ ${gold} gold findings: paired-McNemar detection floor ≈ ${DETECTION_FLOOR_MICRO_RECALL.toFixed(2)} μrec. ` +
        `Below it, a μrec change is not distinguishable from chance — gate on mechanism metrics, not on this number.`,
    );
  }

  const unmeasured = [...new Set(card.models.flatMap((m) => (m.families ?? []).filter((f) => f.notMeasured).map((f) => f.family)))];
  if (unmeasured.length) {
    notes.push(`  ⚠ families NOT MEASURED on this arm (a missing analyser, not a null result): ${unmeasured.join(", ")}`);
  }

  return notes.join("\n");
}

/**
 * Write `scorecard.json` atomically (temp-file + rename) so a dashboard polling
 * the file during a live run never reads a half-written JSON. Used both for the
 * incremental live writes and the final static write.
 */
export function writeScorecard(dir: string, card: Scorecard): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "scorecard.json");
  const tmp = join(dir, ".scorecard.json.tmp");
  // Drop the heavy inline `model_patch` from the serialized scorecard — it's
  // polled live every 1.5s and the diff can be large. predictions.jsonl keeps
  // it (built from the in-memory card), and the dashboard reads the diff from
  // each result's `modelPatchFile` (the discrete changes.diff artifact).
  writeFileSync(tmp, JSON.stringify(card, (k, v) => (k === "model_patch" ? undefined : v), 2));
  renameSync(tmp, file);
  return file;
}

export function writeArtifacts(dir: string, card: Scorecard): void {
  writeScorecard(dir, card);
  const preds = card.results
    .filter((r) => r.model_patch !== undefined)
    .map((r) => JSON.stringify({ instance_id: r.instance_id, model_name_or_path: r.model, model_patch: r.model_patch ?? "" }))
    .join("\n");
  writeFileSync(join(dir, "predictions.jsonl"), preds ? preds + "\n" : "");
}

// ── dashboard index (filesystem → JSON the SPA fetches) ───────────────────────

/** Per-tier model roll-up — a run can span several tiers (`triage+code-fix`),
 * and the overview trends each tier separately, so the index breaks the summary
 * down per tier rather than aggregating across them. */
export interface TierSummary {
  tier: string;
  models: ModelSummary[];
}

/** One run as the dashboard index sees it: identity + per-tier roll-up + the
 * relative URL of its full `scorecard.json` (fetched lazily for the detail view). */
export interface IndexRun {
  /** URL-safe token used in the SPA route (the run subdir name, or "root" for a
   * legacy flat-layout run written directly into the tier dir). */
  id: string;
  /** Relative URL of this run's scorecard.json, served under `/data/`. */
  scorecard: string;
  runId: string;
  generatedAt: string;
  gitSha?: string;
  /** Comparison axis (see {@link RunMeta.runType}) — lets the SPA badge a run
   * without fetching its scorecard. Absent ⇒ `"models"`. */
  runType?: "models" | "config";
  /**
   * The ARM labels under test (`meta.models`) — model ids in a `models` run,
   * config/overlay names in a `config` run.
   *
   * `byTier` already carries a per-arm summary, but only for arms that have
   * FINISHED a case: a run that is still live with nothing graded yet has an
   * empty `byTier` and would otherwise be an unnamed row. Carried here so the
   * overview can name a run's arm from the index alone. */
  models?: string[];
  /** The primary `--overlay` (`meta.overlay`) — the other half of the arm's
   * identity, and the one that carries the `review:` policy. Absent ⇒ not
   * recorded (built-in assets, or a run measured before the stamp existed). */
  overlay?: string;
  /** Set when this run is one repeat of a deliberate band (`meta.repeat`). This
   * is what lets the overview fold N sibling runs into ONE row instead of
   * showing a band as N unrelated results; `group` is the first repeat's
   * `runId` and `of` says how many repeats to expect, so a band that is still
   * in flight is distinguishable from a short one. */
  repeat?: RepeatRef;
  tiers: string[];
  /** Display labels keyed by model id, carried for the SPA. */
  labels: Record<string, string>;
  /** Per-tier model roll-up (enough for the overview tables; the detail view
   * fetches the full scorecard for per-instance rows). */
  byTier: TierSummary[];
  /** Trials per case (`--runs N`). */
  runs: number;
  /** True while the run is still writing (the SPA keeps polling it). Derived:
   * the scorecard's `live` flag AND a fresh heartbeat. */
  live: boolean;
  /** The run was `live` but its writer died (stale/absent heartbeat) or it was
   * finalized as interrupted by `clean` — shown as "interrupted", not running. */
  interrupted: boolean;
  /** Progress text for the live badge (e.g. "7/30"). */
  progress?: string;
  /** Live-run case counts (so the overview can show "running" vs "queued"
   * instead of a bare "live" for a tier whose cases haven't started). */
  running?: number;
  queued?: number;
}

/** One tier-combo directory (`eval-results/<key>`) and its runs, newest first. */
export interface IndexTier {
  key: string;
  runs: IndexRun[];
}

export interface DashboardIndex {
  generatedAt: string;
  tiers: IndexTier[];
}

/** Map a parsed scorecard into an {@link IndexRun}. `dir` is the run subdir name
 * ("" for a legacy flat-layout run sitting directly in the tier dir). */
function indexRun(tierKey: string, dir: string, card: Scorecard, nowMs: number): IndexRun {
  const meta = card.meta;
  // A run only counts as live if its heartbeat is fresh; a `live` scorecard with
  // a stale/absent heartbeat (writer killed or crashed) is an interrupted run.
  const fresh = heartbeatFresh(meta?.heartbeat, nowMs);
  const isLive = !!meta?.live && fresh;
  const isInterrupted = !!meta?.interrupted || (!!meta?.live && !fresh);
  const id = dir || "root";
  const data = dir ? `${dir}/scorecard.json` : "scorecard.json";
  const results = card.results ?? [];

  // Group results by their own tier (a run can span several), preserving
  // first-seen order; fall back to the run's first declared tier / the dir key.
  const fallbackTier = meta?.tiers?.[0] ?? tierKey;
  const tierOrder: string[] = [];
  const byTierResults = new Map<string, InstanceResult[]>();
  for (const r of results) {
    const t = r.tier ?? fallbackTier;
    if (!byTierResults.has(t)) {
      byTierResults.set(t, []);
      tierOrder.push(t);
    }
    byTierResults.get(t)!.push(r);
  }
  const byTier: TierSummary[] = tierOrder.map((tier) => ({
    tier,
    models: summarizeModels(byTierResults.get(tier)!),
  }));

  return {
    id,
    scorecard: `/data/${encodeURIComponent(tierKey)}/${data}`,
    runId: meta?.runId ?? dir ?? tierKey,
    generatedAt: meta?.generatedAt ?? dir ?? "",
    gitSha: meta?.gitSha,
    runType: meta?.runType,
    models: meta?.models,
    overlay: meta?.overlay,
    repeat: meta?.repeat,
    tiers: meta?.tiers ?? tierOrder,
    labels: meta?.labels ?? {},
    byTier,
    runs: meta?.runs ?? 1,
    live: isLive,
    interrupted: isInterrupted,
    progress: meta?.progress,
    // No running/queued cases once interrupted — the writer is gone.
    running: isInterrupted ? 0 : (meta?.pending ?? []).filter((p) => p.status === "running").length,
    queued: isInterrupted ? 0 : (meta?.pending ?? []).filter((p) => p.status === "pending").length,
  };
}

const parseCard = (file: string): Scorecard | null => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Scorecard;
  } catch {
    return null; // half-written or malformed — skip rather than abort the index
  }
};

/** Scan one tier-combo dir for runs (subdir-per-run, plus a legacy flat run if a
 * scorecard sits directly in the dir), newest first. */
export function indexTier(resultsRoot: string, key: string, nowMs: number = Date.now()): IndexRun[] {
  const tierDir = join(resultsRoot, key);
  if (!existsSync(tierDir)) return [];
  const runs: IndexRun[] = [];
  for (const ent of readdirSync(tierDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const card = parseCard(join(tierDir, ent.name, "scorecard.json"));
    if (card) runs.push(indexRun(key, ent.name, card, nowMs));
  }
  const flat = parseCard(join(tierDir, "scorecard.json"));
  if (flat) runs.push(indexRun(key, "", flat, nowMs));
  const sortKey = (r: IndexRun) => r.generatedAt || r.runId;
  return runs.sort((a, b) => (sortKey(a) < sortKey(b) ? 1 : sortKey(a) > sortKey(b) ? -1 : 0));
}

/**
 * Build the whole dashboard index from `eval-results/` on disk: one entry per
 * tier-combo dir (those holding at least one run), each with its runs newest
 * first. The server recomputes this per request, so accumulating runs and live
 * in-flight writes show up without any manifest file to keep in sync.
 */
export function buildIndex(resultsRoot: string, generatedAt: string): DashboardIndex {
  if (!existsSync(resultsRoot)) return { generatedAt, tiers: [] };
  const nowMs = Date.parse(generatedAt) || Date.now();
  const tiers: IndexTier[] = [];
  for (const ent of readdirSync(resultsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const runs = indexTier(resultsRoot, ent.name, nowMs);
    if (runs.length) tiers.push({ key: ent.name, runs });
  }
  // Tier-combos with the most recent activity first.
  tiers.sort((a, b) => {
    const ka = a.runs[0]?.generatedAt ?? "";
    const kb = b.runs[0]?.generatedAt ?? "";
    return ka < kb ? 1 : ka > kb ? -1 : 0;
  });
  return { generatedAt, tiers };
}

/** The directory `scripts/micro-survey.ts` writes into, under `eval-results/`.
 * It holds loose JSON files rather than run subdirs, so {@link indexTier} finds
 * no `scorecard.json` in it and {@link buildIndex} skips it — the two indexes
 * never collide over the same directory. */
export const MICRO_SURVEY_DIR = "micro-survey";

/**
 * Build the micro-survey index from `eval-results/micro-survey/` on disk,
 * newest first. Recomputed per request exactly like {@link buildIndex}, so a
 * replay that lands mid-session shows up by polling with no manifest to keep in
 * sync — and an absent directory (nobody has run one here) is an empty list,
 * never an error.
 */
export function buildMicroIndex(resultsRoot: string, generatedAt: string): MicroSurveyIndex {
  const dir = join(resultsRoot, MICRO_SURVEY_DIR);
  if (!existsSync(dir)) return { generatedAt, reports: [] };
  const reports: MicroSurveyEntry[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const file = join(dir, ent.name);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue; // half-written or malformed — skip rather than abort the index
    }
    let mtime = generatedAt;
    try {
      mtime = statSync(file).mtime.toISOString();
    } catch {
      /* raced with a delete; the filename stamp is the usual source anyway */
    }
    const entry = summariseMicroReport(ent.name.replace(/\.json$/, ""), raw, mtime);
    if (entry) reports.push(entry);
  }
  reports.sort((a, b) => (a.generatedAt < b.generatedAt ? 1 : a.generatedAt > b.generatedAt ? -1 : 0));
  return { generatedAt, reports };
}

/**
 * Build the unit-survey index from `eval-results/unit-survey/` on disk, newest
 * first — the same scan as {@link buildMicroIndex}, over the reports
 * `scripts/unit-survey-replay.ts` writes. Three things it must survive, all of
 * which a live replay produces: a report torn mid-write (skipped — the next
 * poll sees it whole), a stray non-report JSON file (skipped by the
 * summariser), and the `responses/` subdirectory of kept raw unit replies (a
 * directory, never a report — only regular `*.json` FILES are read).
 */
export function buildUnitSurveyIndex(resultsRoot: string, generatedAt: string): UnitSurveyIndex {
  const dir = join(resultsRoot, UNIT_SURVEY_DIR);
  if (!existsSync(dir)) return { generatedAt, reports: [] };
  const reports: UnitSurveyEntry[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const file = join(dir, ent.name);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue; // half-written or malformed — skip rather than abort the index
    }
    let mtime = generatedAt;
    try {
      mtime = statSync(file).mtime.toISOString();
    } catch {
      /* raced with a delete */
    }
    const entry = summariseUnitSurveyReport(ent.name.replace(/\.json$/, ""), raw, mtime);
    if (entry) reports.push(entry);
  }
  reports.sort((a, b) => (a.generatedAt < b.generatedAt ? 1 : a.generatedAt > b.generatedAt ? -1 : 0));
  return { generatedAt, reports };
}

/**
 * Build the phase-replay index from `eval-results/phase-replay/` — the reports
 * `scripts/micro-falsify.ts` and `scripts/micro-adjudicate.ts` write — newest
 * first. The same scan as {@link buildUnitSurveyIndex}: a report torn mid-write
 * is skipped (the next poll sees it whole), and only regular `*.json` files are
 * read, so the scripts' `rows/` and `.gold-cache/` subdirectories never list.
 */
export function buildPhaseReplayIndex(resultsRoot: string, generatedAt: string): PhaseReplayIndex {
  const dir = join(resultsRoot, PHASE_REPLAY_DIR);
  if (!existsSync(dir)) return { generatedAt, reports: [] };
  const reports: PhaseReplayEntry[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const file = join(dir, ent.name);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    let mtime = generatedAt;
    try {
      mtime = statSync(file).mtime.toISOString();
    } catch {
      /* raced with a delete */
    }
    const entry = summarisePhaseReplay(ent.name.replace(/\.json$/, ""), raw, mtime);
    if (entry) reports.push(entry);
  }
  reports.sort((a, b) => (a.generatedAt < b.generatedAt ? 1 : a.generatedAt > b.generatedAt ? -1 : 0));
  return { generatedAt, reports };
}

// ── helpers ─────────────────────────────────────────────────────────────────

function avg(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}
/** A metric that is legitimately UNDEFINED (no gold, no noise, nothing posted)
 * renders as an em dash — never as 0, which would read as a measured failure. */
export function fmtRatio(x: number | null | undefined): string {
  return x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(3);
}
/** Compact token count: <1000 verbatim, else "k" (one decimal under 10k).
 * Tolerates undefined/NaN (e.g. a scorecard.json predating cached-token
 * tracking) → "0". */
export function fmtTokens(n: number): string {
  const v = Number.isFinite(n) ? n : 0;
  if (v < 1000) return String(Math.round(v));
  const k = v / 1000;
  return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k`;
}
function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}`;
}
function table(rows: string[][]): string {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows
    .map((r) => r.map((c, i) => (c ?? "").padEnd(widths[i])).join("  "))
    .join("\n");
}
