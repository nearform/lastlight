/**
 * The workflow engine's injected ports — the concrete couplings the app layer
 * supplies so the engine stays domain-agnostic (no imports of `../engine`,
 * `../state`, `../notify`, `../admin`, `../config`, GitHub, or a database
 * driver).
 *
 * The app's existing concrete types already satisfy these structurally (core's
 * durable services are thin delegations to the real functions).
 */

import type {
  ExecutorConfig,
  ExecutionResult,
  ExtensionStatusMap,
  GitSandboxAccess,
  SkillsStatus,
  CommandSpec,
} from "../core/types.js";
import type { ParsedVerdict } from "../core/verdict.js";

// ── Progress / notification vocabulary (was in src/notify/types.ts) ──────────
//
// StepStatus + ProgressStep are the engine's reporting vocabulary; the app's
// `src/notify/types.ts` re-exports them so its renderer/transport code keeps
// importing them from the same place.

/** Lifecycle state of a single checklist step. */
export type StepStatus =
  | "pending"
  | "running"
  | "done"
  | "blocked"
  | "awaiting"
  | "failed"
  | "skipped";

/** One row in the task list. `key` is stable; `label` is what humans see. */
export interface ProgressStep {
  key: string;
  label: string;
  status: StepStatus;
  /** Optional one-line context shown after the label (e.g. a link or status). */
  detail?: string;
}

// ── Engine result / outcome vocabulary ───────────────────────────────────────

export interface PhaseResult {
  phase: string;
  success: boolean;
  output: string;
  error?: string;
  /**
   * The executor's mapped stop reason, carried through from `ExecutionResult`
   * (`"success"` / `"error_quota"` / `"error_sandbox"` / …). Present for phases
   * that ran an agent or command; absent for synthesized results (skips,
   * dedup, unknown nodes). Lets consumers distinguish a deferral from a
   * failure — e.g. `logPhaseEnd` logs `error_quota` at `warn`, not `error`.
   */
  stopReason?: string;
  /**
   * A failed row its phase TOLERATED: a fan-out branch that failed while the
   * fan-out node succeeded (it gathers independent evidence, so one branch
   * lost does not lose the phase). The row keeps `success: false` so the
   * failure stays visible, but the scheduler does not count it against the
   * workflow — otherwise one investigator's provider blip marked a review run
   * `failed` after it posted, and a failed run leaves the head unassessed for
   * the review sweep to re-dispatch.
   */
  tolerated?: boolean;
  /**
   * The `model:` template that governed a fan-out BRANCH row
   * (`branch.model ?? phase.model`), so a consumer recording per-row models
   * (the evals scorecard) needs no copy of the branch list — a dynamic
   * fan-out's branches exist only in its run-time manifest.
   */
  modelTemplate?: string;
}

// ── AgentPort — the agent/sandbox seam ───────────────────────────────────────

export interface AgentRunOpts {
  taskId?: string;
  githubAccess?: GitSandboxAccess;
  /**
   * Called once the run's session id is known. `transcriptPath` is where its
   * transcript lives, relative to the embedder's sessions dir, when the agent
   * port writes one — the ledger stores it so a session resolves to its file
   * without a directory scan.
   */
  onSessionId?: (sessionId: string, transcriptPath?: string) => void;
  timeoutSeconds?: number;
  sandboxEnv?: Record<string, string>;
  writeSession?: boolean;
  /**
   * Aborted when the durable run is cancelled or the step times out (#435,
   * decision 24). An implementation should stop the agent session or kill the
   * command's process group when it fires. The YAML engine never sets it.
   */
  signal?: AbortSignal;
  /**
   * Called once the workspace is provisioned, before anything runs in it, with
   * the checkout's path as the harness sees it (#435: the durable runtime
   * rebuilds a lost workspace from its checkpoint here). A rejection fails the
   * call as a provision failure would. On `kubernetes` the path is in-pod and
   * not readable from the harness. `hostStateDir` is the workspace's
   * harness-only state dir (mounted into no sandbox; absent on kubernetes).
   * The YAML engine never sets it.
   */
  afterProvision?: (workspace: { hostAgentCwd: string; hostStateDir?: string; backend: string }) => Promise<void>;
}

/**
 * Replaces the direct `executeAgent` / `executeCommand` imports in the phase
 * executor. Signatures mirror `src/engine/agent-executor.ts`.
 */
export interface AgentPort {
  runAgent(prompt: string, config: ExecutorConfig, opts: AgentRunOpts): Promise<ExecutionResult>;
  runCommand(spec: CommandSpec, config: ExecutorConfig, opts: AgentRunOpts): Promise<ExecutionResult>;
}

// ── WorkflowStateStore — runs + dedup ledger ─────────────────────────────────
//
// The observed method surface of `StateDb`'s `runs` + `executions` sub-stores.
// `StateDb` already implements it (a future divergence surfaces via the
// `StateDb satisfies WorkflowStateStore` contract test). Domain types are
// re-declared here (structural subsets of the real ones) so the engine never
// type-depends on `../state`.

export interface PhaseHistoryEntry {
  phase: string;
  timestamp: string;
  success: boolean;
  summary?: string;
}

/** A non-agent phase marker folded into an atomic lifecycle op. */
export interface PhaseMarker {
  phase: string;
  summary?: string;
}

/** The subset of a workflow run the engine reads. */
export interface WorkflowRunView {
  status: "queued" | "running" | "paused" | "succeeded" | "failed" | "cancelled";
  scratch?: Record<string, unknown>;
}

/** The approval row the engine asks the store to create when pausing. */
export interface NewApproval {
  id: string;
  workflowRunId: string;
  gate: string;
  summary: string;
  kind: "approve" | "reply";
  artifact?: string;
  requestedBy?: string;
  createdAt: string;
}

/** The row the engine records when a phase starts. */
export interface NewExecution {
  id: string;
  triggerType: "webhook" | "cron" | "chat" | "api";
  triggerId: string;
  skill: string;
  /**
   * GitHub org/user that owns {@link repo}. Both come straight off
   * {@link GitSandboxAccess}, which already carries them separately.
   */
  owner?: string;
  /**
   * The BARE repo name — a single path-safe segment, NOT `owner/repo`. The two
   * travel as a pair everywhere the engine touches a repository, so an embedder
   * can hand them to Octokit without splitting anything (lastlight-core stores
   * them as two columns for the same reason).
   */
  repo?: string;
  issueNumber?: number;
  startedAt: string;
  workflowRunId?: string;
  /** The model the phase runs on, as resolved before it starts. */
  model?: string;
}

/** The fields the engine records when a phase finishes. */
export interface ExecutionFinish {
  success: boolean;
  error?: string;
  turns?: number;
  durationMs?: number;
  sessionId?: string;
  costUsd?: number;
  inputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  outputTokens?: number;
  apiDurationMs?: number;
  stopReason?: string;
  cpuSeconds?: number;
  peakMemoryBytes?: number;
  memoryLimitBytes?: number;
  /**
   * Handed over as OBJECTS, not JSON text: the embedder's columns are real
   * JSON columns, so it owns the serialization. Stringifying here would
   * double-encode and fail silently on read.
   */
  extensionStatus?: ExtensionStatusMap;
  skillsStatus?: SkillsStatus;
}

export interface FinishOpts {
  error?: string;
  terminalMarker?: PhaseMarker;
}

export interface RunStore {
  getRun(id: string): Promise<WorkflowRunView | null>;
  appendPhase(id: string, phase: string, entry: PhaseHistoryEntry): Promise<void>;
  /**
   * Flip the run terminal; returns whether it flipped. A no-op on a run that
   * already finished (`succeeded` / `failed` / `cancelled`: a finish happens
   * once, so two callers seeing one run end post its closing messages once)
   * and for `succeeded` on a `paused` one.
   */
  finishRun(id: string, status: "succeeded" | "failed" | "cancelled", opts?: FinishOpts): Promise<boolean>;
  mergeScratch(id: string, patch: Record<string, unknown>): Promise<void>;
  pauseForApproval(runId: string, approval: NewApproval, marker: PhaseMarker, scratchPatch?: Record<string, unknown>): Promise<void>;
}

export interface ExecutionLedger {
  shouldRunPhase(dedupKey: string, triggerId: string, workflowRunId?: string): Promise<"run" | "running" | "done">;
  markStaleAsFailed(dedupKey: string, triggerId: string, workflowRunId?: string): Promise<number>;
  markLatestAsFailed(dedupKey: string, triggerId: string, reason: string, workflowRunId?: string): Promise<number>;
  recordStart(row: NewExecution): Promise<void>;
  recordFinish(id: string, result: ExecutionFinish): Promise<void>;
  /** `transcriptPath` — see {@link AgentRunOpts.onSessionId}. */
  recordSessionId(id: string, sessionId: string, transcriptPath?: string): Promise<void>;
  recordOutputText(id: string, text: string): Promise<void>;
  /** `repo` is the BARE name and `owner` its account — see {@link NewExecution}. */
  recordSkippedPhase(dedupKey: string, triggerId: string, workflowRunId?: string, repo?: string, owner?: string): Promise<void>;
  getPhaseOutput(dedupKey: string, triggerId: string, workflowRunId?: string): Promise<string | null>;
  getExecutionOutput(id: string): Promise<string | null>;
}

/**
 * The state store the engine drives.
 *
 * Every method is `Promise`-returning. This package is published but consumed
 * only inside this repo, so when lastlight-core's state layer moved to an async
 * driver we took the clean break rather than carrying an
 * `Awaitable<T> = T | Promise<T>` compatibility shim — which would have made
 * every engine call site defensively awaitable forever to serve no real
 * external consumer.
 */
export interface WorkflowStateStore {
  runs: RunStore;
  executions: ExecutionLedger;
}

// ── AssetLoader — prompts + skills ───────────────────────────────────────────

export interface AssetLoader {
  loadPromptTemplate(relativePath: string): string;
  resolveSkillPaths(names: readonly string[]): string[];
  /**
   * A shell script's bytes by logical name (`build/guardrails-gate.sh`,
   * resolved under `workflows/scripts/`), operator layers only: a repo's
   * `.lastlight/` may never supply one. Optional: only durable `ctx.bash`
   * script steps read it.
   */
  loadScript?(logicalName: string): string;
}

// ── LoggerPort — structured JSON logging ──────────────────────────────────────
//
// The engine's structured logging seam. The app owns the pino logger, so the
// engine takes an injected logger port instead of importing a concrete logger.
// The default adapter wraps the real logger; the test/no-op impl is silent.

export interface LoggerPort {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  fatal(msg: string, fields?: Record<string, unknown>): void;
  child(component: string): LoggerPort;
}

export const noopLogger: LoggerPort = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() {
    return noopLogger;
  },
};

/**
 * Reads the reviewer's authoritative verdict from its on-disk artifact
 * (`reviewer-verdict.md`, in the server-mode build-asset store or the committed
 * host checkout) when the stdout `VERDICT:` marker is missing. App-coupled
 * (filesystem + build-asset store), so it's injected. Absent ⇒ the reviewer
 * loop's file-fallback recovery simply no-ops (the "no recoverable verdict"
 * path), which is safe.
 */
export interface VerdictArtifactReader {
  /**
   * The verdict the file carries, or undefined. `text` is the file's raw
   * text: the step reads the file before the turn as well, and recovers a
   * verdict only from a file the turn changed, never one left by an earlier
   * attempt or cycle (#655).
   */
  read(input: { config: ExecutorConfig; repo: string; issueDir: string; taskId: string }): (ParsedVerdict & { text?: string }) | undefined;
}
