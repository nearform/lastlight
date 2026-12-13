import { randomUUID } from "node:crypto";
import type {
  ExecutorConfig,
  ExecutionResult,
  GitSandboxAccess,
  CommandSpec,
} from "./types.js";
import { OPENINFERENCE_CHAIN, OPENINFERENCE_SPAN_KIND } from "./types.js";
import type { AgentWorkflowDefinition, PhaseDefinition } from "./schema.js";
import { phaseSkillNames } from "./schema.js";
import { renderTemplate, type TemplateContext } from "./templates.js";
import { resolveTemplatedNumber } from "./templated-number.js";
import { resolveCommandPolicy } from "./command-policy.js";
import { evalUntilExpression } from "./loop-eval.js";
import { parseReviewerVerdict } from "./verdict.js";
import { PhaseRef } from "./phase-ref.js";
import type { DagNode } from "./dag.js";
import type {
  AgentPort,
  AssetLoader,
  EnginePorts,
  LivenessPort,
  LoggerPort,
  ObservabilityPort,
  PhaseOutcome,
  PhaseReporter,
  PhaseResolver,
  PhaseResult,
  WorkflowStateStore,
} from "../ports/ports.js";
import { noopLogger } from "../ports/ports.js";

// Re-export the collaborator/result port types so existing importers of the
// old `./phase-executor.js` path (runner, tests) keep resolving them here.
export type {
  PhaseReporter,
  PhaseResolver,
  PhaseOutcome,
  PhaseResult,
  ReportStepOpts,
} from "../ports/ports.js";

/**
 * The single per-phase executor. Constructed once per workflow run, it owns
 * every per-phase body — context / standard agent / reviewer-loop /
 * generic-loop — behind one `execute(node, outputs)` entry point. The
 * scheduler (`core/scheduler.ts`) owns the DAG, the `phases[]`/`outputs{}`
 * accumulation, and the in-memory node status; `execute` reads the current
 * outputs and returns its delta.
 *
 * Dependencies are grouped into cohesive collaborators:
 *   - {@link PhaseRunContext}  run-scoped immutable data
 *   - {@link PhaseReporter}    progress / notification surface
 *   - {@link PhaseResolver}    model / variant / prompt / gate resolution
 *   - {@link EnginePorts}      injected agent / asset / liveness / telemetry
 *                              seams + app-registered phase-type handlers
 *
 * This makes the executor unit-testable with fakes and keeps the engine
 * domain-agnostic (no imports of `../engine`, `../state`, `../config`, …).
 */

// ── Collaborators ────────────────────────────────────────────────────────────

/** Run-scoped immutable data shared by every phase execution. */
export interface PhaseRunContext {
  definition: AgentWorkflowDefinition;
  ctx: TemplateContext;
  config: ExecutorConfig;
  /** Single workspace shared by every phase + loop iteration of the run. */
  taskId: string;
  triggerId: string;
  githubAccess: GitSandboxAccess;
  /** Mutable scratch bag (generic-loop resume state). */
  scratch: Record<string, unknown>;
  /** Runs + dedup-ledger store (omitted ⇒ inert gates + no ledger resume). */
  store?: WorkflowStateStore;
  workflowId?: string;
  /** Bot identity (was `getBotName()`), used in the generic-loop gate prompt. */
  botName: string;
}

// ── Module-level helpers (moved here from runner.ts) ─────────────────────────

/**
 * Reject shell commands containing mustache template markers to prevent
 * accidental template injection into until_bash values.
 *
 * Exported so app-registered {@link PhaseTypeHandler}s that run their own gates
 * (the `fanout` handler's per-branch `until_bash`) enforce the identical rule
 * rather than a second copy of it that drifts.
 */
export function validateShellCommand(cmd: string): void {
  if (cmd.includes("{{")) {
    throw new Error(`until_bash command rejected: contains template marker '{{'. Render templates before passing to shell.`);
  }
}

/**
 * Forward upstream phase outputs to a `bash`/`script` command as env vars
 * (`LL_OUT_<PHASE>`), so a script can read them via `process.env` / `os.environ`
 * without any shell-injection risk. Only simple single-line, reasonably-sized
 * string outputs are forwarded; larger / multi-line outputs are still reachable
 * via `{{phaseOutputs.<name>.output}}` template substitution in the command.
 */
function upstreamOutputsEnv(outputs: Readonly<Record<string, unknown>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(outputs)) {
    if (typeof v !== "string" || v.length === 0 || v.length > 4096) continue;
    if (/[\n\r]/.test(v)) continue;
    const key = `LL_OUT_${k.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`;
    if (/^LL_OUT_[A-Z0-9_]+$/.test(key)) env[key] = v;
  }
  return env;
}

/**
 * Build the agent prompt for a phase, handling both `prompt:` (template file)
 * and `skill:`/`skills:` (skill references) phase definitions.
 */
export function buildPhasePrompt(
  phase: PhaseDefinition,
  ctx: TemplateContext,
  assets: AssetLoader,
  extraCtx?: Partial<TemplateContext>,
): string {
  const fullCtx = extraCtx ? { ...ctx, ...extraCtx } : ctx;

  if (phase.prompt) {
    const template = assets.loadPromptTemplate(phase.prompt);
    return renderTemplate(template, fullCtx);
  }

  const skills = phaseSkillNames(phase);
  if (skills.length) {
    const [primary, ...rest] = skills;
    const contextLines = Object.entries(fullCtx)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`)
      .join("\n");
    const others = rest.length
      ? `Other skills available if you need them: ${rest.join(", ")}.`
      : "";
    return [
      `Use the **${primary}** skill to handle this request.`,
      others,
      "",
      "Context:",
      contextLines,
    ]
      .filter((line) => line !== "")
      .join("\n");
  }

  throw new Error(`Phase "${phase.name}" has neither prompt: nor skills: — cannot build prompt`);
}

/**
 * Overlay per-phase executor config fields (`unrestricted_egress`,
 * `web_search`, `sandbox_image`, `command_policy`, resolved skill paths) onto
 * the run-level config.
 */
export function phaseConfigFor(
  config: ExecutorConfig,
  phase: PhaseDefinition,
  assets: AssetLoader,
  /** Resolves a templated `command_policy` mode; required only when one is templated. */
  ctx?: TemplateContext,
  log: LoggerPort = noopLogger,
): ExecutorConfig {
  const skills = phaseSkillNames(phase);
  const skillPaths = skills.length ? assets.resolveSkillPaths(skills) : undefined;

  if (
    phase.unrestricted_egress === undefined &&
    phase.web_search === undefined &&
    phase.sandbox_image === undefined &&
    phase.command_policy === undefined &&
    !skillPaths
  ) {
    return config;
  }
  const next: ExecutorConfig = { ...config };
  if (phase.command_policy !== undefined) {
    next.commandPolicy = resolveCommandPolicy(phase.command_policy, ctx, `${phase.name}.command_policy`, log);
  }
  if (phase.unrestricted_egress !== undefined) {
    next.unrestrictedEgress = phase.unrestricted_egress;
  }
  if (phase.web_search !== undefined) {
    next.webSearch = phase.web_search;
  }
  if (phase.sandbox_image !== undefined) {
    next.sandboxImage = phase.sandbox_image;
  }
  if (skillPaths) {
    next.skillPaths = skillPaths;
  }
  return next;
}

/** Check if an error was caused by manual termination (OOM/cancel/kill). */
export function isTerminated(error?: string): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  return (
    lower.includes("terminated") ||
    lower.includes("killed") ||
    lower.includes("exit undefined") ||
    (lower.includes("container") && lower.includes("not running"))
  );
}

/**
 * Classify an execution outcome as *soft* — a clean exit that produced no
 * usable output — versus *hard* (a real crash). Generic and phase-agnostic:
 * it reads only the result fields, with no notion of reviewer/socratic. Both
 * the reviewer loop and the generic loop consume it so their recovery logic
 * stays in lockstep. A soft outcome is recoverable (retry / trust an on-disk
 * artifact / advance); a hard one — terminated, fatal, tool error, non-zero
 * exit — is not. See `mapStopReason` in the executors for the stop-reason
 * vocabulary this keys off (`unknown` / `error_truncated` are the soft ones).
 */
export function isSoftOutcome(
  r: Pick<ExecutionResult, "success" | "error" | "stopReason">,
): boolean {
  if (r.success) return true;
  if (isTerminated(r.error)) return false;
  return r.stopReason === "unknown" || r.stopReason === "error_truncated";
}

function pickResult(r: ExecutionResult): Pick<ExecutionResult, "success" | "output" | "error" | "stopReason"> {
  return { success: r.success, output: r.output, error: r.error, stopReason: r.stopReason };
}

function issueNumberFromTrigger(triggerId: string): number | undefined {
  const m = triggerId.match(/#(\d+)$/);
  return m ? Number(m[1]) : undefined;
}

/**
 * The seams the dedup ledger needs: the runs+executions store, the agent
 * runtime, container liveness, and telemetry. Threaded from the
 * {@link PhaseExecutor}'s injected {@link EnginePorts}.
 *
 * `agent` is optional because {@link runLedgeredPhase} never calls it — the
 * caller's `run` callback does the work. It is required by {@link runPhase} /
 * {@link runCommandPhase}, which dispatch through it.
 */
export interface LedgerDeps {
  store?: WorkflowStateStore;
  agent?: AgentPort;
  liveness: LivenessPort;
  observability: ObservabilityPort;
  logger?: LoggerPort;
}

/** {@link LedgerDeps} for the two entry points that DO dispatch through the port. */
interface AgentLedgerDeps extends LedgerDeps {
  agent: AgentPort;
}

/** Check if a sandbox container is actually running for a given taskId prefix. */
async function isContainerAlive(liveness: LivenessPort, taskId: string): Promise<boolean> {
  try {
    return await liveness.isPhaseContainerAlive(taskId);
  } catch {
    return false;
  }
}

/**
 * The `owner/repo` a TELEMETRY consumer expects to filter traces by.
 *
 * The engine carries the pair separately everywhere else — that is the storage
 * and Octokit shape (see {@link NewExecution}) — and a span attribute is the
 * one place a whole repository name is more useful than either half. This
 * package depends only on `zod` and may never reach `lastlight-shared` or
 * `lastlight-core`, so it cannot import that repo's `state/repo-ref.ts`; the
 * rule is small enough to restate, and the pair is right here on the row.
 */
export function telemetryRepo(access: GitSandboxAccess | undefined): string | undefined {
  if (!access?.repo) return undefined;
  return access.owner ? `${access.owner}/${access.repo}` : access.repo;
}

export type RunPhaseResult =
  | { result: ExecutionResult; executionId: string; skipped: false }
  | { result: ExecutionResult; skipped: false }
  | { skipped: true; reason: "running" | "done" };

/**
 * Run a single agent phase with DB-tracked deduplication. Moved verbatim from
 * runner.ts — the dedup ledger (`shouldRunPhase`) is the single source of
 * truth for resume, so re-running from the top skips completed phases here.
 */
/**
 * The DB-tracked dedup ledger shared by agent phases ({@link runPhase}) and
 * deterministic command phases ({@link runCommandPhase}). The `run` callback
 * does the actual work and receives a session-id sink so the executions row can
 * be linked to its session jsonl mid-run. `shouldRunPhase` is the single source
 * of truth for resume — re-running from the top skips completed phases here.
 *
 * **Exported** so an app-registered {@link PhaseTypeHandler} can put its own
 * units of work on the same ledger. That is what a `type: fanout` phase needs:
 * it bypasses {@link AgentPort} (it drives one already-provisioned sandbox
 * directly) but each of its branches must still get an `executions` row, or the
 * fan-out silently loses resume, dedup and per-branch cost attribution — the
 * exact price WP5 warned an in-agent fan-out would pay
 * (`docs/plans/deterministic-pr-levers.md` §"Parked: parallel phases (WP5)").
 */
export async function runLedgeredPhase(
  attrs: Record<string, unknown>,
  meta: {
    dedupKey: string;
    phaseName: string;
    taskId: string;
    triggerId: string;
    /** BARE repo name + its account — the pair, never a qualified string. */
    repo?: string;
    owner?: string;
    workflowRunId?: string;
    /** The model the phase runs on — recorded on the ledger row. */
    model?: string;
  },
  deps: LedgerDeps,
  run: (onSessionId: (sessionId: string, transcriptPath?: string) => void) => Promise<ExecutionResult>,
): Promise<RunPhaseResult> {
  const { dedupKey, phaseName, taskId, triggerId, repo, owner, workflowRunId, model } = meta;
  const { store: db, liveness, observability } = deps;
  const log = deps.logger ?? noopLogger;
  return observability.withSpan("lastlight.workflow.phase", attrs, async (span) => {
    if (db) {
      const status = await db.executions.shouldRunPhase(dedupKey, triggerId, workflowRunId);

      if (status === "running") {
        const alive = await isContainerAlive(liveness, taskId);
        if (alive) {
          log.debug("phase already running", { phase: phaseName });
          span?.addEvent("lastlight.workflow.phase.skipped", { reason: "running" });
          return { skipped: true, reason: "running" };
        }
        log.warn("phase container is dead", { phase: phaseName });
        await db.executions.markStaleAsFailed(dedupKey, triggerId, workflowRunId);
      } else if (status === "done") {
        log.debug("phase already completed", { phase: phaseName });
        span?.addEvent("lastlight.workflow.phase.skipped", { reason: "done" });
        return { skipped: true, reason: "done" };
      }

      const executionId = randomUUID();
      await db.executions.recordStart({
        id: executionId,
        triggerType: "webhook",
        triggerId,
        skill: dedupKey,
        owner,
        repo,
        issueNumber: issueNumberFromTrigger(triggerId),
        startedAt: new Date().toISOString(),
        workflowRunId,
        ...(model ? { model } : {}),
      });

      try {
        const result = await run((sessionId, transcriptPath) => {
          // Deliberate fire-and-forget: this callback is invoked mid-stream
          // from a synchronous context that threads through the whole executor
          // stack, so it cannot be awaited. Best-effort by design — the id is
          // re-recorded when the phase finishes. Note the handler had to move
          // from `catch` to `.catch`: the write is a promise now, so a
          // surrounding try/catch would no longer see its rejection.
          void db.executions.recordSessionId(executionId, sessionId, transcriptPath).catch((err: unknown) => {
            log.warn("failed to persist session id mid-run", { phase: phaseName, err });
          });
        });

        await db.executions.recordFinish(executionId, {
          success: result.success,
          error: result.error,
          turns: result.turns,
          durationMs: result.durationMs,
          sessionId: result.sessionId,
          costUsd: result.costUsd,
          inputTokens: result.inputTokens,
          cacheCreationInputTokens: result.cacheCreationInputTokens,
          cacheReadInputTokens: result.cacheReadInputTokens,
          outputTokens: result.outputTokens,
          apiDurationMs: result.apiDurationMs,
          stopReason: result.stopReason,
          cpuSeconds: result.cpuSeconds,
          peakMemoryBytes: result.peakMemoryBytes,
          memoryLimitBytes: result.memoryLimitBytes,
          extensionStatus: result.extensions,
          skillsStatus: result.skills,
        });
        span?.setAttributes({
          success: result.success,
          stop_reason: result.stopReason ?? "unknown",
          ...(result.cpuSeconds !== undefined ? { "sandbox.cpu_seconds": result.cpuSeconds } : {}),
          ...(result.peakMemoryBytes !== undefined ? { "sandbox.peak_memory_bytes": result.peakMemoryBytes } : {}),
        });
        observability.recordExecutionMetrics("phase", { ...attrs, success: result.success, stop_reason: result.stopReason, durationMs: result.durationMs, costUsd: result.costUsd, inputTokens: result.inputTokens, outputTokens: result.outputTokens });
        return { result, executionId, skipped: false };
      } catch (err) {
        observability.recordError("phase", err, attrs);
        // `run(...)` threw before it could `recordFinish` — e.g. provisioning
        // (prePopulateWorkspace) failed before the agent even started. Without
        // this the `executions` row stays `started` forever (renders `…` in the
        // CLI/dashboard instead of `✗`). The success path already finished the
        // row and returned, so this only fires on a genuine throw — no
        // double-finish.
        await db.executions.recordFinish(executionId, {
          success: false,
          error: err instanceof Error ? err.message : String(err),
          stopReason: "error_fatal",
        });
        throw err;
      }
    }

    const result = await run(() => {});
    observability.recordExecutionMetrics("phase", { ...attrs, success: result.success, stop_reason: result.stopReason, durationMs: result.durationMs, costUsd: result.costUsd, inputTokens: result.inputTokens, outputTokens: result.outputTokens });
    return { result, skipped: false };
  });
}

/**
 * Run a single agent phase with DB-tracked deduplication. The dedup ledger
 * (`shouldRunPhase`) is the single source of truth for resume, so re-running
 * from the top skips completed phases here.
 */
export async function runPhase(
  workflowName: string,
  phaseName: string,
  taskId: string,
  triggerId: string,
  prompt: string,
  config: ExecutorConfig,
  deps: AgentLedgerDeps,
  modelOverride?: string,
  workflowRunId?: string,
  githubAccess?: GitSandboxAccess,
  variantOverride?: string,
  /**
   * The agent run's kill budget (seconds), forwarded to `AgentPort.runAgent` as
   * `opts.timeoutSeconds`. Absent ⇒ the backend's configured agent limit.
   */
  timeoutSeconds?: number,
): Promise<RunPhaseResult> {
  const dedupKey = `${workflowName}:${phaseName}`;
  const attrs = {
    "workflow.name": workflowName,
    "phase.name": phaseName,
    "workflow.run_id": workflowRunId,
    "trigger.id": triggerId,
    "task.id": taskId,
    repo: telemetryRepo(githubAccess),
    "issue.number": issueNumberFromTrigger(triggerId),
    "sandbox.backend": config.sandbox,
    model: modelOverride || config.model,
    [OPENINFERENCE_SPAN_KIND]: OPENINFERENCE_CHAIN,
  };
  const baseConfig = modelOverride ? { ...config, model: modelOverride } : config;
  const phaseConfigBase = variantOverride ? { ...baseConfig, variant: variantOverride } : baseConfig;
  const phaseConfig: ExecutorConfig = {
    ...phaseConfigBase,
    telemetry: { workflowName, phaseName, triggerId, workflowRunId },
  };
  const model = modelOverride || config.model || undefined;
  return runLedgeredPhase(attrs, { dedupKey, phaseName, taskId, triggerId, repo: githubAccess?.repo, owner: githubAccess?.owner, workflowRunId, model }, deps, (onSessionId) =>
    deps.agent.runAgent(prompt, phaseConfig, {
      taskId,
      githubAccess,
      onSessionId,
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    }),
  );
}

/**
 * Run a single deterministic `bash`/`script` phase, sharing the agent phase's
 * dedup ledger + executions row so it appears (and dedups on resume) exactly
 * like an agent phase — just with `turns: 0` and no model cost.
 */
export async function runCommandPhase(
  workflowName: string,
  phaseName: string,
  taskId: string,
  triggerId: string,
  spec: CommandSpec,
  config: ExecutorConfig,
  deps: AgentLedgerDeps,
  workflowRunId?: string,
  githubAccess?: GitSandboxAccess,
  timeoutSeconds?: number,
  sandboxEnv?: Record<string, string>,
): Promise<RunPhaseResult> {
  const dedupKey = `${workflowName}:${phaseName}`;
  const attrs = {
    "workflow.name": workflowName,
    "phase.name": phaseName,
    "workflow.run_id": workflowRunId,
    "trigger.id": triggerId,
    "task.id": taskId,
    repo: telemetryRepo(githubAccess),
    "issue.number": issueNumberFromTrigger(triggerId),
    "sandbox.backend": config.sandbox,
    model: spec.kind,
    [OPENINFERENCE_SPAN_KIND]: OPENINFERENCE_CHAIN,
  };
  const phaseConfig: ExecutorConfig = { ...config, telemetry: { workflowName, phaseName, triggerId, workflowRunId } };
  return runLedgeredPhase(attrs, { dedupKey, phaseName, taskId, triggerId, repo: githubAccess?.repo, owner: githubAccess?.owner, workflowRunId }, deps, (onSessionId) =>
    deps.agent.runCommand(spec, phaseConfig, { taskId, githubAccess, onSessionId, timeoutSeconds, sandboxEnv }),
  );
}

// ── PhaseExecutor ────────────────────────────────────────────────────────────

const MAX_PREV_OUTPUT_BYTES = 10 * 1024; // cap accumulated generic-loop output at 10KB
const MAX_UNTIL_OUTPUT_BYTES = 8 * 1024; // cap the until_bash gate's recorded stdout at 8KB
/** Run-context key an `until_bash` check falls back to when its phase sets no `timeout_seconds`. */
export const UNTIL_BASH_TIMEOUT_KEY = "timeouts.untilBashSeconds";

export class PhaseExecutor {
  constructor(
    private readonly run: PhaseRunContext,
    private readonly reporter: PhaseReporter,
    private readonly resolver: PhaseResolver,
    private readonly ports: EnginePorts,
  ) {}

  /** The dedup-ledger seams, bundled from the injected ports + run store. */
  private get ledgerDeps(): AgentLedgerDeps {
    return {
      store: this.run.store,
      agent: this.ports.agent,
      liveness: this.ports.liveness,
      observability: this.ports.observability,
      logger: this.ports.logger,
    };
  }

  /**
   * Execute one DAG node and return its delta. The scheduler accumulates
   * `results` into `phases[]`, merges `outputVars` into the shared outputs
   * map, and maps `status`/`paused`/`aborted` onto node state + run control.
   */
  async execute(
    node: DagNode,
    outputs: Readonly<Record<string, unknown>>,
  ): Promise<PhaseOutcome> {
    const log = this.ports.logger ?? noopLogger;
    const phase = this.run.definition.phases.find((p) => p.name === node.name);
    if (!phase) {
      // Unknown node — shouldn't happen; treat as a no-op success.
      return { results: [{ phase: node.name, success: true, output: "" }], status: "succeeded" };
    }

    const phaseType = phase.type ?? "agent";
    if (phaseType === "context") return this.runContext(phase);
    if (phaseType === "bash" || phaseType === "script") return this.runCommandBody(phase, outputs);

    // Non-generic phase types (e.g. `post-review`) are dispatched to
    // app-registered handlers — the engine owns only the generic kinds.
    const handler = this.ports.handlers?.get(phaseType);
    if (handler) return handler.execute(phase, node, outputs);

    if (!phase.prompt && phaseSkillNames(phase).length === 0) {
      log.warn("agent phase has neither prompt nor skills — skipping", { phase: phase.name });
      return { results: [], status: "succeeded" };
    }

    if (phase.loop) return this.runReviewerLoop(phase, outputs);
    if (phase.generic_loop) return this.runGenericLoop(phase, outputs);
    return this.runStandard(phase, outputs);
  }

  // ── Per-phase bodies ───────────────────────────────────────────────────────

  private async runContext(phase: PhaseDefinition): Promise<PhaseOutcome> {
    await this.reporter.onStart(phase.name);
    const result: PhaseResult = { phase: phase.name, success: true, output: "Context assembled" };
    // Persist a phase_history entry so the dashboard marks context phases done.
    await this.reporter.persistPhase(phase.name, "Context assembled");
    await this.reporter.onEnd(phase.name, result);
    return { results: [result], status: "succeeded" };
  }


  /** Resolve model + variant for a phase/task, honouring YAML templates first. */
  private resolveModelVariant(
    template: string | undefined,
    variantTemplate: string | undefined,
    taskName: string,
    fallbackTask?: string,
  ): { model?: string; variant?: string } {
    const ctx = this.run.ctx;
    const modelRaw = template ? renderTemplate(template, ctx) : undefined;
    const model = modelRaw || this.resolver.modelFor(taskName)
      || (fallbackTask ? this.resolver.modelFor(fallbackTask) : undefined);
    const variantRaw = variantTemplate ? renderTemplate(variantTemplate, ctx) : undefined;
    const variant = variantRaw || this.resolver.variantFor(taskName)
      || (fallbackTask ? this.resolver.variantFor(fallbackTask) : undefined);
    return { model, variant };
  }

  /** The app's extra prompt context for a phase on `model` (else the run's default model). */
  private promptContextFor(model: string | undefined): Partial<TemplateContext> {
    return this.ports.promptContextFor?.(model || this.run.config?.model) ?? {};
  }

  private async runPhaseCall(
    label: string,
    prompt: string,
    phase: PhaseDefinition,
    model?: string,
    variant?: string,
  ): Promise<RunPhaseResult> {
    const { definition, config, workflowId, githubAccess, taskId, triggerId } = this.run;
    return runPhase(
      definition.name,
      label,
      taskId,
      triggerId,
      prompt,
      phaseConfigFor(config, phase, this.ports.assets, this.run.ctx, this.ports.logger),
      this.ledgerDeps,
      model,
      workflowId,
      githubAccess,
      variant,
      this.agentTimeoutSeconds(phase),
    );
  }

  /**
   * The agent run's kill budget for a standard or reviewer-loop phase:
   * `timeout_seconds`, resolved against the run context.
   *
   * NOT for a `generic_loop` phase — there `timeout_seconds` has always been the
   * `until_bash` gate's budget (pr-fix sets it to `fix.gateTimeoutSeconds`),
   * and reusing it as the agent's limit would kill a fix iteration at the gate
   * budget. Those phases keep the backend's agent limit.
   */
  private agentTimeoutSeconds(phase: PhaseDefinition): number | undefined {
    if (phase.generic_loop) return undefined;
    return this.phaseTimeoutSeconds(phase);
  }

  private async runStandard(
    phase: PhaseDefinition,
    outputs: Readonly<Record<string, unknown>>,
  ): Promise<PhaseOutcome> {
    const phaseName = phase.name;
    await this.reporter.onStart(phaseName);
    await this.reporter.step(phaseName, "running", phase.messages?.on_start);

    const { model, variant } = this.resolveModelVariant(phase.model, phase.variant, phaseName);
    const prompt = buildPhasePrompt(phase, this.run.ctx, this.ports.assets, {
      ...this.promptContextFor(model),
      phaseOutputs: outputs,
    });

    const pr = await this.runPhaseCall(phaseName, prompt, phase, model, variant);

    if (pr.skipped) {
      if (pr.reason === "running") {
        await this.reporter.message(phase.messages?.on_skipped_done);
        return { results: [], status: "failed", aborted: true };
      }
      const result: PhaseResult = { phase: phaseName, success: true, output: "Already completed" };
      await this.reporter.persistPhase(phaseName, "Already completed (deduplicated)");
      await this.reporter.onEnd(phaseName, result);
      await this.reporter.step(phaseName, "done", phase.messages?.on_skipped_done);
      return { results: [result], status: "succeeded" };
    }

    const result: PhaseResult = { phase: phaseName, ...pickResult(pr.result) };
    await this.reporter.onEnd(phaseName, result);

    const rawOutput = pr.result.output ?? "";
    const outputVars: Record<string, unknown> = { [phaseName]: rawOutput };
    if (phase.output_var) outputVars[phase.output_var] = rawOutput;

    if (!pr.result.success) {
      if (!isTerminated(pr.result.error)) {
        await this.reporter.step(phaseName, "failed", phase.messages?.on_failure);
      }
      await this.reporter.failWorkflow(pr.result.error);
      return { results: [result], status: "failed", outputVars };
    }

    // on_output rules (BLOCKED / requires_marker).
    const onOutputFail = await this.applyOnOutput(phase, pr.result.output ?? "", outputVars);
    if (onOutputFail) return onOutputFail;

    // Approval gate.
    if (phase.approval_gate && this.resolver.gateEnabled(phase.approval_gate) && this.run.store && this.run.workflowId) {
      await this.pauseForApproval(
        phaseName,
        phase.approval_gate,
        `${phaseName} complete — awaiting ${phase.approval_gate} approval.`,
        "approve",
        phase.approval_gate_message,
        { gateKey: phase.approval_gate },
        undefined,
        phase.approval_artifact,
      );
      return { results: [result], status: "succeeded", paused: true, outputVars };
    }

    await this.reporter.persistPhase(phaseName);
    // Make THIS phase's own output available to its on_success message. The
    // scheduler only merges `outputVars` into the shared outputs map after
    // execute() returns, so without this a phase referencing its own output
    // (e.g. answer's `on_success: "{{answerResult}}"`, explore's publishResult)
    // would render empty. Merge the just-produced vars into the render context.
    await this.reporter.step(phaseName, "done", phase.messages?.on_success, {
      phaseOutputs: { ...outputs, ...outputVars },
    });
    return { results: [result], status: "succeeded", outputVars };
  }

  /**
   * Body for `type: bash` / `type: script` phases. Runs a deterministic command
   * in the sandbox (no LLM), then mirrors the agent-phase lifecycle: report
   * progress, expose stdout downstream via `output_var` →
   * `{{phaseOutputs.<name>.output}}`, fail the workflow on a non-zero exit, and
   * honour an optional `approval_gate`.
   */
  private async runCommandBody(
    phase: PhaseDefinition,
    outputs: Readonly<Record<string, unknown>>,
  ): Promise<PhaseOutcome> {
    const phaseName = phase.name;
    await this.reporter.onStart(phaseName);
    await this.reporter.step(phaseName, "running", phase.messages?.on_start);

    const spec = this.buildCommandSpec(phase, outputs);
    const sandboxEnv = upstreamOutputsEnv(outputs);
    const pr = await this.runCommandPhaseCall(phaseName, phase, spec, sandboxEnv);

    if (pr.skipped) {
      if (pr.reason === "running") {
        await this.reporter.message(phase.messages?.on_skipped_done);
        return { results: [], status: "failed", aborted: true };
      }
      const result: PhaseResult = { phase: phaseName, success: true, output: "Already completed" };
      await this.reporter.persistPhase(phaseName, "Already completed (deduplicated)");
      await this.reporter.onEnd(phaseName, result);
      await this.reporter.step(phaseName, "done", phase.messages?.on_skipped_done);
      return { results: [result], status: "succeeded" };
    }

    const result: PhaseResult = { phase: phaseName, ...pickResult(pr.result) };
    await this.reporter.onEnd(phaseName, result);

    const rawOutput = pr.result.output ?? "";
    const outputVars: Record<string, unknown> = { [phaseName]: rawOutput };
    if (phase.output_var) outputVars[phase.output_var] = rawOutput;

    if (!pr.result.success) {
      if (!isTerminated(pr.result.error)) {
        await this.reporter.step(phaseName, "failed", phase.messages?.on_failure);
      }
      await this.reporter.failWorkflow(pr.result.error);
      return { results: [result], status: "failed", outputVars };
    }

    // Same on_output contract as an agent phase: a deterministic gate (e.g.
    // build's `guardrails_gate`) exits 0 and prints its READY/BLOCKED verdict,
    // so BLOCKED (with its `unless_*` bypass) and `requires_marker` apply to
    // stdout exactly as they do to an agent's final text.
    const onOutputFail = await this.applyOnOutput(phase, rawOutput, outputVars);
    if (onOutputFail) return onOutputFail;

    if (phase.approval_gate && this.resolver.gateEnabled(phase.approval_gate) && this.run.store && this.run.workflowId) {
      await this.pauseForApproval(
        phaseName,
        phase.approval_gate,
        `${phaseName} complete — awaiting ${phase.approval_gate} approval.`,
        "approve",
        phase.approval_gate_message,
        { gateKey: phase.approval_gate },
        undefined,
        phase.approval_artifact,
      );
      return { results: [result], status: "succeeded", paused: true, outputVars };
    }

    await this.reporter.persistPhase(phaseName);
    await this.reporter.step(phaseName, "done", phase.messages?.on_success, {
      phaseOutputs: { ...outputs, ...outputVars },
    });
    return { results: [result], status: "succeeded", outputVars };
  }

  /** Render a command/script phase's template fields into a {@link CommandSpec}. */
  private buildCommandSpec(
    phase: PhaseDefinition,
    outputs: Readonly<Record<string, unknown>>,
  ): CommandSpec {
    const ctx: TemplateContext = { ...this.run.ctx, phaseOutputs: outputs as Record<string, unknown> };
    if ((phase.type ?? "agent") === "script") {
      const script = renderTemplate(phase.script ?? "", ctx);
      return { kind: "script", script, runtime: phase.runtime ?? "js", name: phase.name.replace(/[^A-Za-z0-9_-]/g, "_") };
    }
    const command = renderTemplate(phase.command ?? "", ctx);
    // Guard against an unresolved template marker reaching the shell.
    validateShellCommand(command);
    return { kind: "bash", command };
  }

  private async runCommandPhaseCall(
    label: string,
    phase: PhaseDefinition,
    spec: CommandSpec,
    sandboxEnv: Record<string, string>,
  ): Promise<RunPhaseResult> {
    const { definition, config, workflowId, githubAccess, taskId, triggerId } = this.run;
    return runCommandPhase(
      definition.name,
      label,
      taskId,
      triggerId,
      spec,
      phaseConfigFor(config, phase, this.ports.assets, this.run.ctx, this.ports.logger),
      this.ledgerDeps,
      workflowId,
      githubAccess,
      this.phaseTimeoutSeconds(phase),
      sandboxEnv,
    );
  }

  /**
   * The phase's kill timeout, with a `{ from: … }` reference resolved against
   * this run's context (so `fix.gateTimeoutSeconds` is the value that bounds
   * the gate, not the literal the YAML shipped with).
   */
  private phaseTimeoutSeconds(phase: PhaseDefinition): number | undefined {
    return resolveTemplatedNumber(
      phase.timeout_seconds,
      this.run.ctx,
      `${phase.name}.timeout_seconds`,
      this.ports.logger,
    );
  }

  /**
   * The `until_bash` check's budget: the phase's own `timeout_seconds`, else the
   * run context's `timeouts.untilBashSeconds` (seeded from resolved config).
   * There is no numeric fallback — neither resolving is an error naming both.
   */
  private untilBashTimeoutSeconds(phase: PhaseDefinition): number {
    const own = this.phaseTimeoutSeconds(phase);
    if (own !== undefined) return own;
    const fromCtx = resolveTemplatedNumber(
      { from: UNTIL_BASH_TIMEOUT_KEY },
      this.run.ctx,
      `${phase.name}.generic_loop.until_bash timeout (no timeout_seconds on the phase)`,
      this.ports.logger,
    );
    // `{ from }` with no default either resolves or throws; this guards the type.
    if (fromCtx === undefined) throw new Error(`${phase.name}: until_bash timeout did not resolve`);
    return fromCtx;
  }

  /**
   * Evaluate a `generic_loop.until_bash` condition INSIDE the sandbox (against
   * the persisted workspace), replacing the old harness-host `execSync`. Exit 0
   * ⇒ loop complete. The check inherits the phase's egress; no session log is
   * written (it's an internal loop condition, not a user-facing phase).
   *
   * **It gets its own `executions` row.** This is a real command in the real
   * sandbox — a full CI gate on a big repo, minutes of it (prod run `49c101aa`
   * spent 6m48s here, a third of the whole run). It used to be recorded
   * NOWHERE: no phase, no ledger row, no pipeline node, no timer, and the
   * iteration's own phase-history entry was still withheld pending its verdict,
   * so every reader — dashboard, CLI, admin API — showed a run that looked
   * finished-but-stuck. Recording `started_at` BEFORE the command and the
   * verdict after makes the gap self-describing: an unfinished row is exactly
   * how every other long operation in the engine says "in flight, since N",
   * and the same renderers already know how to draw it.
   *
   * Two deliberate choices in the row:
   *  - It bypasses `runLedgeredPhase` (and so `shouldRunPhase`). A condition must
   *    be re-evaluated every time it is asked; a dedup hit that replayed a
   *    stale verdict against a workspace that has since changed is precisely
   *    the bug this row exists to expose.
   *  - `success` records whether the check RAN, not what it said. A `false`
   *    verdict is the loop working as designed (iterate again) and must not
   *    paint the phase red or count as a failure; the verdict lands in
   *    `stop_reason` as `condition_met` / `condition_not_met`.
   */
  private async runUntilBash(
    command: string,
    phase: PhaseDefinition,
    iteration: number,
  ): Promise<boolean> {
    const { config, githubAccess, taskId, triggerId, definition, workflowId, store: db } = this.run;
    const log = this.ports.logger ?? noopLogger;
    const label = PhaseRef.iterCheck(phase.name, iteration).format();
    // Resolved BEFORE the row is opened and outside the try: an unresolvable
    // budget is a config wiring bug that must fail the phase loudly, not be
    // swallowed into a `condition_not_met` that quietly iterates again.
    const timeoutSeconds = this.untilBashTimeoutSeconds(phase);
    const startedAt = Date.now();

    const executionId = db ? randomUUID() : undefined;
    if (db && executionId) {
      try {
        await db.executions.recordStart({
          id: executionId,
          triggerType: "webhook",
          triggerId,
          skill: `${definition.name}:${label}`,
          owner: githubAccess?.owner,
          repo: githubAccess?.repo,
          issueNumber: issueNumberFromTrigger(triggerId),
          startedAt: new Date(startedAt).toISOString(),
          workflowRunId: workflowId,
        });
      } catch (err) {
        log.warn("Failed to record until_bash check row", { label, err });
      }
    }

    let met = false;
    let output = "";
    let error: string | undefined;
    try {
      validateShellCommand(command);
      const res = await this.ports.agent.runCommand(
        { kind: "bash", command },
        { ...phaseConfigFor(config, phase, this.ports.assets, this.run.ctx, this.ports.logger), telemetry: { workflowName: definition.name, phaseName: label, triggerId, workflowRunId: workflowId } },
        {
          taskId,
          githubAccess,
          timeoutSeconds,
          writeSession: false,
        },
      );
      met = res.success;
      output = res.output ?? "";
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    if (db && executionId) {
      try {
        await db.executions.recordFinish(executionId, {
          success: error === undefined,
          error,
          turns: 0,
          durationMs: Date.now() - startedAt,
          stopReason: error !== undefined ? "error_fatal" : met ? "condition_met" : "condition_not_met",
        });
        // The gate's own output is the artifact you want when asking "why did
        // this loop keep going", and `writeSession: false` means no session
        // jsonl carries it — so `output_text` is the only copy that exists.
        // Nothing renders `output_text` today (it backs the scratch
        // `lastOutputExecutionId` indirection); it is queryable on the row, and
        // it is the column any future surface would read.
        await db.executions.recordOutputText(
          executionId,
          `$ ${command}\n\n${output.length > MAX_UNTIL_OUTPUT_BYTES ? output.slice(-MAX_UNTIL_OUTPUT_BYTES) : output}`,
        );
      } catch (err) {
        log.warn("Failed to finish until_bash check row", { label, err });
      }
    }

    return met;
  }

  /**
   * Apply a phase's `on_output` rules to its successful output. Returns the
   * failed outcome when a rule fails the phase, `undefined` to carry on.
   * Shared by agent phases ({@link runStandard}) and `bash`/`script` phases
   * ({@link runCommandBody}).
   */
  private async applyOnOutput(
    phase: PhaseDefinition,
    output: string,
    outputVars: Record<string, unknown>,
  ): Promise<PhaseOutcome | undefined> {
    if (!phase.on_output) return undefined;
    const phaseName = phase.name;
    const blocked = await this.evaluateBlocked(phase, output);
    if (blocked === "fail") {
      return {
        results: [{ phase: phaseName, success: false, output, error: "BLOCKED" }],
        status: "failed",
        outputVars,
      };
    }

    // Postcondition marker: the run must sign off with an agreed completion
    // marker. Its absence means the phase stopped without reaching an outcome
    // — a silent no-op that would otherwise report success. Fail it like any
    // phase failure (posts on_failure, records the error) so it shows red.
    const marker = phase.on_output.requires_marker;
    if (marker && !output.includes(marker)) {
      const error = `phase produced no outcome — missing completion marker "${marker}"`;
      await this.reporter.step(phaseName, "failed", phase.messages?.on_failure);
      await this.reporter.failWorkflow(error);
      return { results: [{ phase: phaseName, success: false, output, error }], status: "failed", outputVars };
    }
    return undefined;
  }

  /**
   * Evaluate the `contains_BLOCKED` rule. Returns "fail" when the workflow
   * should fail, or "continue" when the marker is absent or bypassed.
   */
  private async evaluateBlocked(
    phase: PhaseDefinition,
    output: string,
  ): Promise<"fail" | "continue"> {
    const rule = phase.on_output?.contains_BLOCKED;
    if (!rule) return "continue";
    if (!output.toUpperCase().includes("BLOCKED")) return "continue";

    const ctx = this.run.ctx;
    const hasUnlessLabel = rule.unless_label && ctx.issueLabels.includes(rule.unless_label);
    const titleMatches = (() => {
      if (!rule.unless_title_matches) return false;
      if (rule.unless_title_matches.length > 200) return false;
      if (/[+*]\{0,\}.*[+*]/.test(rule.unless_title_matches) || /(\([^)]*[+*][^)]*\))[+*?]/.test(rule.unless_title_matches)) return false;
      try {
        return new RegExp(rule.unless_title_matches, "i").test(ctx.issueTitle || "");
      } catch {
        return false;
      }
    })();

    if (hasUnlessLabel || titleMatches) {
      await this.reporter.message(rule.bypass_message || phase.messages?.on_blocked_bypassed);
      return "continue";
    }
    if (rule.action === "fail") {
      await this.run.store?.executions.markLatestAsFailed(
        `${this.run.definition.name}:${phase.name}`,
        this.run.triggerId,
        rule.message || "BLOCKED",
        this.run.workflowId,
      );
      await this.reporter.failWorkflow(rule.message || "BLOCKED");
      const blockedTemplate = rule.message || phase.messages?.on_blocked;
      if (blockedTemplate) await this.reporter.step(phase.name, "blocked", blockedTemplate);
      return "fail";
    }
    return "continue";
  }

  /**
   * Persist + pause for an approval/reply gate, atomically. The approval
   * insert, the `waiting_approval` phase marker, the optional scratch persist
   * (loops record their iteration/cycle state here), and the run pause all
   * happen in one transaction via `db.runs.pauseForApproval` — a partial
   * failure can't leave the run paused without its gate, or vice versa.
   */
  private async pauseForApproval(
    stepKey: string,
    gate: string,
    summary: string,
    kind: "approve" | "reply",
    message: string | undefined,
    extraCtx: Partial<TemplateContext>,
    scratchPatch?: Record<string, unknown>,
    artifact?: string,
  ): Promise<void> {
    const { store: db, workflowId, ctx } = this.run;
    if (!db || !workflowId) return;
    const approvalId = randomUUID();
    await db.runs.pauseForApproval(
      workflowId,
      {
        id: approvalId,
        workflowRunId: workflowId,
        gate,
        summary,
        kind,
        artifact,
        requestedBy: ctx.sender,
        createdAt: new Date().toISOString(),
      },
      {
        phase: "waiting_approval",
        summary: `Waiting for ${kind === "reply" ? "reply" : "approval"}: ${gate} (${approvalId})`,
      },
      scratchPatch,
    );
    // Expose `approvalId` to the gate message template so it can deep-link to
    // the focused approval view via `{{approvalUrl}}`. Transition the checklist
    // step to "awaiting" (with a collapsed detail), then post the full prompt
    // as a standalone note: approve gates get interactive Approve/Reject buttons
    // (Slack) via `approvalNote`; reply gates stay a plain message.
    await this.reporter.step(stepKey, "awaiting", message, { ...extraCtx, approvalId });
    if (kind === "approve") {
      await this.reporter.approvalNote(message, { ...extraCtx, approvalId }, { workflowRunId: workflowId });
    } else {
      await this.reporter.message(message, { ...extraCtx, approvalId });
    }
  }

  private async runReviewerLoop(
    phase: PhaseDefinition,
    outputs: Readonly<Record<string, unknown>>,
  ): Promise<PhaseOutcome> {
    const log = this.ports.logger ?? noopLogger;
    const loop = phase.loop!;
    const phaseName = phase.name;
    const MAX_CYCLES = loop.max_cycles;
    const { store: db, workflowId, triggerId, scratch } = this.run;
    const wf = this.run.definition.name;
    const results: PhaseResult[] = [];
    let approved = false;
    let fixCycles = 0;

    // Loop resume state. When the loop pauses at `loop.approval_gate` after a
    // REQUEST_CHANGES verdict, we persist the cycle we paused at so that on
    // resume we can tell "approved — continue with the fix cycle" apart from
    // "review approved → done". Without this, a dedup-`done` review on resume
    // would be misread as APPROVED and skip the required fix. (#94 follow-up)
    const loopKey = `rloop:${phaseName}`;
    const slot = (scratch[loopKey] as Record<string, unknown> | undefined) ?? {};
    const pausedAtCycle = typeof slot.pausedAtCycle === "number" ? slot.pausedAtCycle : undefined;

    while (!approved && fixCycles <= MAX_CYCLES) {
      const reviewLabel =
        fixCycles === 0
          ? PhaseRef.review(phaseName).format()
          : PhaseRef.recheck(phaseName, fixCycles).format();

      await this.reporter.onStart(reviewLabel);
      await this.reporter.step(
        reviewLabel,
        "running",
        loop.messages?.on_cycle_start,
        { cycle: fixCycles + 1, maxCycles: MAX_CYCLES },
        fixCycles === 0
          ? undefined
          : { insert: true, label: `${phase.label ?? phaseName} (cycle ${fixCycles + 1})` },
      );

      const { model, variant } = this.resolveModelVariant(phase.model, phase.variant, phaseName);
      const reviewCtx = { ...this.promptContextFor(model), phaseOutputs: outputs, fixCycle: fixCycles };
      const reviewPrompt =
        fixCycles === 0
          ? buildPhasePrompt(phase, this.run.ctx, this.ports.assets, reviewCtx)
          : this.resolver.renderPrompt(loop.on_request_changes.re_review_prompt, reviewCtx);
      const rr = await this.runPhaseCall(reviewLabel, reviewPrompt, phase, model, variant);

      // Derive this review's verdict. A dedup-`done` review (resume) is NOT
      // assumed approved — re-parse the verdict from its persisted output.
      let verdict: string | undefined;
      const reviewRan = !rr.skipped;
      if (rr.skipped) {
        if (rr.reason === "running") {
          await this.reporter.message(phase.messages?.on_skipped_done);
          return { results, status: "failed", aborted: true };
        }
        const prevOutput = (await db?.executions.getPhaseOutput(`${wf}:${reviewLabel}`, triggerId, workflowId)) ?? "";
        verdict = parseReviewerVerdict(prevOutput).verdict;
        results.push({ phase: reviewLabel, success: true, output: "Already completed" });
      } else {
        const reviewerOutput = (rr.result.output || "").trim();
        let parsed = parseReviewerVerdict(reviewerOutput);
        let resultOverride = pickResult(rr.result);
        // Some models (e.g. gpt-5-codex) end their final turn on the
        // reviewer-verdict.md write with no trailing stdout, so the VERDICT:
        // marker is absent from stdout even though the review completed cleanly
        // — the run then mislabels a clean APPROVED as a failure AND runs a
        // needless fix cycle. When the marker is missing from stdout, trust the
        // verdict FILE (the reviewer's OUTPUT CONTRACT) and treat the phase as
        // successful. Gated to soft outcomes (clean exit / "unknown" /
        // truncated) so a hard sandbox failure can't be masked by a stale
        // verdict doc left in the persistent per-issue store.
        const soft = isSoftOutcome(rr.result);
        if (parsed.viaFallback && soft) {
          const fromFile = this.ports.verdictReader?.read({
            config: this.run.config,
            repo: String(this.run.ctx.repo),
            issueDir: typeof this.run.ctx.issueDir === "string" ? this.run.ctx.issueDir : "",
            taskId: this.run.taskId,
          });
          if (fromFile) {
            parsed = fromFile;
            resultOverride = { ...resultOverride, success: true, error: undefined };
            log.warn("reviewer stdout missing VERDICT marker — recovered from reviewer-verdict.md", {
              phase: phaseName,
              verdict: fromFile.verdict,
            });
          }
        }
        verdict = parsed.verdict;
        if (parsed.viaFallback) {
          log.warn("reviewer output missing VERDICT marker — using fallback detection", {
            phase: phaseName,
            isApproved: verdict === "APPROVED",
          });
        }
        results.push({ phase: reviewLabel, ...resultOverride });
        await this.reporter.onEnd(reviewLabel, results[results.length - 1]);
        // Persist a marker-bearing output so a resumed run re-derives this exact
        // verdict (stdout may have been empty when recovered from the file).
        const persistText = /^\s*VERDICT:/im.test(reviewerOutput)
          ? reviewerOutput
          : `VERDICT: ${verdict}\n${reviewerOutput}`;
        const execId = "executionId" in rr ? rr.executionId : undefined;
        if (execId && db) await db.executions.recordOutputText(execId, persistText);
      }

      const isApproved = verdict === "APPROVED";

      if (isApproved) {
        approved = true;
        if (reviewRan) await this.reporter.persistPhase(reviewLabel, "APPROVED");
        await this.reporter.step(reviewLabel, "done", loop.messages?.on_approved, { cycle: fixCycles + 1 });
      } else if (fixCycles < MAX_CYCLES) {
        fixCycles++;
        if (reviewRan) await this.reporter.persistPhase(reviewLabel, "REQUEST_CHANGES");

        // Approval gate before the fix loop. Pause only on a *fresh* gate hit:
        // not when the fix for this cycle has already run (gate was approved in
        // a prior entry), and not when we're resuming right after approving
        // exactly this cycle's gate.
        if (this.resolver.gateEnabled(loop.approval_gate) && db && workflowId) {
          const fixLabel = PhaseRef.fix(phaseName, fixCycles).format();
          const fixAlreadyDone =
            (await db.executions.shouldRunPhase(`${wf}:${fixLabel}`, triggerId, workflowId)) === "done";
          const resumingThisGate = pausedAtCycle === fixCycles;
          if (!fixAlreadyDone && !resumingThisGate) {
            scratch[loopKey] = { ...slot, pausedAtCycle: fixCycles };
            await this.pauseForApproval(
              reviewLabel,
              loop.approval_gate!,
              `Reviewer requested changes (cycle ${fixCycles}/${MAX_CYCLES}) on phase ${phaseName}.`,
              "approve",
              loop.messages?.on_pause_for_approval,
              { cycle: fixCycles, maxCycles: MAX_CYCLES, gateKey: loop.approval_gate },
              { [loopKey]: scratch[loopKey] },
              loop.approval_artifact,
            );
            return { results, status: "succeeded", paused: true };
          }
        }

        await this.reporter.step(reviewLabel, "done", loop.messages?.on_request_changes, {
          cycle: fixCycles,
          maxCycles: MAX_CYCLES,
        });

        // Fix phase.
        const fixLabel = PhaseRef.fix(phaseName, fixCycles).format();
        await this.reporter.onStart(fixLabel);
        await this.reporter.step(
          fixLabel,
          "running",
          loop.messages?.on_fix_start,
          { cycle: fixCycles, maxCycles: MAX_CYCLES },
          { insert: true, label: `Fix (cycle ${fixCycles})` },
        );

        const { model: fixModel, variant: fixVariant } = this.resolveModelVariant(
          loop.on_request_changes.fix_model,
          loop.on_request_changes.fix_variant,
          `${phaseName}_fix`,
          phaseName,
        );
        const fixPromptRendered = this.resolver.renderPrompt(loop.on_request_changes.fix_prompt, {
          phaseOutputs: outputs,
          fixCycle: fixCycles,
        });

        const fr = await this.runPhaseCall(fixLabel, fixPromptRendered, phase, fixModel, fixVariant);

        if (fr.skipped) {
          if (fr.reason === "running") {
            await this.reporter.message(phase.messages?.on_skipped_done);
            return { results, status: "failed", aborted: true };
          }
          results.push({ phase: fixLabel, success: true, output: "Already completed" });
        } else {
          results.push({ phase: fixLabel, ...pickResult(fr.result) });
          await this.reporter.onEnd(fixLabel, results[results.length - 1]);

          if (!fr.result.success) {
            if (!isTerminated(fr.result.error)) {
              await this.reporter.step(fixLabel, "failed", loop.messages?.on_fix_failed, {
                cycle: fixCycles,
                maxCycles: MAX_CYCLES,
              });
            }
            break;
          }
          await this.reporter.persistPhase(fixLabel);
          await this.reporter.step(fixLabel, "done");
        }
      } else {
        await this.reporter.persistPhase(reviewLabel, "REQUEST_CHANGES — max cycles reached");
        await this.reporter.step(reviewLabel, "blocked", loop.messages?.on_max_cycles, {
          cycle: fixCycles,
          maxCycles: MAX_CYCLES,
        }, { alsoNote: true });
        break;
      }
    }

    const outputVars: Record<string, unknown> = {};
    if (phase.output_var) outputVars[phase.output_var] = { approved, cycles: fixCycles };
    // The loop node itself succeeds as a scheduling unit — even at max cycles
    // the linear runner continued to the next phase. Individual review/fix
    // results carry their own success flags for the run-level rollup.
    return { results, status: "succeeded", outputVars };
  }

  private async runGenericLoop(
    phase: PhaseDefinition,
    outputs: Readonly<Record<string, unknown>>,
  ): Promise<PhaseOutcome> {
    const loop = phase.generic_loop!;
    const phaseName = phase.name;
    // Resolved ONCE, before the first iteration: the bound a loop advertised at
    // `on_start` must be the bound it is actually held to, and re-resolving per
    // iteration would let a `scratch` write move the goalposts mid-loop.
    const MAX_ITER = resolveTemplatedNumber(
      loop.max_iterations,
      this.run.ctx,
      `${phaseName}.generic_loop.max_iterations`,
      this.ports.logger,
    )!;
    const { store: db, workflowId, scratch, config } = this.run;
    const results: PhaseResult[] = [];

    // Reply-gate loops resume mid-flight: read the saved iteration from scratch.
    const scratchKey = loop.scratch_key;
    const scratchSlot = (scratchKey
      ? (scratch[scratchKey] as Record<string, unknown> | undefined) ?? {}
      : {}) as Record<string, unknown>;
    const resumeFromIter =
      loop.gate_kind === "reply" && typeof scratchSlot.iteration === "number"
        ? Math.min(scratchSlot.iteration as number, MAX_ITER)
        : 0;

    let iteration = resumeFromIter;
    let complete = false;
    let previousOutput =
      scratchSlot.lastOutputExecutionId && db
        ? ((await db.executions.getExecutionOutput(
            scratchSlot.lastOutputExecutionId as string,
          )) ?? "")
        : ((scratchSlot.lastOutput as string | undefined) ?? "");
    // The LAST iteration's raw output — what the phase signs off with, and so
    // what the `on_output.requires_marker` postcondition is checked against
    // below. `previousOutput` can't stand in: it's the accumulated, truncated
    // transcript and it's empty under `fresh_context`.
    let lastIterOutput = "";
    // Set only once an iteration has produced a real turn. Left false on every
    // path that ends the loop WITHOUT one — a deduplicated (already-completed)
    // phase on resume, the `on_soft_failure: complete` advance, and a resume
    // that re-enters already at `max_iterations` — so none of them can trip the
    // postcondition below. `runStandard` exempts the same dedup case by
    // returning before its own marker check.
    let markerApplies = false;

    await this.reporter.step(phaseName, "running", phase.messages?.on_start, {
      iteration: resumeFromIter,
      maxIterations: MAX_ITER,
    });

    while (!complete && iteration < MAX_ITER) {
      iteration++;
      const iterLabel = PhaseRef.iter(phaseName, iteration).format();
      await this.reporter.onStart(iterLabel);

      const iterCtx: Partial<TemplateContext> = {
        iteration,
        maxIterations: MAX_ITER,
        previousOutput: loop.fresh_context ? "" : previousOutput,
        phaseOutputs: outputs,
        scratch,
      };
      const { model, variant } = this.resolveModelVariant(phase.model, phase.variant, phaseName);
      const prompt = buildPhasePrompt(phase, this.run.ctx, this.ports.assets, {
        ...this.promptContextFor(model),
        ...iterCtx,
      });

      let ir = await this.runPhaseCall(iterLabel, prompt, phase, model, variant);

      if (ir.skipped) {
        if (ir.reason === "running") {
          await this.reporter.message(phase.messages?.on_skipped_done, { iteration });
          return { results, status: "failed", aborted: true };
        }
        results.push({ phase: iterLabel, success: true, output: "Already completed" });
        complete = true;
        break;
      }

      // Soft-outcome retry: a clean-but-empty turn (stop reason unknown /
      // truncated, no usable output — not a real crash) re-runs the same round
      // up to `on_soft_failure.retries` times, under a distinct `_iter_n_retry`
      // ledger label so resume/dedup treats it as its own step. The round
      // number (`scratch.iteration`) is NOT advanced by a retry.
      const softPolicy = loop.on_soft_failure ?? { retries: 0, then: "fail" as const };
      let softAttempts = 0;
      while (!ir.result.success && isSoftOutcome(ir.result) && softAttempts < softPolicy.retries) {
        softAttempts++;
        const retryLabel = PhaseRef.iterRetry(phaseName, iteration).format();
        await this.reporter.onStart(retryLabel);
        const retry = await this.runPhaseCall(retryLabel, prompt, phase, model, variant);
        if (retry.skipped) break;
        await this.reporter.onEnd(retryLabel, { phase: retryLabel, ...pickResult(retry.result) });
        ir = retry;
      }

      // A soft outcome that survived the retries: honour the loop's policy.
      // `then: complete` treats the loop as finished (as if the `until`
      // condition matched) and advances downstream with the work gathered so
      // far — recording the iteration as a success so the run-level rollup
      // (`anyFailed` in runner.ts) stays green. `then: fail` (the default)
      // drops through to the hard-fail path below, preserving old behavior.
      if (!ir.result.success && isSoftOutcome(ir.result) && softPolicy.then === "complete") {
        const iterExecutionId = "executionId" in ir ? ir.executionId : undefined;
        results.push({ phase: iterLabel, success: true, output: ir.result.output || previousOutput || "" });
        await this.reporter.onEnd(iterLabel, results[results.length - 1]);
        complete = true;
        if (scratchKey && db && workflowId) {
          const slot: Record<string, unknown> = { ...scratchSlot, iteration, ready: true };
          if (iterExecutionId) slot.lastOutputExecutionId = iterExecutionId;
          delete slot.lastOutput;
          await db.runs.mergeScratch(workflowId, { [scratchKey]: slot });
          scratch[scratchKey] = slot;
        }
        await this.reporter.persistPhase(iterLabel, `iteration ${iteration} — soft outcome, advancing`);
        await this.reporter.step(phaseName, "done");
        break;
      }

      results.push({ phase: iterLabel, ...pickResult(ir.result) });
      await this.reporter.onEnd(iterLabel, results[results.length - 1]);

      if (!ir.result.success) {
        if (!isTerminated(ir.result.error)) {
          await this.reporter.step(phaseName, "failed", phase.messages?.on_failure, { iteration });
        }
        await this.reporter.failWorkflow(ir.result.error);
        const outputVars = phase.output_var
          ? { [phase.output_var]: { completed: false, iterations: iteration } }
          : undefined;
        return { results, status: "failed", outputVars };
      }

      const iterOutput = ir.result.output || "";
      lastIterOutput = iterOutput;
      markerApplies = true;
      if (!loop.fresh_context) {
        const combined = previousOutput ? `${previousOutput}\n${iterOutput}` : iterOutput;
        previousOutput = combined.length > MAX_PREV_OUTPUT_BYTES ? combined.slice(-MAX_PREV_OUTPUT_BYTES) : combined;
      }

      // ── The iteration's work is DONE here ──────────────────────────────────
      //
      // Everything below (the `until` expression, and especially the
      // `until_bash` sandbox command) is the LOOP asking "are we finished?",
      // not the iteration still working. Persisting the iteration's output and
      // its phase-history entry only after that answer arrived meant the run's
      // own state lied for as long as the check took: prod run `49c101aa` sat
      // for 6m48s advertising `currentPhase: "diagnose"` — a phase that had
      // ended 12 minutes earlier — with `fix_iter_1` absent from
      // `phaseHistory` although it had completed. So record both NOW.
      //
      // The condition-met branch below appends a SECOND entry for the same
      // label. That is deliberate: they are two distinct events (the work
      // finished at T1, the loop was declared complete at T2), and keeping
      // them apart is what makes the gap legible instead of invisible. The
      // reader contract that makes a repeated label safe is: **last entry
      // wins**, everywhere. The dashboard pipeline already folded history into
      // a `Map` keyed by phase, and both resume paths (`resume.ts`,
      // `simple.ts`) fold it into a `Set` of names; `PhaseDetailPanel` was the
      // one reader that took the FIRST match and now takes the last, so the
      // summary it shows and the summary the pipeline shows agree.
      const iterExecutionId = "executionId" in ir ? ir.executionId : undefined;
      if (iterExecutionId && db) await db.executions.recordOutputText(iterExecutionId, iterOutput);
      await this.reporter.persistPhase(iterLabel, `iteration ${iteration} — work complete`);

      let conditionMet = false;
      if (loop.until) {
        conditionMet = evalUntilExpression(loop.until, {
          output: iterOutput,
          scratch,
          ...Object.fromEntries(
            Object.entries(this.run.ctx)
              .filter(([, v]) => typeof v === "string")
              .map(([k, v]) => [k, v as string]),
          ),
        });
      }
      if (!conditionMet && loop.until_bash) {
        conditionMet = await this.runUntilBash(loop.until_bash, phase, iteration);
      }

      if (conditionMet) {
        complete = true;
        if (scratchKey && db && workflowId) {
          const slot: Record<string, unknown> = { ...scratchSlot, iteration, ready: true };
          if (iterExecutionId) slot.lastOutputExecutionId = iterExecutionId;
          delete slot.lastOutput;
          await db.runs.mergeScratch(workflowId, { [scratchKey]: slot });
          scratch[scratchKey] = slot;
        }
        await this.reporter.persistPhase(iterLabel, `iteration ${iteration} — condition met`);
        await this.reporter.step(phaseName, "done", phase.messages?.on_success, {
          iteration,
          maxIterations: MAX_ITER,
        });
        break;
      }

      // Interactive gate between iterations.
      if (loop.interactive && !complete && db && workflowId) {
        const isReply = loop.gate_kind === "reply";
        const gateMsg = loop.gate_message
          ? renderTemplate(loop.gate_message, { ...this.run.ctx, phaseOutputs: outputs, iteration, maxIterations: MAX_ITER, scratch })
          : `Loop iteration ${iteration}/${MAX_ITER} complete.`;

        let gateScratchPatch: Record<string, unknown> | undefined;
        if (scratchKey) {
          const slot: Record<string, unknown> = {
            ...(scratch[scratchKey] as Record<string, unknown> | undefined),
            iteration,
          };
          if (iterExecutionId) slot.lastOutputExecutionId = iterExecutionId;
          delete slot.lastOutput;
          scratch[scratchKey] = slot;
          gateScratchPatch = { [scratchKey]: slot };
        }

        const approvalId = randomUUID();
        // One transaction: persist the iteration scratch, create the pending
        // gate, append the waiting_approval marker, and pause the run.
        await db.runs.pauseForApproval(
          workflowId,
          {
            id: approvalId,
            workflowRunId: workflowId,
            gate: iterLabel,
            summary: gateMsg,
            kind: isReply ? "reply" : "approve",
            requestedBy: this.run.ctx.sender,
            createdAt: new Date().toISOString(),
          },
          {
            phase: "waiting_approval",
            summary: `Waiting for ${isReply ? "reply" : "approval"}: ${iterLabel} (${approvalId})`,
          },
          gateScratchPatch,
        );
        await this.reporter.step(phaseName, "awaiting");

        if (isReply) {
          const parts = [iterOutput.trim(), gateMsg.trim()].filter(Boolean);
          if (parts.length > 0) await this.reporter.postNote(parts.join("\n\n---\n\n"));
        } else {
          await this.reporter.postNote(
            `**${phaseName} iteration ${iteration}/${MAX_ITER} complete** — approval required to continue.\n\n` +
              `${gateMsg}\n\n` +
              `**To continue:** comment \`@${this.run.botName} approve\`\n` +
              `**To abort:** comment \`@${this.run.botName} reject [reason]\``,
          );
        }
        return { results, status: "succeeded", paused: true };
      }

      // (No persistPhase here any more — a non-final iteration is recorded the
      // moment its work finished, above, not after the condition said "again".
      // The interactive gate above `return`s, so it never reached this line;
      // a paused round is now recorded too, which is what the notifier's
      // re-seeded `completed` set wanted all along.)
    }

    if (!complete) {
      await this.reporter.step(phaseName, "failed", phase.messages?.on_failure, {
        iteration,
        maxIterations: MAX_ITER,
      });
    }

    const outputVars = phase.output_var
      ? { [phase.output_var]: { completed: complete, iterations: iteration } }
      : undefined;

    // Postcondition marker — the same rule `runStandard` enforces, which a loop
    // node silently ignored: a phase that declared `on_output.requires_marker`
    // and then grew a `generic_loop` lost the postcondition without a word,
    // which is precisely the silent-no-op the marker exists to catch. Checked
    // against the LAST iteration's output: that turn is the one reporting the
    // outcome, and an earlier iteration is by definition mid-loop.
    //
    // Reaching `max_iterations` without the condition is NOT a failure here (a
    // fix loop that runs out of iterations reports `outcome=gave-up`, which is
    // a correct outcome); only the absent sign-off is.
    const marker = phase.on_output?.requires_marker;
    if (marker && markerApplies && !lastIterOutput.includes(marker)) {
      const error = `phase produced no outcome — missing completion marker "${marker}"`;
      await this.reporter.step(phaseName, "failed", phase.messages?.on_failure, {
        iteration,
        maxIterations: MAX_ITER,
      });
      await this.reporter.failWorkflow(error);
      results.push({ phase: phaseName, success: false, output: lastIterOutput, error });
      return { results, status: "failed", outputVars };
    }

    return { results, status: "succeeded", outputVars };
  }
}
