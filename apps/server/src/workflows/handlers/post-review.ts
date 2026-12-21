import { lstatSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { isSafeRelPath, listAgentDir, readAgentText, writeAgentFile } from "../../sandbox/agent-fs.js";
import { GitHubClient } from "../../engine/github/github.js";
import {
  anchorFindings,
  approvalHeldBack,
  buildReview,
  withSummary,
  buildBodyOnlyReview,
  commentableOf,
  parseDiffFiles,
  unknownSeverity,
  unknownImpact,
  internalJargon,
  worstAxis,
  normalizeReviewEvent,
  type AttentionBoundary,
  type DiffFile,
  type InlineComment,
  type ReviewEvent,
  type ReviewFindingsDoc,
  type ReviewFinding,
  type TieredFindings,
  LEDGER_ALREADY_RAISED,
} from "../../engine/github/review-poster.js";
import { getRuntimeConfig } from "../../config/config.js";
import { defaultReviewPolicy } from "lastlight-shared/config-types";
import {
  hasMaterialChange,
  resolveReviewPost,
  type HeadReview,
} from "../../engine/pr-decisions.js";
import { newReviewNonce, reviewIntentNonce, withReviewIntentMarker } from "../../engine/github/review-intent-marker.js";
import { logger } from "../../logging/logger.js";
import { chat, type ChatFunction } from "../../engine/llm.js";
import { writePostedSummary } from "../../engine/github/review-summary.js";
import {
  carriedOpen,
  coerceLedger,
  findingFingerprint,
  foldReviewLedger,
  LEDGER_LINE_HASH_CHARS,
  openFingerprints,
  renderLedgerStatus,
  REVIEW_LEDGER_SCRATCH_KEY,
  type DispositionRow,
  type LedgerThread,
  type LedgerUnit,
  type ReviewLedger,
} from "../../engine/review-ledger.js";
import { resolveHostRepoDir } from "./host-repo-dir.js";
import { hostGit, sanitizeAgentGitDir } from "../../sandbox/host-git.js";
import type { ReviewRecorder, ReviewRecordView } from "./review-record.js";
import { ROGUE_REVIEW_DISMISS_MESSAGE } from "./review-guard.js";

const log = logger("post-review");

/**
 * The review pipeline's output dir, relative to the host checkout. The checkout
 * is the PR's and the agent's, so every read, write and listing under it goes
 * through `sandbox/agent-fs.ts`.
 */
const PR_REVIEW_REL = ".lastlight/pr-review";
/** Most bytes of one pipeline document (findings.json, units.json, a hypotheses file) read into the harness. */
const REVIEW_DOC_MAX_BYTES = 32 * 1024 * 1024;
/**
 * Most `hypotheses/*.jsonl` files (one per survey family; a review has a
 * handful) and most bytes across them that one review reads. A file left out
 * credits no clean discharge, which leaves its findings on the confidence path.
 */
const HYPOTHESIS_MAX_FILES = 64;
const HYPOTHESIS_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
import type { ExecutorConfig } from "lastlight-workflow-engine";
import type { TemplateContext } from "lastlight-workflow-engine";
import type { WorkflowStateStore } from "lastlight-workflow-engine";

/** Run-scoped data post-review needs. */
export interface PostReviewRunScope {
  ctx: TemplateContext;
  config: ExecutorConfig;
  /** The run's model chain (`models[taskType] || models.default`) — the post-cap
   * summary resolves `review-summary` through it, so an eval arm's `models:`
   * block governs it exactly as it governs every phase. */
  modelFor?: (taskType: string) => string | undefined;
  /** The one-shot chat call the post-cap summary makes; tests inject a fake. */
  chat?: ChatFunction;
  /** Single workspace shared by every phase + loop iteration of the run. */
  taskId: string;
  store?: WorkflowStateStore;
  workflowId?: string;
  /**
   * The run's review policy, frozen at dispatch from its EFFECTIVE
   * (repo-clamped) `review:` block — a durable run (#435 decision 20). Absent
   * (a YAML run): the boot config, read where each guard needs it.
   */
  reviewPolicy?: PostReviewPolicy;
  /**
   * The harness's review record for this PR (`review-record.ts`). With it the
   * plan takes only a recorded review on the head as one of ours; without it
   * (no state DB) any review by the bot's account there counts.
   */
  readRecord?: () => Promise<Pick<ReviewRecordView, "postedIds">>;
}

/** The `review:` leaves `post-review` reads. */
export interface PostReviewPolicy {
  /** `review.analysis.enabled`: the split verdict, the attention boundary and the ledger. */
  analysisEnabled: boolean;
  /** `review.trigger`: an `on-request` run never drops a stale review. */
  trigger: string;
  /** `review.generatedPaths`: what a push may change and still not be material. */
  generatedPaths: string[];
}

/**
 * Build post-review's own GitHub client from STABLE config, never the live
 * `process.env`. An in-process (gondolin) run used to clear `GITHUB_APP_*` in the
 * shared `process.env` for the duration of its agent turn; reading the PEM path
 * mid-clear yielded `""` → `resolve("")` = the cwd (a directory) →
 * `readFileSync` EISDIR. The pr-review cron surfaced it by fanning out
 * concurrent runs, but it bit any two overlapping in-process runs.
 *
 * That splice is gone — per-run GitHub credentials are threaded explicitly now
 * (issue #215, `githubAuthEnvFrom` + agentic-pi's `githubAuthEnv`) — so nothing
 * writes those keys at runtime any more. This stays config-first regardless:
 * `getRuntimeConfig()` is loaded once at boot, so it cannot be raced by anything
 * that mutates the process env in future. Exported for the concurrent-clear
 * regression test.
 */
/**
 * Is this a re-review — of a head the author has MOVED since our last review?
 * An explicit `@bot review` of the head we already reviewed is not: nothing
 * was pushed, so there are no "updates" to thank them for. A failed history
 * read leaves `latest` null, which reads as a first review — the plainer wording.
 */
export function isRereview(latest: { sha: string } | null, headSha: string | undefined | null): boolean {
  return latest !== null && !!headSha && latest.sha !== headSha;
}

/**
 * Does an earlier review of ours still have an open inline thread on code
 * this head did not change? A clean re-review must not say "good to merge"
 * over one: `select` only marks a prior point `alreadyRaised` when a site
 * re-finds it this round. The PR's review ledger (issue #429) now also says
 * "Still open" for a posted finding whose quoted code is unchanged, but a
 * thread is the maintainer's own record, so both are read.
 *
 * An OUTDATED thread does not count: the code it sat on changed, and this
 * review — which read the new code — found nothing to raise there. A failed
 * read counts as open, and so does a TRUNCATED one with no open thread in the
 * page it holds: the threads it could not see are unknown, not closed. The
 * claim that needs the evidence is the one withheld.
 *
 * Every posted thread counts, whatever its label: the sites pipeline never
 * posts a `nit` (finalize files it `internal`), so a posted thread is
 * `must-fix` or `worth-mentioning` — the same bar `hasStillOpen` holds.
 */
export async function openBotThreads(
  github: Pick<GitHubClient, "getPullRequestDiscussion" | "getCollaboratorPermission">,
  owner: string,
  repo: string,
  prNumber: number,
  botLogin = getRuntimeConfig()?.botLogin ?? "last-light[bot]",
): Promise<boolean> {
  // GraphQL names a Bot without REST's `[bot]` suffix.
  const bot = botLogin.replace(/\[bot\]$/, "");
  try {
    const d = await github.getPullRequestDiscussion(owner, repo, prNumber);
    const trusted = await trustedThreadResolvers(github, owner, repo, d);
    const open = d.threads.some((t) => {
      const first = t.comments[0];
      const closed = t.isResolved && !!t.resolvedBy && trusted.has(t.resolvedBy.toLowerCase());
      return !closed && !t.isOutdated && !!first?.isBot && first.author === bot;
    });
    return open || d.threadsTruncated;
  } catch (err: unknown) {
    log.warn("Could not read review threads — not calling the re-review good to merge", { owner, repo, prNumber, err });
    return true;
  }
}

/** Repository permissions whose holder may close one of our findings by resolving its thread. */
const RESOLVER_PERMISSIONS = new Set(["admin", "maintain", "write"]);

/**
 * Who, among the people who resolved a thread on this PR, may close one of
 * our findings that way (lowercased logins): write access to the repository,
 * and not the PR's author — GitHub lets an author resolve any thread on their
 * own PR, so an author's resolution is not a maintainer's word. With the
 * author unknown nobody qualifies; a permission read that fails counts as none.
 */
export async function trustedThreadResolvers(
  github: Pick<GitHubClient, "getCollaboratorPermission">,
  owner: string,
  repo: string,
  discussion: { prAuthor?: string; threads: ReadonlyArray<{ isResolved: boolean; resolvedBy?: string | null }> },
): Promise<Set<string>> {
  const trusted = new Set<string>();
  const author = discussion.prAuthor?.toLowerCase();
  if (!author) return trusted;
  const resolvers = new Set(
    discussion.threads
      .filter((t) => t.isResolved && t.resolvedBy)
      .map((t) => t.resolvedBy!.toLowerCase())
      .filter((login) => login !== author),
  );
  for (const login of resolvers) {
    const permission = await github.getCollaboratorPermission(owner, repo, login).catch(() => null);
    if (permission && RESOLVER_PERMISSIONS.has(permission)) trusted.add(login);
  }
  return trusted;
}

/** The run-scratch key the coverage record rides under, beside the ledger (issue #429). */
export const REVIEW_COVERAGE_SCRATCH_KEY = "reviewCoverage";

/** Every finding with its tier and why — `disposition.json`'s rows, and the ledger fold's input. */
export function dispositionRows(tiered: TieredFindings): (DispositionRow & { finding: ReviewFinding })[] {
  return [
    ...tiered.inline.map((f) => ({ tier: "inline" as const, reason: null, finding: f })),
    ...tiered.body.map((d) => ({ tier: "body" as const, reason: d.reason as string, finding: d.finding })),
    // `reason` is the same machine token the body tier carries, not prose:
    // the sibling eval harness reads this file, and "below the internal
    // floor" as a sentence made the three causes of a withheld finding
    // indistinguishable to anything but a human.
    ...tiered.internal.map((r) => ({ tier: "internal" as const, reason: r.reason as string, finding: r.finding })),
  ];
}

/** Code lines trimmed, blank lines dropped — the form a ledger excerpt is stored in. */
function normalisedCode(text: string): string {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

/** The review ledger the run was dispatched with, off the persisted `context.prState`. */
function dispatchLedger(ctx: TemplateContext): unknown {
  const state = (ctx as Record<string, unknown>).prState;
  return state && typeof state === "object" ? (state as Record<string, unknown>).reviewLedger : undefined;
}

/**
 * Issue #429 — a finding whose fingerprint (file + quoted code) matches one an
 * earlier review POSTED and that is still open is withheld as already raised,
 * DERIVED rather than left to `select` spotting our own comment in the
 * rendered discussion. Still open, so the summary will not call the PR good to
 * merge over it.
 */
export function markAlreadyRaised(doc: ReviewFindingsDoc, ledger: ReviewLedger): { doc: ReviewFindingsDoc; count: number } {
  const open = openFingerprints(ledger);
  if (open.size === 0 || !Array.isArray(doc.findings)) return { doc, count: 0 };
  let count = 0;
  const findings = doc.findings.map((f) => {
    if (f.tier === "internal" || !f.path) return f;
    if (!open.has(findingFingerprint(f.path, f.existingCode, f.title))) return f;
    count++;
    return { ...f, tier: "internal" as const, alreadyRaised: LEDGER_ALREADY_RAISED };
  });
  return { doc: { ...doc, findings }, count };
}

/**
 * `units.json`'s `{key, contentSha}` per unit (one per key), and per file the
 * union of its units' line hashes — what the next review scopes and gates
 * against. `null` when there is no readable document.
 */
export function readLedgerUnits(root: string, rel: string): { units: LedgerUnit[]; lines: Record<string, string> } | null {
  try {
    const text = readAgentText(root, rel, { maxBytes: REVIEW_DOC_MAX_BYTES });
    if (text === undefined) return null;
    const units = (
      JSON.parse(text) as { units?: { key?: unknown; contentSha?: unknown; file?: unknown; lineHashes?: unknown }[] }
    ).units;
    if (!Array.isArray(units) || units.length === 0) return null;
    const seen = new Map<string, LedgerUnit>();
    const byFile = new Map<string, Set<string>>();
    for (const u of units) {
      if (typeof u.file === "string" && typeof u.lineHashes === "string") {
        const set = byFile.get(u.file) ?? new Set<string>();
        const w = LEDGER_LINE_HASH_CHARS;
        for (let i = 0; i + w <= u.lineHashes.length; i += w) set.add(u.lineHashes.slice(i, i + w));
        byFile.set(u.file, set);
      }
      if (typeof u.key !== "string" || seen.has(u.key)) continue;
      seen.set(u.key, { key: u.key, contentSha: typeof u.contentSha === "string" ? u.contentSha : null });
    }
    if (!seen.size) return null;
    return { units: [...seen.values()], lines: Object.fromEntries([...byFile].map(([path, set]) => [path, [...set].join("")])) };
  } catch {
    return null;
  }
}

/**
 * `review-coverage.json`, compacted for the run row: the totals, the carried
 * count, the uninvestigated keys, and per unit only what the dashboard draws.
 */
export function readCoverageSummary(root: string, rel: string): Record<string, unknown> | null {
  try {
    const text = readAgentText(root, rel, { maxBytes: REVIEW_DOC_MAX_BYTES });
    if (text === undefined) return null;
    const c = JSON.parse(text) as Record<string, unknown>;
    if (c.version !== 1) return null;
    const units = Array.isArray(c.units) ? (c.units as Record<string, unknown>[]) : [];
    return {
      version: 1,
      rereview: c.rereview === true,
      inScope: c.inScope,
      carried: c.carried,
      notInvestigated: c.notInvestigated,
      units: units.slice(0, 160).map((u) => ({
        key: u.key ?? u.id,
        file: u.file,
        lines: u.lines,
        touched: u.touched,
        risk: u.risk,
        delta: u.delta,
        surveyed: u.surveyed,
        investigated: u.investigated,
      })),
    };
  } catch {
    return null;
  }
}

export function resolveReviewGitHubClient(runConfig: {
  githubApiBaseUrl?: string;
}): GitHubClient {
  const baseUrl = runConfig.githubApiBaseUrl;
  if (baseUrl) {
    // Eval / test path: the mock ignores auth; any bearer token works.
    const token =
      process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "eval-fake-token";
    return GitHubClient.withToken(token, baseUrl);
  }
  const cfg = getRuntimeConfig();
  if (cfg?.githubApp) return new GitHubClient(cfg.githubApp);
  if (cfg?.githubToken) return GitHubClient.withToken(cfg.githubToken);
  // Last resort — runtime config not loaded (shouldn't happen in a live harness).
  return new GitHubClient({
    appId: process.env.GITHUB_APP_ID || "",
    privateKeyPath: process.env.GITHUB_APP_PRIVATE_KEY_PATH || "",
  });
}

/**
 * Is this hypothesis row a CLEAN DISCHARGE — the pass saying *"I looked, I
 * quote the line, and it is fine"*?
 *
 * Two conditions, and each one is defensive about a shape that was actually
 * measured on disk:
 *
 * 1. **`discharge` OR `status`, case-insensitively**, mirroring `codeOf` in
 *    `code-facts`' `discharge.ts` so the gate and the boundary can never
 *    disagree about whether a row was discharged. Rows are heterogeneous: some
 *    carry neither (the `spec` pass's invented `{verdict, rationale, path,
 *    line, obligation}` shape), and a dead family writes `{status:
 *    "notMeasured"}`. Neither is a QUOTE, so neither is clean.
 * 2. **`failureScenario` PRESENT and explicitly `null`**, not merely absent —
 *    and this is the load-bearing half. The rule being read is the row shape's
 *    own contract, *"on a clean QUOTE write `failureScenario: null`"*, so it is
 *    a SELF-REPORT: a row that never wrote the key made no report at all.
 *
 *    Measured, and it decides the `--contract minimal` question. Across the two
 *    preserved 2026-08-22 runs (the pre-`full` contract, which never asked for
 *    the field) **37 rows are `QUOTE` with no `failureScenario` key, and every
 *    single one is from `spec.jsonl`'s invented `{claim, status, path, line,
 *    evidence}` shape** — a shape with nowhere to record a scenario, so its
 *    silence carries no information. Under the `full` contract of 2026-08-23,
 *    71 of 78 clean rows write the key explicitly. Requiring it therefore costs
 *    **zero findings** on the full-contract runs (17 / 14 / 7 demoted either
 *    way) and makes the rule a **true no-op** on every minimal-contract run,
 *    where the loose reading would have silently demoted 28 findings on the
 *    strength of a field nobody asked for.
 */
function isCleanDischarge(row: unknown): boolean {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const r = row as Record<string, unknown>;
  const raw = r.discharge ?? r.status;
  if (typeof raw !== "string" || raw.trim().toUpperCase() !== "QUOTE")
    return false;
  return "failureScenario" in r && r.failureScenario === null;
}

/**
 * Split a `hypotheses/*.jsonl` into rows — a copy of code-facts' `parseJsonl`
 * (`packages/code-facts/src/jsonl.ts`), which core does not depend on. The
 * ordinal a row lands on is the id `findings[].hypotheses[]` cites, so this
 * must accept exactly the rows that does: a line that parses on its own, or a
 * pretty-printed / run-together value recovered by a brace-balanced scan (some
 * models pretty-print their rows; a line reader dropped them). A torn final
 * line on a killed run is normal and consumes no ordinal. Keep the two in step.
 */
export function parseJsonlRows(text: string, stats?: { scanned: number }): unknown[] {
  const rows: unknown[] = [];
  let pos = 0;
  // One budget for every recovery scan, as code-facts' JSONL_RECOVERY_SCAN_FACTOR.
  const total = JSONL_RECOVERY_SCAN_FACTOR * text.length;
  const budget = { left: total };
  while (pos < text.length) {
    const newline = text.indexOf("\n", pos);
    const lineEnd = newline === -1 ? text.length : newline;
    const raw = text.slice(pos, lineEnd);
    const line = raw.trim();
    if (!line) {
      pos = lineEnd + 1;
      continue;
    }
    try {
      rows.push(JSON.parse(line) as unknown);
      pos = lineEnd + 1;
      continue;
    } catch {
      /* not a row on its own — try it as the start of a span */
    }
    const start = pos + raw.length - raw.trimStart().length;
    const end = text[start] === "{" || text[start] === "[" ? closingIndex(text, start, budget) : -1;
    if (end !== -1) {
      try {
        rows.push(JSON.parse(text.slice(start, end)) as unknown);
        pos = end;
        continue;
      } catch {
        /* balanced but not JSON */
      }
    }
    pos = lineEnd + 1; // unreadable: consumes no ordinal, and never the next line
  }
  if (stats) stats.scanned = total - budget.left;
  return rows;
}

/**
 * Characters the recovery scans of one file may read in total, per character
 * of the file. Each failed line re-scans from its own opener, so without it a
 * file of unclosed `{` lines costs the square of its length.
 */
const JSONL_RECOVERY_SCAN_FACTOR = 8;

/**
 * Where the value opening at `start` closes, or -1 if the text ends first or
 * `budget.left` runs out; every character read is taken off `budget.left`.
 */
function closingIndex(text: string, start: number, budget: { left: number }): number {
  let depth = 0;
  let inString = false;
  const stop = Math.min(text.length, start + budget.left);
  for (let i = start; i < stop; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) {
        budget.left -= i + 1 - start;
        return i + 1;
      }
    }
  }
  budget.left -= stop - start;
  return -1;
}

/**
 * Which hypothesis ids in `<dir>/hypotheses/*.jsonl` are clean discharges.
 *
 * **`undefined` means there is no `hypotheses/` directory at all** — the
 * shipped two-phase reviewer, and every arm that runs no evidence pipeline. The
 * caller passes it straight through, so no pipeline ⇒ byte-identical output.
 * (An empty set behaves identically by construction: `every` over a non-empty
 * id list against an empty set is false. The distinction is kept for the log.)
 *
 * Identity is assigned exactly as `code-facts`' `readHypothesisSet` assigns it,
 * because the ids in `findings[].hypotheses[]` came out of that reader's own
 * `--ledger`: canonical **`<family>-NNN`**, family from the FILENAME (the
 * survey branch owns its file, so the name is authoritative in a way a
 * self-reported field is not), ordinal from position in an append-only file.
 * A model-declared `id` is honoured as an **alias** only when exactly one row
 * claims it and it shadows no canonical id — an ambiguous alias resolves to
 * nothing, which leaves the finding on the confidence path rather than crediting
 * whichever file sorted first.
 *
 * Parsing is defensive throughout: a torn final line on a killed run is normal
 * and must not throw. Note that a line that parses to a non-object still
 * consumes its ordinal, because `readHypothesisSet` counts it — an ordinal that
 * drifted from the ledger's would mis-resolve every later citation in the file.
 */
export function readCleanDischarges(
  root: string,
  relDir = "",
): ReadonlySet<string> | undefined {
  const hypotheses = relDir ? `${relDir}/hypotheses` : "hypotheses";
  let files: string[];
  try {
    const names = listAgentDir(root, hypotheses);
    if (names === undefined) return undefined;
    files = names.filter((f) => f.endsWith(".jsonl")).sort().slice(0, HYPOTHESIS_MAX_FILES);
  } catch {
    // No `hypotheses/` directory — the surveys never ran. Not an empty set:
    // "nobody looked" and "looked, found none clean" are different facts.
    return undefined;
  }

  const cleanCanonical = new Set<string>();
  const canonical = new Set<string>();
  /** A model-declared id → every canonical id claiming it. */
  const claims = new Map<string, string[]>();

  let bytesLeft = HYPOTHESIS_MAX_TOTAL_BYTES;
  for (const file of files) {
    if (bytesLeft <= 0) break; // the files past the budget credit nothing
    const family = basename(file, ".jsonl");
    let rows: unknown[];
    try {
      const text = readAgentText(root, `${hypotheses}/${file}`, {
        maxBytes: Math.min(REVIEW_DOC_MAX_BYTES, bytesLeft),
      });
      if (text === undefined) continue;
      bytesLeft -= Buffer.byteLength(text);
      rows = parseJsonlRows(text);
    } catch {
      continue; // unreadable file — the other families still count
    }
    rows.forEach((row, index) => {
      const id = `${family}-${String(index + 1).padStart(3, "0")}`;
      canonical.add(id);
      if (isCleanDischarge(row)) cleanCanonical.add(id);
      const declared = (row as { id?: unknown } | null)?.id;
      if (
        typeof declared === "string" &&
        declared.length > 0 &&
        declared !== id
      ) {
        claims.set(declared, [...(claims.get(declared) ?? []), id]);
      }
    });
  }

  const clean = new Set(cleanCanonical);
  for (const [declared, claimedBy] of claims) {
    // Canonical always wins, and an id two rows claim credits neither.
    if (canonical.has(declared) || claimedBy.length !== 1) continue;
    if (cleanCanonical.has(claimedBy[0]!)) clean.add(declared);
  }
  return clean;
}

/**
 * The review that stood on the head SHA when this run was DISPATCHED, off the
 * persisted `context.prState` — `resolveReviewPost`'s discriminator between a
 * prior review and this run's own.
 *
 * Read defensively rather than through the `PrState` type: the context is JSON
 * that outlives the build that wrote it, and a run dispatched before
 * `submittedAt` was recorded has the same shape minus that field. `null` — no
 * snapshot at all, which is every eval-harness run — degrades to "treat
 * anything at the head as ours", i.e. exactly the unconditional guard this
 * replaced.
 */
function dispatchReview(ctx: TemplateContext): HeadReview | null {
  const state = (ctx as Record<string, unknown>).prState;
  if (!state || typeof state !== "object") return null;
  const review = (state as Record<string, unknown>).botReviewAtHead;
  if (!review || typeof review !== "object") return null;
  const { state: reviewState, submittedAt } = review as Record<string, unknown>;
  if (typeof reviewState !== "string") return null;
  return {
    state: reviewState,
    submittedAt: typeof submittedAt === "string" ? submittedAt : null,
  };
}

/**
 * Parse one context-projected boundary number back off its string form.
 * The projection is `specContext`'s (`pr-decisions.ts`); garbage degrades to
 * the caller's default — the direction `config.ts` coerces the same keys.
 */
function toBudget(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * What {@link GitHubPostReviewHandler.plan} decided — a JSON value, so a
 * durable run records it as one step's output (#435 slice 13a: plan →
 * publish → ledger, design rule 4).
 *
 * - `fail`: the phase fails (no findings, the wrong tree, …).
 * - `done`: nothing to post (a `skip`, a head already reviewed, a stale head,
 *   a word-for-word repeat); `ledger` is set only on the repeat path, which
 *   still records the fold.
 * - `post`: the review to publish, its body-only fallback, the success lines,
 *   and the ledger to record once it has posted.
 */
export type ReviewPlan =
  | { action: "fail"; error: string }
  | { action: "done"; summary: string; ledger?: ReviewLedger | null; hostRepoDir?: string }
  | ReviewPostPlan;

export interface ReviewPostPlan {
  action: "post";
  owner: string;
  repo: string;
  prNumber: number;
  /** The head the review is anchored to; null when no checkout and the API read failed. */
  headSha: string | null;
  /**
   * The publish step's idempotency key, with `headSha`: our review the
   * DISPATCH snapshot saw on the head. A review of ours on `headSha` that
   * is not this one was posted by this run ({@link resolveReviewPost}).
   */
  atDispatch: HeadReview | null;
  explicitRequest: boolean;
  review: { body: string; event: ReviewEvent; comments: InlineComment[] };
  bodyOnly: { body: string; event: ReviewEvent };
  summary: string;
  bodyOnlySummary: string;
  ledger: ReviewLedger | null;
  hostRepoDir: string;
}

export type ReviewPublishResult =
  | { success: true; summary: string; posted: "inline" | "body-only" | "already" }
  | { success: false; error: string };

/**
 * Has THIS run's review already landed on the plan's head? Read off GitHub
 * just now. With a review record (`nonces` from this run's intents), the
 * answer is the one standing (not dismissed) review on the head whose body
 * carries one of those nonces (`review-intent-marker.ts`), and only when its
 * state is the event this run planned. More than one such review, or one of
 * another event, means the marker was copied (it is public once the review
 * lands): every dismissable one is dismissed and the step fails, so its retry
 * reads the head again. Nothing else is taken as this run's, so a review
 * another run's agent submitted under the bot's account is neither recorded
 * nor allowed to stand in for this run's post. Without a record (no state DB:
 * an eval), the older rule: a review of ours on the head that the dispatch
 * snapshot did not see ({@link resolveReviewPost}). Null = post; a failed read
 * is null too — the same fail-open direction the plan's own check takes.
 */
async function alreadyPosted(
  plan: ReviewPostPlan,
  github: GitHubClient,
  nonces: string[] | null,
): Promise<{ reason: string; id: number | null } | null> {
  if (!plan.headSha) return null;
  const history = await github
    .getBotReviewHistory(plan.owner, plan.repo, plan.prNumber, plan.headSha, getRuntimeConfig()?.botLogin)
    .catch(() => null);
  if (!history) return null;
  if (nonces) {
    const mine = new Set(nonces);
    // Oldest first: the run's own POST precedes any copy of its marker.
    const carrying = [...(history.atHeadAll ?? [])].reverse().filter((r) => {
      const nonce = reviewIntentNonce(r.body);
      return nonce !== null && mine.has(nonce);
    });
    const standing = carrying.filter((r) => String(r.state).toUpperCase() !== "DISMISSED");
    if (standing.length === 0) return null;
    // The nonce is public once the review lands, so it alone does not prove
    // authorship: a match counts only when it is the one standing review that
    // carries a run nonce and its state is the event this run planned.
    const expected = new Set([reviewStateOf(plan.review.event), reviewStateOf(plan.bodyOnly.event)]);
    const own = standing[0]!;
    if (standing.length === 1 && expected.has(String(own.state).toUpperCase())) {
      return { reason: `already-posted: this run's ${own.state} is on this head`, id: typeof own.id === "number" ? own.id : null };
    }
    await dismissNonceCarriers(plan, github, standing);
    throw new Error(
      `post-review: ${standing.length} review(s) on ${plan.headSha.slice(0, 7)} carry this run's nonce but not as one review of the planned event; not recording any of them`,
    );
  }
  const post = resolveReviewPost({ atHead: history.atHead, atDispatch: plan.atDispatch, explicitRequest: plan.explicitRequest });
  return post.decision === "skip" ? { reason: post.reason, id: null } : null;
}

/** The `state` GitHub gives a review submitted with `event`. */
function reviewStateOf(event: ReviewEvent): string {
  return event === "APPROVE" ? "APPROVED" : event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED";
}

/**
 * Dismiss every dismissable review that carries one of the run's nonces when
 * they cannot be told apart from a copy: none is recorded, so none may stand
 * with an approval or a change request. A failed dismissal is logged; the
 * step fails either way and its retry reads the head again.
 */
async function dismissNonceCarriers(
  plan: ReviewPostPlan,
  github: GitHubClient,
  reviews: ReadonlyArray<{ id: number | null; state: string }>,
): Promise<void> {
  for (const r of reviews) {
    const state = String(r.state).toUpperCase();
    if (typeof r.id !== "number" || (state !== "APPROVED" && state !== "CHANGES_REQUESTED")) continue;
    try {
      await github.dismissPullRequestReview(plan.owner, plan.repo, plan.prNumber, r.id, ROGUE_REVIEW_DISMISS_MESSAGE);
    } catch (err) {
      log.error("Could not dismiss a review that carries this run's nonce", { repo: `${plan.owner}/${plan.repo}`, prNumber: plan.prNumber, reviewId: r.id, err });
    }
  }
}

/**
 * PUBLISH a planned review — idempotently. Before each POST it asks GitHub
 * whether this run's review is already on the head ({@link alreadyPosted}),
 * so:
 *
 * - a retry or replay after a crash that landed the POST but not its record
 *   posts nothing (`posted: "already"`);
 * - an inline POST that errored but actually landed is not followed by a
 *   second, body-only copy.
 *
 * Each POST attempt writes an intent with a fresh nonce first, and the posted
 * body ends with that nonce. Only an id GitHub returned to this run's POST, or
 * the id of a review carrying one of this run's nonces, is recorded as posted.
 *
 * Otherwise the inline review, then on a rejection the body-only fallback;
 * both rejected fails the phase.
 */
export async function publishReviewPost(
  plan: ReviewPostPlan,
  github: GitHubClient,
  record?: ReviewRecorder,
): Promise<ReviewPublishResult> {
  const { owner, repo, prNumber } = plan;
  const commitId = plan.headSha ?? undefined;
  // Every review the harness posts is recorded (`review-record.ts`), so the
  // review guard of another run on this PR leaves it alone. A failed write
  // throws before or after the POST and the step retries; the retry finds the
  // review already on the head (by its nonce) and records its id there.
  const recordPosted = async (id: number | null | undefined): Promise<void> => {
    if (!record) return;
    if (typeof id === "number") await record.posted(id, plan.headSha);
    else log.warn("GitHub returned no id for the posted review; it is not recorded", { repo: `${owner}/${repo}`, prNumber });
  };
  const nonces = record ? await record.nonces() : null;
  const landed = await alreadyPosted(plan, github, nonces);
  if (landed) {
    log.info("Not posting a review — this run's review is already on the head", { repo: `${owner}/${repo}`, prNumber, reason: landed.reason });
    await recordPosted(landed.id);
    return { success: true, summary: `${landed.reason} — ${plan.headSha!.slice(0, 7)}`, posted: "already" };
  }
  const nonce = newReviewNonce();
  await record?.intent(plan.headSha, nonce);
  const mine = nonces ? [...nonces, nonce] : null;
  try {
    const posted = await github.createPullRequestReview(owner, repo, prNumber, {
      ...plan.review,
      body: withReviewIntentMarker(plan.review.body, nonce),
      commitId,
    });
    await recordPosted(posted?.id);
    return { success: true, summary: plan.summary, posted: "inline" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // An error is not proof nothing landed (a timeout after GitHub accepted
    // the review): ask before posting a second copy.
    const after = await alreadyPosted(plan, github, mine);
    if (after) {
      log.warn("Inline review POST errored but the review landed; not posting the body-only copy", { err, reason: after.reason });
      await recordPosted(after.id);
      return { success: true, summary: plan.summary, posted: "inline" };
    }
    log.warn("Inline review POST failed; retrying body-only", { err });
    let posted: { id: number | null } | undefined;
    try {
      posted = await github.createPullRequestReview(owner, repo, prNumber, {
        ...plan.bodyOnly,
        body: withReviewIntentMarker(plan.bodyOnly.body, nonce),
        commitId,
      });
    } catch (err2) {
      const msg2 = err2 instanceof Error ? err2.message : String(err2);
      await record?.failed(plan.headSha);
      return { success: false, error: `post-review: GitHub rejected the review (inline: ${msg}; body-only: ${msg2})` };
    }
    await recordPosted(posted?.id);
    return { success: true, summary: plan.bodyOnlySummary, posted: "body-only" };
  }
}

/**
 * Write the folded ledger — and the run's coverage record beside it — to the
 * run's scratch, where the next dispatch reads it back onto
 * `PrState.reviewLedger`. Best-effort: a failure costs the next round its
 * memory, never this review. A no-op without a ledger (the evidence pipeline
 * off) or a store. Idempotent: a top-level scratch merge of the same value.
 */
export async function recordReviewLedger(
  run: Pick<PostReviewRunScope, "store" | "workflowId">,
  ledger: ReviewLedger | null,
  hostRepoDir: string | undefined,
): Promise<void> {
  if (!ledger || !run.store || !run.workflowId || !hostRepoDir) return;
  try {
    const coverage = readCoverageSummary(hostRepoDir, `${PR_REVIEW_REL}/review-coverage.json`);
    await run.store.runs.mergeScratch(run.workflowId, {
      [REVIEW_LEDGER_SCRATCH_KEY]: ledger,
      ...(coverage ? { [REVIEW_COVERAGE_SCRATCH_KEY]: coverage } : {}),
    });
  } catch (err) {
    log.warn("Could not record the PR's review ledger", { err });
  }
}

/**
 * Post-review — the one workflow body genuinely coupled to GitHub.
 *
 * First-class, in-process PR-review submission. The reviewer agent writes only
 * *content* to `.lastlight/pr-review/findings.json` (`{ skip?, summary, event,
 * findings[] }`); THIS handler supplies every fact the harness already knows —
 * the PR number (run context), the base ref, head SHA and diff (pre-cloned
 * checkout) — anchors each finding to a changed line, and posts one formal
 * review via `GitHubClient`.
 *
 * A genuine failure — missing findings after a real review, or a GitHub error
 * that survives the body-only retry — FAILS the phase visibly; only a
 * legitimate `skip` succeeds without posting. Idempotent on resume: a review
 * this run already posted on the head SHA is never posted twice — see
 * {@link resolveReviewPost}, which is also what keeps that idempotency from
 * swallowing a maintainer's deliberate re-review of an unchanged head.
 */
export class GitHubPostReviewHandler {
  constructor(private readonly run: PostReviewRunScope) {}

  /**
   * PLAN the review (#435 slice 13a): everything up to the POST — read the
   * findings, decide whether to post at all ({@link resolveReviewPost}, the
   * stale and duplicate guards), anchor, rank, write the summary and fold the
   * ledger — and return what to post as a JSON value. Writes nothing to
   * GitHub. A durable run records it as one step, so a replay re-plans
   * nothing.
   */
  async plan(): Promise<ReviewPlan> {
    const planFail = (error: string): ReviewPlan => ({ action: "fail", error });
    const planDone = (summary: string): ReviewPlan => ({ action: "done", summary });
    const ctx = this.run.ctx;
    const owner = String(ctx.owner);
    const repo = String(ctx.repo);
    const prNumber =
      (typeof ctx.prNumber === "number" ? ctx.prNumber : undefined) ??
      (typeof ctx.issueNumber === "number" && ctx.issueNumber > 0
        ? ctx.issueNumber
        : undefined);
    if (!prNumber)
      return planFail(
        "post-review: no PR number in run context; cannot post review",
      );

    // A human asked for THIS run by name — projected onto the run context at
    // the dispatch choke point (`src/server.ts`), so every route carries it
    // identically and a resume of this run still carries the request that
    // started it. Absent (an eval-harness run, a context written before the
    // field existed) reads as `false`, which is the pre-existing behaviour.
    const explicitRequest = ctx.explicitRequest === true;

    // Read the agent's findings from the host checkout. The review phase writes
    // it at `.lastlight/pr-review/findings.json` relative to the repo cwd; the
    // workspace persists on the host between phases (see sandbox/index.ts).
    const hostRepoDir = this.resolveHostRepoDir(repo);
    const findingsPath = join(hostRepoDir, PR_REVIEW_REL, "findings.json");
    let doc: ReviewFindingsDoc;
    try {
      // Through agent-fs: the checkout is the PR's and the agent's, so a
      // symlink anywhere on the path or a FIFO is refused, never followed.
      const text = readAgentText(hostRepoDir, `${PR_REVIEW_REL}/findings.json`, { maxBytes: REVIEW_DOC_MAX_BYTES });
      if (text === undefined) throw new Error("no such file");
      doc = JSON.parse(text) as ReviewFindingsDoc;
      // The event as GitHub will apply it, before any floor reads it: the
      // floors compare against the exact upper-case names.
      if (doc && typeof doc === "object") doc = { ...doc, event: normalizeReviewEvent(doc.event) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // A missing/unreadable file after a completed review means the review
      // phase didn't honour its contract — surface it, don't post silently.
      return planFail(
        `post-review: could not read findings (${findingsPath}): ${msg}`,
      );
    }

    // The split verdict (#271 fix 7) only exists when the evidence pipeline is
    // on. Dropping it here rather than trusting nothing to write it is what
    // makes locked decision 8 STRUCTURAL: with `review.analysis.enabled: false`
    // a findings file that carries a `verdict` — a forked prompt, an overlay
    // that got ahead of its config, a model improvising the field — cannot
    // change the event this deployment would have posted yesterday.
    //
    // Operator-layer config on purpose, matching `staleAgainstCurrentHead`
    // below: this runs in-process against a run whose repo-clamped block is not
    // threaded here, and `review.analysis` is operator-only anyway, so the two
    // cannot disagree.
    if (!this.analysisEnabled() && doc.verdict) {
      log.info("Ignoring a split verdict: review.analysis is disabled", {
        repo: `${owner}/${repo}`,
        prNumber,
      });
      doc = { ...doc, verdict: undefined };
    }

    const github = this.buildReviewClient();

    // Head SHA + base ref come from the checkout / run context, never the agent.
    const baseRef =
      typeof ctx.baseBranch === "string" && ctx.baseBranch
        ? ctx.baseBranch
        : undefined;
    // `git rev-parse HEAD` doubles as the "is there a local checkout?" probe: it
    // returns a SHA on host-checkout backends (docker/none/gondolin) and
    // undefined on k8s, where the workspace lives in a sandbox PVC and only the
    // harvested `.lastlight/` reaches the harness.
    const localHeadSha = this.localGitUsable(hostRepoDir, owner, repo, baseRef)
      ? this.gitHeadSha(hostRepoDir)
      : undefined;
    const dispatchedHeadSha = typeof ctx.headSha === "string" ? ctx.headSha : undefined;

    // The review output must be this run's. A PR that commits files under
    // `.lastlight/pr-review/` would otherwise have them read back as the
    // review — a committed findings.json survives every phase that fails to
    // overwrite it. Decided before anything in the document is acted on, a
    // `skip` included.
    let apiDiff: ApiDiff | null | undefined;
    const prDiff = async (): Promise<ApiDiff | null> =>
      apiDiff !== undefined ? apiDiff : (apiDiff = await this.apiDiff(github, owner, repo, prNumber));
    const prFiles = async (): Promise<DiffFile[] | null> => (await prDiff())?.files ?? null;
    const committed = await this.committedReviewOutput(hostRepoDir, localHeadSha, dispatchedHeadSha, prDiff);
    if (committed) return planFail(committed);

    if (doc.skip) {
      return planDone(`skipped: ${doc.summary || "agent skipped review"}`);
    }
    // The checkout must BE the PR. A pull request always has at least one
    // commit beyond its base, so a HEAD with none is the base branch — the
    // pre-clone's missing-branch fallback, which is what reviewed `main` for
    // every fork PR and then hid it: the stale check below saw "the head moved"
    // and dropped the review, promising a re-review nothing ever dispatched.
    // Fail the run instead. Skipped when HEAD is the head this run was
    // dispatched for (a PR merged mid-review is ahead of nothing, and correct),
    // and fails open when the count can't be read.
    if (localHeadSha && baseRef && localHeadSha !== dispatchedHeadSha) {
      const ahead = this.gitCommitsAhead(hostRepoDir, baseRef);
      if (ahead === 0) {
        return planFail(
          `post-review: the checkout (${localHeadSha.slice(0, 7)}) carries no commits beyond ` +
            `origin/${baseRef}, so it is not the PR head` +
            (dispatchedHeadSha ? ` (${dispatchedHeadSha.slice(0, 7)})` : "") +
            ` — the workspace was provisioned from the base branch; not posting a review of the wrong tree`,
        );
      }
    }
    // The review is pinned to the commit that was reviewed: the checkout's
    // HEAD where the harness has one, else (k8s, or a checkout whose `.git`
    // the harness refuses) the head this run was dispatched for. Never the
    // PR head read now — a push during the run would then carry this review
    // onto code it never read. The stale check below compares the pinned SHA
    // with the live head. No pinned SHA, no post.
    const headSha = localHeadSha ?? dispatchedHeadSha;
    if (!headSha) {
      return planFail(
        "post-review: no reviewed commit to pin the review to (no readable checkout and no dispatched head SHA); not posting",
      );
    }

    // One pass over our review history answers both questions asked below: is
    // there already a review on THIS head (idempotency), and what did we last
    // actually say (the duplicate guard). Both used to be their own paginated
    // `listReviews`.
    let history: Awaited<ReturnType<GitHubClient["getBotReviewHistory"]>> = {
      atHead: null,
      latest: null,
      changesRequestedBy: [],
    };
    if (headSha) {
      // Best-effort: a failed read leaves both null, which posts.
      history = await github
        .getBotReviewHistory(
          owner,
          repo,
          prNumber,
          headSha,
          getRuntimeConfig()?.botLogin,
        )
        .catch(() => ({ atHead: null, latest: null, changesRequestedBy: [] }));

      // "We already reviewed this head" — decided ONCE, by the same module the
      // dispatch gate asks. Two things are being told apart here and they used
      // to be one: a resume/re-entry finding the review this run itself posted
      // (never post again) versus a maintainer's deliberate `@bot review` on a
      // head we reviewed yesterday (post — that is the whole ask). The
      // discriminator is the dispatch snapshot, which is why `atDispatch` comes
      // off the persisted run context rather than a fresh read.
      // Only a review the harness recorded posting is "ours" here: a review
      // another run's agent submitted under the bot's account (dismissed or
      // not) must not stand in for this run's post.
      let ownAtHead = history.atHead;
      if (this.run.readRecord) {
        const { postedIds } = await this.run.readRecord();
        const recorded = (history.atHeadAll ?? []).find((r) => typeof r.id === "number" && postedIds.has(r.id));
        ownAtHead = recorded ?? null;
      }
      const post = resolveReviewPost({
        atHead: ownAtHead,
        atDispatch: dispatchReview(ctx),
        explicitRequest,
      });
      if (post.decision === "skip") {
        log.info("Not posting a review", {
          repo: `${owner}/${repo}`,
          prNumber,
          reason: post.reason,
          inputs: post.inputs,
        });
        return planDone(`${post.reason} — ${headSha.slice(0, 7)}`);
      }

      const stale = await this.staleAgainstCurrentHead(
        github,
        owner,
        repo,
        prNumber,
        headSha,
      );
      if (stale) return planDone(stale);
    }

    // Commentable line set from the local checkout diff. Failure → null → all
    // findings demoted to the body (the review still posts). Gated on a local
    // checkout actually existing: without that guard, k8s (no `.git` on the
    // harness) runs a guaranteed-to-fail `git diff` that dumps a usage block and
    // a FALSE "demoting all findings to the body" on every run — before the API
    // fallback silently rescues the findings.
    let files =
      localHeadSha && baseRef ? this.gitDiffFiles(hostRepoDir, baseRef) : null;
    // No local checkout (or no base ref) — fall back to GitHub's own PR diff
    // (the same merge-base diff) so findings still anchor inline on k8s instead
    // of demoting to the body.
    if (!files) files = await prFiles();
    const commentable = files ? commentableOf(files) : null;

    // WP6a — derive each finding's anchor from its verbatim `existingCode`
    // before anything partitions on `line`. A finding whose analysis is right
    // and whose arithmetic is off by two is otherwise demoted to the body, which
    // is the full price of a wrong answer for a counting slip. Inert on a
    // findings.json whose entries carry no excerpt: `anchorFindings` returns
    // them untouched, so this cannot move a deployment that has not opted in.
    if (files) {
      const anchored = anchorFindings(
        Array.isArray(doc.findings) ? doc.findings : [],
        files,
        localHeadSha ? (p) => this.readHeadFile(hostRepoDir, p) : undefined,
      );
      if (
        anchored.stats.hunk ||
        anchored.stats.file ||
        anchored.stats.relocated
      ) {
        log.info("Anchored findings from their code excerpts", {
          repo: `${owner}/${repo}`,
          prNumber,
          ...anchored.stats,
        });
      }
      // Warn, never fail, and deliberately NOT inside the `if` above: that
      // one fires only when something RESOLVED, so the case where every
      // excerpt failed — the case worth knowing about — logged nothing at all.
      // Measured 2026-09-21 over all 54 off-diff demotions in the preserved
      // archive: 26 carried an excerpt matching nothing, and 22 of those came
      // from ONE case-run whose `existingCode` held prose rather than code.
      // The cascade is behaving correctly there; the adjudicator is not
      // honouring its own output contract, and nothing a run wrote said so.
      if (anchored.stats.unresolved > 0) {
        log.warn(
          "findings quote code that is not in the file they name — anchoring to the body",
          {
            repo: `${owner}/${repo}`,
            prNumber,
            count: anchored.stats.unresolved,
            // Capped: one measured case produced 22 of these and a log line
            // is not a report. The count above is the honest total.
            findings: anchored.unresolvedExcerpts
              .slice(0, 10)
              .map((f) => `${f.path}: ${f.title}`),
          },
        );
      }
      doc = { ...doc, findings: anchored.findings };
    }

    // Warn, never fail: the finding is real and still posts — it just ranks as
    // Important, which is the wrong slot if it meant to be Critical. Nothing
    // else a run writes records that this happened.
    const strange = (Array.isArray(doc.findings) ? doc.findings : []).filter(
      unknownSeverity,
    );
    if (strange.length > 0) {
      log.warn(
        "findings carry a severity the ranker does not know — ranked as Important",
        {
          repo: `${owner}/${repo}`,
          prNumber,
          count: strange.length,
          severities: [...new Set(strange.map((f) => f.severity))],
        },
      );
    }

    // Issue #405: an `impact` outside the vocabulary cannot demote anything —
    // the finding posts on its tier as if no impact were stated. Said out loud,
    // because a prompt drifting to its own spelling would otherwise quietly
    // switch the impact rule off.
    const oddImpact = (Array.isArray(doc.findings) ? doc.findings : []).filter(unknownImpact);
    if (oddImpact.length > 0) {
      log.warn("findings carry an impact class the boundary does not know — ignored", {
        repo: `${owner}/${repo}`,
        prNumber,
        count: oddImpact.length,
        impacts: [...new Set(oddImpact.map((f) => f.impact))],
      });
    }

    // Warn, never rewrite: the review still posts as written. What this makes
    // is the leak COUNTABLE — "the prompt says not to" is not evidence that it
    // did not, and nothing else a run records would show that our own
    // vocabulary reached somebody's pull request.
    const jargon = internalJargon(doc);
    if (jargon.length > 0) {
      log.warn("review prose names this pipeline's internals — posting as written", {
        repo: `${owner}/${repo}`,
        prNumber,
        terms: jargon,
      });
    }

    // WP6b — the attention boundary, and it exists ONLY when the evidence
    // pipeline is on. `undefined` here is not a default, it is the whole
    // inertness guarantee: `buildReview` takes its pre-WP6b branch and a
    // deployment that never opted in gets no cap and no `internal` tier,
    // whatever a findings.json happens to carry.
    const boundary = this.attentionBoundary();
    // The anti-finding rule (below). Read ONLY when a boundary exists, so a
    // deployment that never opted in does not even stat the directory — the
    // same inertness discipline the boundary itself keeps.
    const clean = boundary
      ? readCleanDischarges(hostRepoDir, PR_REVIEW_REL)
      : undefined;
    // An INCOMPLETE document (the conservation floor wrote it because the
    // adjudicator never did) is not a review. Its own summary — which says the
    // change was not assessed — is what posts, with the reason, on every
    // branch below; the posted-findings summary is never written for it,
    // because with nothing posted that summary is "No issues to raise."
    const incomplete = incompleteSummary(doc);
    if (incomplete !== undefined) {
      log.warn("findings.json is marked incomplete — posting its not-assessed summary, never a clean one", {
        repo: `${owner}/${repo}`,
        prNumber,
        phase: doc.incomplete?.phase,
        reason: doc.incomplete?.reason,
      });
      doc = { ...doc, summary: incomplete };
    }
    // Issue #429 — the PR's review ledger, carried on the dispatch snapshot.
    // Read only under a boundary: the ledger is the evidence pipeline's, and a
    // deployment that never opted in must post exactly what it posted before.
    const priorLedger = boundary ? coerceLedger(dispatchLedger(ctx)) : null;
    if (priorLedger && incomplete === undefined) {
      const raised = markAlreadyRaised(doc, priorLedger);
      if (raised.count > 0) {
        log.info("Withheld findings an earlier review already posted (same code, still open)", {
          repo: `${owner}/${repo}`,
          prNumber,
          count: raised.count,
        });
        doc = raised.doc;
      }
    }
    let review = buildReview(doc, commentable, boundary, clean);
    // …and this review folded into it — before the summary, whose re-review
    // status lines it renders; persisted only once the review has posted.
    const ledger =
      boundary && review.tiered && incomplete === undefined
        ? await this.foldLedger({ github, owner, repo, prNumber, hostRepoDir, prior: priorLedger, headSha, tiered: review.tiered, localCheckout: !!localHeadSha })
        : null;
    // The APPROVE floor only the PR's history can supply — after the fold, so
    // an earlier finding THIS head addressed no longer holds it back. Applied
    // to `doc` too, because the body-only retry re-derives its event from it.
    const heldBack = approvalHeldBack(review.event, {
      stillOpen: carriedOpen(ledger ?? priorLedger).length,
      changesRequestedBy: history.changesRequestedBy ?? [],
    });
    if (heldBack) {
      log.info("Not approving", { repo: `${owner}/${repo}`, prNumber, reason: heldBack });
      review = { ...review, event: "COMMENT" };
      doc = { ...doc, event: "COMMENT" };
    }
    // Issue #405: under a boundary the summary is written AFTER the caps, from
    // the posted findings only — the adjudicator's summary was written before
    // them and routinely named findings the boundary then withheld, which
    // posted them anyway. See `review-summary.ts`.
    let postedSummary: string | undefined;
    if (boundary && review.tiered && incomplete !== undefined) {
      postedSummary = incomplete;
      review = withSummary(review, incomplete);
    } else if (boundary && review.tiered) {
      const rereview = isRereview(history.latest, headSha);
      const summary = await writePostedSummary({
        event: review.event,
        tiered: review.tiered,
        documentSummary: doc.summary,
        ...(ledger ? { ledgerStatus: renderLedgerStatus(ledger) } : {}),
        prTitle: typeof ctx.prTitle === "string" && ctx.prTitle ? ctx.prTitle : undefined,
        rereview,
        priorOpen: rereview ? await openBotThreads(github, owner, repo, prNumber) : false,
        changesRequestedBy: history.changesRequestedBy ?? [],
        model: this.run.modelFor?.("review-summary"),
        chat: this.run.chat ?? chat,
      });
      postedSummary = summary.text;
      review = withSummary(review, summary.text);
      log.info("Review summary written from the posted findings", {
        repo: `${owner}/${repo}`,
        prNumber,
        source: summary.source,
        ...(summary.reason ? { reason: summary.reason } : {}),
      });
    }
    if (boundary && review.tiered) {
      const antiFindings = review.tiered.internal.filter(
        (r) => r.reason === "clean-discharge",
      ).length;
      if (clean?.size || antiFindings) {
        log.info(
          "Withheld findings whose evidence is entirely clean discharges",
          {
            repo: `${owner}/${repo}`,
            prNumber,
            cleanHypotheses: clean?.size ?? 0,
            antiFindings,
          },
        );
      }
      this.recordDisposition(hostRepoDir, boundary, review.tiered);
    }

    const repeat = this.repeatOfLastReview(
      history.latest,
      review,
      explicitRequest,
    );
    if (repeat) {
      log.info("Skipping a duplicate review post", {
        repo: `${owner}/${repo}`,
        prNumber,
        summary: repeat,
      });
      return { action: "done", summary: repeat, ledger, hostRepoDir };
    }

    // The success lines, decided here so the publish step only has to post.
    // Name the downgrade in the ledger row when the split verdict caused one.
    // Without it "event=COMMENT" on a doc whose `event` says APPROVE reads as
    // a bug rather than as the axis floor doing its job.
    const downgraded =
      doc.event === "APPROVE" &&
      review.event !== "APPROVE" &&
      worstAxis(doc.verdict) === "fail"
        ? `, downgraded from APPROVE by verdict spec=${doc.verdict?.spec ?? "-"}/standards=${doc.verdict?.standards ?? "-"}`
        : "";
    // The `internal` count is reported even when it is zero, and only when a
    // boundary applied: "recorded, not posted" is a number nobody can read off
    // the review itself, and leaving it out of the one line the ledger keeps
    // is how a dark drop would look exactly like a quiet review.
    const withheld = review.tiered
      ? `, ${review.internalCount} recorded-only`
      : "";
    // Off-diff anchors (e.g. a stale diff) 422 — the publish step then retries
    // with everything in the body so the review still lands. The tiering,
    // when there was one: the retry must not republish what the boundary
    // recorded-and-withheld just because GitHub rejected an anchor.
    const bodyOnly = buildBodyOnlyReview(
      postedSummary === undefined ? doc : { ...doc, summary: postedSummary },
      review.tiered,
    );
    return {
      action: "post",
      owner,
      repo,
      prNumber,
      headSha: headSha ?? null,
      atDispatch: dispatchReview(ctx),
      explicitRequest,
      review: { body: review.body, event: review.event, comments: review.comments },
      bodyOnly: { body: bodyOnly.body, event: bodyOnly.event },
      summary: `posted review: ${review.inlineCount} inline, ${review.demotedCount} in body${withheld}, event=${review.event}${downgraded}${heldBack ? `, not approving: ${heldBack}` : ""}`,
      bodyOnlySummary: `posted review (body-only fallback): ${bodyOnly.demotedCount} findings, event=${bodyOnly.event}`,
      ledger,
      hostRepoDir,
    };
  }

  /**
   * Would this review be a WORD-FOR-WORD repeat of the one we already posted
   * (issue #271)? Returns the summary line to succeed with, or `null` to post.
   *
   * nearform/skillspro#1641 is the case, and it is worth being exact about why
   * the trigger-gate half of #271 does not cover it. Two APPROVEs, six minutes
   * and 400 identical bytes apart, on two head SHAs whose two-dot delta is
   * `package-lock.json` **plus** `package.json` and `jest.config.js` — a force-
   * push amend, materially different by any file-level test, so
   * `resolveReviewTrigger`'s generated-only gate correctly lets it through. The
   * only thing that identifies it as a duplicate is the review text itself, and
   * that is not knowable until the agent has written it.
   *
   * So this saves the DUPLICATE COMMENT, not the money — the run has already
   * happened by the time we get here. It is deliberately the narrowest rule
   * that catches the observed shape:
   *
   * - the same `body`, byte for byte, as our last posted review;
   * - `APPROVE` with **no** inline comments on both sides.
   *
   * The APPROVE restriction is not squeamishness, it is the check run. Skipping
   * the post means `concludeReviewCheck` finds no review at this head and
   * concludes `neutral`. `neutral` and `success` both pass branch protection, so
   * suppressing a duplicate APPROVE changes nothing; suppressing a duplicate
   * CHANGES_REQUESTED would turn a `failure` check into a passing one and open
   * a merge gate the review deliberately closed.
   *
   * Off for an EXPLICIT request, and that is not a courtesy — it is the same
   * rule `resolveReviewPost` applies one guard above. The shape this catches is
   * an unprompted re-review of a push that changed nothing a reviewer can read;
   * a maintainer who typed `@bot review` on an unchanged head is asking for
   * precisely the review this would suppress, and would get eight minutes of
   * pipeline and silence. Suppressing a duplicate APPROVE is safe (the check
   * concludes `neutral`, which passes) — but so is posting one, and only one of
   * the two answers the question.
   */
  private repeatOfLastReview(
    last: { state: string; sha: string; body: string | null } | null,
    review: { body: string; event: string; comments: unknown[] },
    explicitRequest: boolean,
  ): string | null {
    if (explicitRequest) return null;
    if (review.event !== "APPROVE" || review.comments.length > 0) return null;
    if (!last || last.state !== "APPROVED" || last.body !== review.body)
      return null;
    return `duplicate: this APPROVE is word-for-word the one we posted on ${last.sha.slice(0, 7)}`;
  }

  /**
   * Has the PR moved on since the SHA this run actually reviewed (issue #271)?
   *
   * Returns the summary line to succeed with when the review should NOT be
   * posted, or `null` to post. Posting a review of a tree that no longer exists
   * spends the maintainer's attention on findings GitHub will immediately mark
   * outdated — nearform/skillspro#1587's churn is full of them.
   *
   * Three conditions, ALL required, because dropping a review is only
   * acceptable when a replacement is guaranteed:
   *
   * 1. **The head really moved.** Any read failure leaves it unknown and posts.
   * 2. **The trigger is automatic.** Under `on-request` nothing re-dispatches on
   *    its own, so the human who asked would simply never get an answer.
   * 3. **The delta is MATERIAL** — at least one changed path is not generated.
   *    That is exactly `resolveReviewTrigger`'s generated-only gate read the
   *    other way round: a material push is one that gate will let through, so a
   *    fresh review of the new head is guaranteed; a generated-only push is one
   *    it will suppress, and dropping this review would mean the PR gets none at
   *    all.
   *
   * Operator-layer `review` config on purpose: this runs in-process against a
   * run whose repo-clamped block isn't threaded here, and the clamp only ever
   * ADDS generated paths — so the operator list is the subset, which resolves
   * more deltas as "material" and therefore drops fewer reviews.
   */
  private async staleAgainstCurrentHead(
    github: GitHubClient,
    owner: string,
    repo: string,
    prNumber: number,
    reviewedSha: string,
  ): Promise<string | null> {
    const review = this.run.reviewPolicy ?? getRuntimeConfig()?.review;
    if (!review || review.trigger === "on-request") return null;

    const currentSha = await github
      .getPullRequestHeadSha(owner, repo, prNumber)
      .catch(() => undefined);
    if (!currentSha || currentSha === reviewedSha) return null;

    const changed = await github
      .getChangedPathsBetween(owner, repo, reviewedSha, currentSha)
      .catch((err: unknown) => {
        log.warn(
          "Could not compare the reviewed head with the current one; posting anyway",
          { err },
        );
        return null;
      });
    // `null` (degraded/truncated) and `[]` both mean "no material change proven",
    // so both post — the same fail-open direction the trigger gate takes.
    if (!hasMaterialChange(changed, review.generatedPaths)) return null;

    const summary =
      `stale: reviewed ${reviewedSha.slice(0, 7)} but the head is now ${currentSha.slice(0, 7)}; ` +
      `a review of the new head will be dispatched instead`;
    log.info("Skipping a stale review post", {
      repo: `${owner}/${repo}`,
      prNumber,
      summary,
    });
    return summary;
  }

  /** Host path of the run's repo checkout — see {@link resolveHostRepoDir}. */
  private resolveHostRepoDir(repo: string): string {
    return resolveHostRepoDir(this.run.config, this.run.taskId, repo);
  }

  /**
   * The attention budget, or `undefined` when the evidence pipeline is off.
   *
   * Operator-layer config, matching the `verdict` strip and
   * `staleAgainstCurrentHead` — `review.analysis` is operator-only anyway, so
   * the repo-clamped block cannot disagree with it.
   */
  private attentionBoundary(): AttentionBoundary | undefined {
    if (!this.analysisEnabled()) return undefined;
    // The RUN CONTEXT is the first authority, for the same reason
    // `analysisEnabled()` reads it: the eval harness threads the arm's
    // `review:` policy through the context and never populates the
    // process-global runtime config, so a boundary read only off
    // `getRuntimeConfig()` silently applies the packaged defaults to every
    // eval arm — found on this pipeline's own PR after three repeats of an
    // arm that pinned `maxBodyComments: null` each recorded 5–14
    // `body-budget` demotions. `specContext` projects both fields together,
    // so their presence is atomic — the test is on `maxInlineComments` for
    // both — and production projects them from the same runtime config this
    // fallback reads, so the two authorities cannot disagree there.
    const ctx = this.run.ctx as Record<string, unknown>;
    if (typeof ctx.maxInlineComments === "string") {
      return {
        maxInlineComments: toBudget(
          ctx.maxInlineComments,
          defaultReviewPolicy().analysis.maxInlineComments,
        ),
        // `"null"` is the literal the projection writes for the documented
        // "unlimited body overflow" value; anything else degrades to the
        // shipped default, the same direction `config.ts` coerces garbage —
        // and read from the same authority, so the two cannot drift apart when
        // the default moves.
        maxBodyComments:
          ctx.maxBodyComments === "null"
            ? null
            : toBudget(
                ctx.maxBodyComments,
                defaultReviewPolicy().analysis.maxBodyComments ?? 0,
              ),
      };
    }
    const analysis =
      getRuntimeConfig()?.review?.analysis ?? defaultReviewPolicy().analysis;
    return {
      maxInlineComments: analysis.maxInlineComments,
      // Nullable on purpose — `null` is the documented "unlimited body
      // overflow" value, so it must survive this projection rather than be
      // defaulted away. `??` here would erase the operator's explicit choice.
      maxBodyComments: analysis.maxBodyComments,
    };
  }

  /**
   * Is the review evidence pipeline on FOR THIS RUN?
   *
   * Two authorities, and the second one is why this is a method rather than a
   * `getRuntimeConfig()` read at each site. The process-global runtime config is
   * the production authority. But `analysisEnabled` on the run CONTEXT is what
   * every gated phase in `pr-review.yaml` actually keys off — `specContext`
   * projects it, and only when the run's own effective review config had
   * `analysis.enabled`. So the context is the run-scoped truth, and reading only
   * the global one makes this handler disagree with the twelve phases upstream
   * of it about whether the pipeline ran.
   *
   * **Measured 2026-08-22, and it silently cost a whole arm.** The eval harness
   * threads the arm's `review:` policy through `prContextPatch` and never
   * populates the runtime config, so a pipeline-ON eval run had all twelve
   * analysis phases fire and then hit a `post-review` that believed the pipeline
   * was off: the attention boundary was inert (every `internal`-tier finding
   * POSTED, no inline cap, no family thresholds) and the split verdict was
   * stripped. Twenty findings posted where the shipped configuration would have
   * posted eleven — a precision number describing a deployment that does not
   * exist.
   *
   * The inertness guarantee is unchanged: `specContext` returns `{}` when
   * analysis is off, so `analysisEnabled` is ABSENT — not `false` — on every
   * deployment that has not opted in, and neither authority can be satisfied.
   */
  private analysisEnabled(): boolean {
    if (this.run.reviewPolicy) return this.run.reviewPolicy.analysisEnabled;
    if (getRuntimeConfig()?.review?.analysis?.enabled) return true;
    return this.run.ctx.analysisEnabled === "true";
  }

  /**
   * Write what happened to each finding — its tier, and why.
   *
   * [WP6](../../../../../docs/plans/deterministic-pr-levers.md#adjudication-and-the-attention-boundary-wp6)'s
   * AC1b asks for this in a `review_findings` table, and that table is
   * [WP7](../../../../../docs/plans/deterministic-pr-levers.md#review-memory-wp7)'s
   * — which depends on WP6, so it does not exist yet. **Decided deliberately
   * (2026-08-22): scope the record to the run's own workspace for now** rather
   * than pull a schema change forward for a consumer that has not been written,
   * on a table whose shape would be a guess.
   *
   * What it buys today is the thing that separates an attention boundary from
   * v2's suppressor: *"what did we know and not say?"* is answerable. Without a
   * record the `internal` tier is a dark drop, and a dark drop is the defect
   * this whole work package exists to avoid re-introducing.
   *
   * Best-effort — a failure here must never stop a review posting.
   */
  private recordDisposition(
    repoDir: string,
    boundary: AttentionBoundary,
    tiered: TieredFindings,
  ): void {
    try {
      const rows = dispositionRows(tiered);
      // Replace-by-rename through agent-fs: a link planted at the name (or a
      // symlinked parent) is never written through.
      writeAgentFile(
        repoDir,
        `${PR_REVIEW_REL}/disposition.json`,
        JSON.stringify(
          { generatedAt: new Date().toISOString(), boundary, findings: rows },
          null,
          2,
        ),
        { mkdirs: false },
      );
    } catch (err) {
      log.warn("Could not record the finding disposition", { err });
    }
  }

  /**
   * Fold this review into the PR's review ledger (issue #429). Best-effort:
   * any failure leaves the ledger the run was dispatched with in place, which
   * the next dispatch then carries forward unchanged.
   */
  private async foldLedger(input: {
    github: GitHubClient;
    owner: string;
    repo: string;
    prNumber: number;
    hostRepoDir: string;
    prior: ReviewLedger | null;
    headSha: string | undefined;
    tiered: TieredFindings;
    localCheckout: boolean;
  }): Promise<ReviewLedger | null> {
    try {
      const botLogin = getRuntimeConfig()?.botLogin ?? "last-light[bot]";
      // Threads are read only when an earlier finding could be resolved by one.
      let threads: LedgerThread[] | null = null;
      let threadsTruncated = false;
      let trustedResolvers = new Set<string>();
      if (input.prior?.findings.some((f) => f.status === "open")) {
        const d = await input.github
          .getPullRequestDiscussion(input.owner, input.repo, input.prNumber)
          .catch(() => null);
        if (d) {
          threads = d.threads;
          threadsTruncated = d.threadsTruncated;
          trustedResolvers = await trustedThreadResolvers(input.github, input.owner, input.repo, d);
          if (d.threadsTruncated) {
            log.warn(
              "review thread read truncated — open findings whose threads were not in this page stay open",
              { repo: `${input.owner}/${input.repo}`, prNumber: input.prNumber, threadCount: d.threads.length },
            );
          }
        }
      }
      const cut = readLedgerUnits(input.hostRepoDir, `${PR_REVIEW_REL}/units.json`);
      return foldReviewLedger({
        prior: input.prior,
        head: input.headSha ?? null,
        units: cut?.units ?? null,
        lines: cut?.lines ?? null,
        dispositions: dispositionRows(input.tiered),
        excerptPresent: (path, excerpt) => {
          if (!input.localCheckout) return null;
          const text = this.readHeadFile(input.hostRepoDir, path);
          return text === null ? false : normalisedCode(text).includes(excerpt);
        },
        threads,
        threadsTruncated,
        trustedResolvers,
        bot: botLogin.replace(/\[bot\]$/, ""),
      });
    } catch (err) {
      log.warn("Could not fold the review into the PR's review ledger", { err });
      return null;
    }
  }

  /**
   * Read a head-side file for the anchor cascade's step 2. Best-effort by
   * design: a miss just means the excerpt is not found there and the cascade
   * moves on to relocation.
   *
   * **The path comes from a model**, so it is normalised to a plain relative
   * path (anything that climbs out, or is absolute, is a miss) and read
   * through agent-fs: a symlink anywhere on it — a PR can commit one — is
   * refused, never followed. Size-capped because the excerpt scan is O(file)
   * and a findings.json naming a vendored bundle should cost nothing.
   */
  private readHeadFile(repoDir: string, relPath: string): string | null {
    try {
      const rel = posix.normalize(relPath.replace(/\\/g, "/")).replace(/^(\.\/)+/, "");
      if (!isSafeRelPath(rel)) return null;
      return readAgentText(repoDir, rel, { maxBytes: 2 * 1024 * 1024 }) ?? null;
    } catch {
      return null;
    }
  }

  /** Build the GitHub client for the post: token+baseUrl in evals, App auth in prod. */
  private buildReviewClient(): GitHubClient {
    return resolveReviewGitHubClient(this.run.config);
  }

  /**
   * The review agent has had this checkout, so its `.git/` is rewritten from
   * the harness template before any host git reads it (`sandbox/host-git.ts`).
   * False when the git directory cannot be trusted: the post then proceeds as
   * it does with no local checkout (k8s), from the GitHub API.
   */
  private localGitUsable(repoDir: string, owner: string, repo: string, baseRef: string | undefined): boolean {
    try {
      lstatSync(join(repoDir, ".git"));
    } catch {
      return true; // no checkout: the rev-parse probe below says so
    }
    try {
      // Against real GitHub, origin is pinned to the run's repository. Against
      // a mock GitHub API (the eval harness and tests), the seeded checkout's
      // origin is a local mirror, so a plain `file:///` origin is kept as found.
      const mockGitHub = !!this.run.config.githubApiBaseUrl;
      const res = sanitizeAgentGitDir(repoDir, {
        ...(mockGitHub ? { allowFileOrigin: true } : { owner, repo }),
        baseBranch: baseRef,
        origin: "if-present",
        // Only rev-parse, rev-list, fetch and tree-to-tree diffs run here:
        // none reads the index or writes the working tree.
        keepWorkState: true,
      });
      if (res.ok) return true;
      log.warn("Not using the local checkout: its git directory cannot be trusted", { repoDir, reason: res.reason });
    } catch (err) {
      log.warn("Not using the local checkout: could not sanitize its git directory", { repoDir, err });
    }
    return false;
  }

  private gitHeadSha(repoDir: string): string | undefined {
    try {
      // Also the "is there a local checkout?" probe (undefined on k8s), so it
      // runs on every run — silence stderr ("fatal: not a git repository") that
      // would otherwise reach the console.
      return hostGit(repoDir, ["rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return undefined;
    }
  }

  /** Commits on HEAD not on `origin/<baseRef>`, or undefined if git can't say. */
  private gitCommitsAhead(repoDir: string, baseRef: string): number | undefined {
    try {
      const out = hostGit(
        repoDir,
        ["rev-list", "--count", `origin/${baseRef}..HEAD`],
        { stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      const n = Number(out);
      return Number.isInteger(n) ? n : undefined;
    } catch {
      return undefined;
    }
  }

  /** Compute the base…head diff locally and parse it into per-file hunks. */
  private gitDiffFiles(repoDir: string, baseRef: string): DiffFile[] | null {
    const git = (...args: string[]): string => hostGit(repoDir, args);
    const tryGit = (...args: string[]): void => {
      try {
        hostGit(repoDir, args, { stdio: "ignore" });
      } catch {
        /* offline / already complete / already present — best-effort */
      }
    };

    // The three-dot (merge-base…head) diff mirrors GitHub's own PR diff exactly,
    // so it's the ideal anchor set — but it needs the merge-base present locally,
    // which a shallow `--depth 1 --single-branch` pr-review clone doesn't have.
    const threeDot = () =>
      parseDiffFiles(git("diff", "--no-ext-diff", "--no-textconv", `origin/${baseRef}...HEAD`));
    // Two-dot compares the two end trees directly — no history walk — so it works
    // on ANY clone depth (down to depth 1). It's a *superset* of the three-dot
    // diff (it also shows changes the base picked up since the PR forked), which
    // is a safe over-approximation for anchoring: the agent's findings sit on the
    // PR's own changed lines (⊆ three-dot ⊆ two-dot), and any stray off-diff
    // anchor is caught by the body-only POST retry.
    const twoDot = () =>
      parseDiffFiles(git("diff", "--no-ext-diff", "--no-textconv", `origin/${baseRef}`, "HEAD"));

    // Materialize origin/<base> as a real remote-tracking ref (a single-branch
    // clone's refspec only covers the PR branch, so a bare `fetch origin <base>`
    // updates FETCH_HEAD but may not create origin/<base>).
    // `--no-write-fetch-head`: nothing here reads FETCH_HEAD, so the fetch
    // writes only the ref it names (the checkout's `.git/` was sanitized first).
    tryGit(
      "fetch",
      "--no-write-fetch-head",
      "origin",
      `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
      "--depth",
      "50",
    );
    try {
      return threeDot();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // A non-shallow failure (unknown base ref, corrupt repo) still gets the
      // depth-agnostic two-dot before we give up to the body.
      if (!/no merge base|shallow/i.test(msg)) {
        try {
          return twoDot();
        } catch {
          return this.diffFailed(msg);
        }
      }
      // The shallow boundary hid the merge-base. Deepen BOTH sides: the base
      // branch AND the depth-1 PR branch (HEAD). The earlier code only
      // unshallowed the base, leaving HEAD with no reachable ancestor, so the
      // three-dot retry still died with "no merge base" and demoted every
      // finding to the body (recurred on nearform/skillspro#1598, #1599).
      // `--unshallow` no-ops-then-throws on an already-complete repo, so both
      // are best-effort; we only pay the full fetch on this rare failure path.
      tryGit("fetch", "--no-write-fetch-head", "origin", "--unshallow"); // deepen the PR branch (the single-branch refspec)
      tryGit(
        "fetch",
        "--no-write-fetch-head",
        "origin",
        `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
        "--unshallow",
      ); // deepen base
      try {
        return threeDot();
      } catch (err2) {
        // Genuinely unrelated histories, or a base we couldn't fully fetch (e.g.
        // egress-blocked): fall back to the two-dot superset — still anchors the
        // PR's own lines — before demoting everything to the body.
        const msg2 = err2 instanceof Error ? err2.message : String(err2);
        try {
          return twoDot();
        } catch {
          return this.diffFailed(msg2);
        }
      }
    }
  }

  private diffFailed(msg: string): null {
    log.warn(
      "Could not compute commentable diff; demoting all findings to the body",
      { reason: msg },
    );
    return null;
  }

  /** Fetch the PR's diff from the GitHub API and parse it into per-file hunks —
   *  the fallback when there's no local checkout (k8s). GitHub's PR diff is the
   *  same merge-base…head diff the local three-dot path targets, so the anchor
   *  set is identical. Best-effort: any failure returns null and every finding
   *  demotes to the body (the review still posts). */
  /**
   * Why this run's review output cannot be trusted as this run's, or null.
   * With a local checkout, git answers: does the PR head (the dispatched SHA
   * and the checkout's HEAD both) track anything under `.lastlight/pr-review/`?
   * Without one (k8s), the PR's own diff answers: does it touch that dir?
   * When neither can say, the review is refused rather than guessed at.
   */
  private async committedReviewOutput(
    repoDir: string,
    localHeadSha: string | undefined,
    dispatchedHeadSha: string | undefined,
    prDiff: () => Promise<ApiDiff | null>,
  ): Promise<string | null> {
    const prefix = `${PR_REVIEW_REL}/`;
    const refuse = (paths: string[]): string =>
      `post-review: the pull request commits files under ${prefix} (${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", …" : ""}), ` +
      `the directory this run writes its review into — not posting a review that may not be this run's`;
    if (localHeadSha) {
      const tracked = new Set<string>();
      let answered = false;
      for (const sha of new Set([dispatchedHeadSha, localHeadSha].filter((x): x is string => !!x))) {
        try {
          const out = hostGit(repoDir, ["ls-tree", "-r", "--name-only", sha, "--", PR_REVIEW_REL], {
            stdio: ["ignore", "pipe", "ignore"],
          });
          answered = true;
          for (const line of out.split("\n")) if (line.trim()) tracked.add(line.trim());
        } catch {
          /* the dispatched SHA may not be in a shallow clone; HEAD still answers */
        }
      }
      if (answered) return tracked.size ? refuse([...tracked]) : null;
    }
    const diff = await prDiff();
    if (!diff) {
      return `post-review: could not read the pull request's file list to confirm ${prefix} holds only this run's output — not posting`;
    }
    // The parsed files carry only entries with a `+++` header; a binary file,
    // a pure rename or a mode-only change has none, so the raw headers are
    // read too, and any entry naming the directory on either side counts.
    const touched = [
      ...diff.files.map((f) => f.path).filter((p) => p.startsWith(prefix) || p === PR_REVIEW_REL),
      ...diffHeadersTouching(diff.raw, PR_REVIEW_REL),
    ];
    return touched.length ? refuse(touched) : null;
  }

  private async apiDiff(
    github: GitHubClient,
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<ApiDiff | null> {
    try {
      const raw = await github.getPullRequestDiff(owner, repo, prNumber);
      return { raw, files: parseDiffFiles(raw) };
    } catch (err) {
      return this.diffFailed(err instanceof Error ? err.message : String(err));
    }
  }
}

/** The PR's diff from the API: the raw text and its parsed `+++` entries. */
interface ApiDiff {
  raw: string;
  files: DiffFile[];
}

/**
 * The header lines of a unified diff (`diff --git`, `---` / `+++`,
 * `rename` / `copy from|to`, `Binary files … differ`) that name `rel` or a
 * path under it, on either side, quoted or not. Read conservatively: a header
 * is a match when the path appears in it at all, so an entry without a `+++`
 * line (deleted, binary, renamed, mode-only) is not missed.
 */
function diffHeadersTouching(raw: string, rel: string): string[] {
  const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = new RegExp(`(?:^|[\\s"])(?:[ab]/)?${escaped}(?:/|"|\\s|$)`);
  const headers = /^(?:diff --git |--- |\+\+\+ |rename from |rename to |copy from |copy to |Binary files )/;
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    if (headers.test(line) && names.test(line)) out.push(JSON.stringify(line.slice(0, 200)));
  }
  return out;
}

/**
 * The three halves of post-review as separate calls, for a durable run's
 * plan → publish → ledger steps (#435 slice 13a).
 */
export function reviewPoster(run: PostReviewRunScope): {
  plan(): Promise<ReviewPlan>;
  publish(plan: ReviewPostPlan, record?: ReviewRecorder): Promise<ReviewPublishResult>;
  ledger(ledger: ReviewLedger | null, hostRepoDir: string | undefined): Promise<void>;
} {
  const handler = new GitHubPostReviewHandler(run);
  return {
    plan: () => handler.plan(),
    publish: (plan, record) => publishReviewPost(plan, resolveReviewGitHubClient(run.config), record),
    ledger: (ledger, hostRepoDir) => recordReviewLedger(run, ledger, hostRepoDir),
  };
}

/**
 * The summary an INCOMPLETE findings document posts: its own summary (the
 * floor writes one saying the change was not assessed), then the reason, or
 * `undefined` for a complete document. A missing or empty summary still posts
 * as not-assessed — never as nothing.
 */
export function incompleteSummary(doc: ReviewFindingsDoc): string | undefined {
  if (!doc.incomplete) return undefined;
  const own = typeof doc.summary === "string" ? doc.summary.trim() : "";
  const summary = own || "This review did not complete, so the change was not assessed. This is not a clean review.";
  const reason = typeof doc.incomplete.reason === "string" ? doc.incomplete.reason.trim() : "";
  return reason && !summary.includes(reason) ? `${summary}\n\nWhy: ${reason}.` : summary;
}
