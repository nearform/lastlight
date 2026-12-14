/**
 * The `executions` projection for durable runs (#435).
 *
 * Under the YAML engine the `executions` table is both the dedup ledger and
 * the data the dashboard, the CLI, the stats rollups and evals read. Under the
 * durable engine the step history is the dedup authority, so `executions` is a
 * PROJECTION of it: one row per agent turn or command a step really ran.
 *
 * It wraps the agent port (and each sandbox session's handle) rather than the
 * step port: the port is called only inside a step body, so a replayed step
 * writes nothing, and it is the one place that sees the resolved model, the
 * session id as it is assigned (the dashboard opens a running transcript off
 * it) and the full `ExecutionResult` (tokens, cost, stop reason, CPU).
 *
 * Per call:
 * - mark any unfinished row for the same run and step failed (a step re-run
 *   after its worker died left one behind), then `recordStart` with skill
 *   `<workflow>:<step>`, the model, and the run's trigger / owner / repo;
 * - `recordSessionId` when the session id arrives, before the turn ends;
 * - `recordFinish` with the result, and append the step to the run's
 *   `phase_history` (unless the step defers that to the workflow:
 *   `deferPhaseRecord`, recorded by a `ctx.notify` with `ledger: "phase"`).
 *
 * A loop's exit check (`telemetry.conditionCheck`, the YAML `until_bash`) is
 * recorded as the YAML `<phase>_iter_N_check` row is: `success` says the
 * check RAN, the verdict is the stop reason (`condition_met` /
 * `condition_not_met`), the command and its output tail are `output_text`,
 * and it appends no phase-history entry.
 *
 * A retried attempt is a second call, so it gets a second row, as a YAML
 * `_retry` does. Best-effort throughout: a failed write is logged and never
 * fails the step. A run with no `workflow_runs` row is not projected.
 */

import { randomUUID } from "node:crypto";
import type { AgentPort, AgentRunOpts, CommandSpec, ExecutionResult, ExecutorConfig, LoggerPort } from "lastlight-workflow-engine";
import type { SandboxSessionHandle } from "lastlight-workflow-engine/durable";
import type { StateDb } from "../../state/db.js";
import { redactSecrets } from "../../security/secret-redaction.js";
import { recordExecutionMetrics } from "../../telemetry/index.js";

export type ProjectionStore = Pick<StateDb, "executions" | "runs">;

export interface ProjectionOptions {
  store: ProjectionStore;
  /** The `workflow_runs` id. */
  runId: string;
  workflowName: string;
  log: LoggerPort;
}

interface Binding {
  triggerId: string;
  owner?: string;
  repo?: string;
  issueNumber?: number;
}

/**
 * A command spec's text, for a condition check's recorded output. A script
 * file reads as its logical name and its env NAMES, never their values (an
 * input file's path, or a value that may be large).
 */
const commandText = (spec: CommandSpec): string => {
  if (spec.kind === "bash") return spec.command;
  if (spec.kind === "script") return spec.script;
  const names = [...Object.keys(spec.env ?? {}), ...Object.keys(spec.inputs ?? {})].sort();
  return `sh ${spec.path}${names.length ? ` (env: ${names.join(", ")})` : ""}`;
};

/** The YAML check row's recorded output cap (`phase-executor.ts` `MAX_UNTIL_OUTPUT_BYTES`). */
const MAX_CHECK_OUTPUT = 8 * 1024;

type Call = (onSessionId: (id: string, transcriptPath?: string) => void) => Promise<ExecutionResult>;

/** The projection for one run. `wrap*` are cheap; build one per run. */
export function executionsProjection(o: ProjectionOptions) {
  let binding: Promise<Binding | null> | undefined;
  const bind = (): Promise<Binding | null> => {
    binding ??= o.store.runs.getRun(o.runId).then(
      (run) =>
        run ? { triggerId: run.triggerId, owner: run.owner, repo: run.repo, issueNumber: run.issueNumber } : null,
      (err: unknown) => {
        binding = undefined; // try again next step
        throw err;
      },
    );
    return binding;
  };

  const guard = async <T>(what: string, step: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      o.log.warn("executions projection write failed", { what, runId: o.runId, step, err });
      return undefined;
    }
  };

  const project = async (
    config: ExecutorConfig,
    opts: Pick<AgentRunOpts, "onSessionId">,
    call: Call,
    /** The command a `runCommand` ran (a condition check records it). */
    command?: string,
  ): Promise<ExecutionResult> => {
    const step = config.telemetry?.phaseName ?? "step";
    const check = config.telemetry?.conditionCheck === true ? { command: command ?? "" } : undefined;
    // The workflow records this step's phase entry itself (`deferPhaseRecord`).
    const deferPhase = config.telemetry?.deferPhaseRecord === true;
    const skill = `${o.workflowName}:${step}`;
    const id = randomUUID();
    const started = await guard("start", step, async () => {
      const b = await bind();
      if (!b) return false;
      const stale = await o.store.executions.markStaleAsFailed(skill, b.triggerId, o.runId);
      if (stale > 0) o.log.warn("durable step re-run: marked its orphaned execution failed", { runId: o.runId, skill, stale });
      await o.store.executions.recordStart({
        id,
        triggerType: "webhook",
        triggerId: b.triggerId,
        skill,
        owner: b.owner,
        repo: b.repo ?? "",
        issueNumber: b.issueNumber,
        startedAt: new Date().toISOString(),
        workflowRunId: o.runId,
        ...(config.model ? { model: config.model } : {}),
      });
      return true;
    });

    // Session-id writes are fire-and-forget from the stream; the finish waits for them.
    let sessionWrite: Promise<unknown> = Promise.resolve();
    const onSessionId = (sessionId: string, transcriptPath?: string) => {
      opts.onSessionId?.(sessionId, transcriptPath);
      if (!started) return;
      sessionWrite = sessionWrite.then(() =>
        guard("session", step, () => o.store.executions.recordSessionId(id, sessionId, transcriptPath)),
      );
    };

    let result: ExecutionResult;
    try {
      result = await call(onSessionId);
    } catch (err) {
      // An executor never throws for a failed turn; this is a bug or an abort
      // surfacing as a throw. The row must not stay open either way.
      result = { success: false, output: "", error: (err as Error)?.message ?? String(err), turns: 0, durationMs: 0, stopReason: "error" };
      await finish(step, id, started, sessionWrite, result, deferPhase, check && { ...check, threw: true });
      throw err;
    }
    await finish(step, id, started, sessionWrite, result, deferPhase, check);
    return result;
  };

  const finish = async (
    step: string,
    id: string,
    started: boolean | undefined,
    sessionWrite: Promise<unknown>,
    r: ExecutionResult,
    deferPhase = false,
    check?: { command: string; threw?: boolean },
  ): Promise<void> => {
    // Cost accounting (decision 22): the per-step metric the YAML engine emits
    // per phase. The run's total is the SUM over its executions rows.
    recordExecutionMetrics("phase", {
      "workflow.name": o.workflowName,
      "phase.name": step,
      "workflow.run_id": o.runId,
      "workflow.engine": "durable",
      success: r.success,
      stop_reason: r.stopReason,
      durationMs: r.durationMs,
      costUsd: r.costUsd,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
    });
    if (!started) return;
    await sessionWrite;
    const error = r.error ? redactSecrets(r.error) : undefined;
    if (check) {
      // The YAML `_check` row: it RAN (a red gate is the loop working), the
      // verdict is the stop reason, the output is the only copy there is.
      const output = r.output ?? "";
      await guard("finish", step, async () => {
        await o.store.executions.recordFinish(id, {
          success: !check.threw,
          ...(check.threw ? { error } : {}),
          turns: 0,
          durationMs: r.durationMs,
          stopReason: check.threw ? "error_fatal" : r.success ? "condition_met" : "condition_not_met",
        });
        await o.store.executions.recordOutputText(
          id,
          redactSecrets(`$ ${check.command}\n\n${output.length > MAX_CHECK_OUTPUT ? output.slice(-MAX_CHECK_OUTPUT) : output}`),
        );
      });
      return;
    }
    await guard("finish", step, () =>
      o.store.executions.recordFinish(id, {
        success: r.success,
        error,
        turns: r.turns,
        durationMs: r.durationMs,
        sessionId: r.sessionId,
        costUsd: r.costUsd,
        inputTokens: r.inputTokens,
        cacheCreationInputTokens: r.cacheCreationInputTokens,
        cacheReadInputTokens: r.cacheReadInputTokens,
        outputTokens: r.outputTokens,
        apiDurationMs: r.apiDurationMs,
        stopReason: r.stopReason,
        cpuSeconds: r.cpuSeconds,
        peakMemoryBytes: r.peakMemoryBytes,
        memoryLimitBytes: r.memoryLimitBytes,
        extensionStatus: r.extensions,
        skillsStatus: r.skills,
      }),
    );
    if (deferPhase) return;
    await guard("phase", step, () =>
      o.store.runs.appendPhase(o.runId, step, {
        phase: step,
        timestamp: new Date().toISOString(),
        success: r.success,
        ...(error ? { summary: error } : {}),
      }),
    );
  };

  return {
    port(base: AgentPort): AgentPort {
      return {
        runAgent: (prompt, config, opts) => project(config, opts, (onSessionId) => base.runAgent(prompt, config, { ...opts, onSessionId })),
        runCommand: (spec, config, opts) =>
          project(config, opts, (onSessionId) => base.runCommand(spec, config, { ...opts, onSessionId }), commandText(spec)),
      };
    },
    session(handle: SandboxSessionHandle): SandboxSessionHandle {
      return {
        ...handle,
        hostAgentCwd: handle.hostAgentCwd,
        runAgent: (prompt, config, turn) =>
          project(config, turn, (onSessionId) => handle.runAgent(prompt, config, { ...turn, onSessionId })),
        runCommand: (spec, config, turn) =>
          project(config, turn, (onSessionId) => handle.runCommand(spec, config, { ...turn, onSessionId }), commandText(spec)),
        close: () => handle.close(),
      };
    },
  };
}
