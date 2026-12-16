/**
 * Running ONE built-in durable workflow to completion, in process, for the
 * evals harness (#435 Phase 3, `docs/plans/durable-workflows/06-evals-dashboard.md`).
 *
 * The run is real: the same OpenWorkflow engine adapter, `DurableRuntime`,
 * port definition and `createWorkflowServices` production builds, over a
 * fresh `:memory:` StateDb (its `ow_*` tables, the run's `workflow_runs` row
 * and its `executions` projection). The engine is driven by `tick()` until
 * the run finishes; nothing polls in the background.
 *
 * The deviations from production are the two the YAML evals entry
 * (`runWorkflow`) already made, and nothing else:
 *
 * - **No dispatch.** The caller builds the run's vars itself, as it built the
 *   YAML template context, and its option layer comes from the port's own
 *   `configLayer` over the caller's effective config.
 * - **Gates off.** The approval map is empty, so no port reaches
 *   `ctx.approval`; there is no approvals or admission service, so a run
 *   that would park fails loudly instead of hanging.
 *
 * There is no BlobStore: prompts are read live (a run never outlives the
 * process that started it, so a snapshot buys nothing) and there are no
 * workspace checkpoints, which would otherwise rebuild a lost workspace by
 * cloning from GitHub.
 */

import { randomUUID } from "node:crypto";
import type { AgentPort, ExecutionResult, ExecutorConfig, PhaseResult } from "lastlight-workflow-engine";
import type { Json, WorkflowDefinition, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { effectiveGate, getSandboxTimeouts } from "../../config/config.js";
import { logger } from "../../logging/logger.js";
import { qaImageAvailable } from "../../sandbox/images.js";
import { StateDb } from "../../state/db.js";
import { loadPromptTemplate, loadScript, resolveSkillPaths } from "../loader.js";
import type { RunRepoConfig } from "../repo-run-config.js";
import { OpenWorkflowEngine } from "./engine/index.js";
import { repoLayerResolver } from "./repo-assets.js";
import { DurableRuntime } from "./runtime.js";
import { createWorkflowServices, type TurnObserver } from "./services.js";
import { builtInDurableWorkflows, configOptionLayer, type DurableConfigView } from "./workflows/index.js";

const log = logger("durable-evals");

/** How often the driver re-reads the run while a step is in flight. */
const POLL_MS = 200;

export interface DurableEvalHooks {
  /** A turn or command started (the step's name, as its executions row and session stamp carry it). */
  onStepStart?(step: string): void | Promise<void>;
  onStepEnd?(step: string, result: PhaseResult): void | Promise<void>;
}

export interface DurableEvalRequest {
  /** A built-in port's name (`issue-triage`, `pr-review`, …). */
  workflow: string;
  /** The run's vars: the template context the caller built (owner, repo, taskId, …). Must be JSON. */
  vars: Record<string, unknown>;
  /**
   * The run's effective config, as dispatch hands it to the port's
   * `configLayer`. `approval` is forced empty (gates off); an absent `gate`
   * is the operator's (or the repo layer's) effective budget, and a repo
   * layer's models, variants, fix and review apply as dispatch applies them.
   */
  config: DurableConfigView;
  /** Option layers over the config layer (an eval arm's overrides), lowest precedence first. */
  optionLayers?: readonly unknown[];
  /** The deployment's executor config: sandbox, state and sessions dirs, the fake GitHub's URL. */
  executorConfig: ExecutorConfig;
  /** The target repo's resolved `.lastlight/` layer: its assets and agent context back the run. */
  repoConfig?: RunRepoConfig;
  hooks?: DurableEvalHooks;
  /** The `workflow_runs` id. Default: a fresh uuid. */
  runId?: string;
  /** Test seam: the agent port in place of the executor. */
  agent?: AgentPort;
}

export interface DurableEvalResult {
  runId: string;
  /** The run finished and its outcome did not report failure. */
  success: boolean;
  /** Why it did not succeed: the outcome's summary, or the engine's error. */
  error?: string;
  /**
   * A deliberate BLOCKED verdict (a `contains_BLOCKED` rule, e.g. build's
   * guardrails), which a harness scores as a measured outcome, not an error.
   */
  blocked: boolean;
  /** Every turn or command the run executed, in order, YAML `PhaseResult`-shaped, plus the model it ran on. */
  phases: Array<PhaseResult & { model?: string }>;
  /** The run's scratch when it finished (pr-review's ledger and coverage). */
  scratch: Record<string, unknown>;
  outcome?: WorkflowOutcome;
}

/** The registered built-in port named `name`, if any. */
export function getDurableWorkflow(name: string): WorkflowDefinition | undefined {
  return builtInDurableWorkflows.find((d) => d.name === name);
}

/** Run `req.workflow` to completion and report what it did. Throws only for a harness error (unknown workflow, a run that parked). */
export async function runDurableWorkflow(req: DurableEvalRequest): Promise<DurableEvalResult> {
  const def = getDurableWorkflow(req.workflow);
  if (!def) throw new Error(`no built-in durable workflow named "${req.workflow}"`);
  const runId = req.runId ?? randomUUID();
  // What dispatch would have frozen into the vars and handed the config
  // layer, for a caller that built its own context: the effective gate budget
  // and the sandbox timeouts (`runWorkflow` backfills the same two), and the
  // repo layer's effective maps over the caller's.
  const gate = req.config.gate ?? req.repoConfig?.gate ?? effectiveGate();
  const t = getSandboxTimeouts();
  const vars = JSON.parse(
    JSON.stringify({
      gate,
      timeouts: { agentSeconds: t.agentTimeoutSeconds, commandSeconds: t.commandTimeoutSeconds, untilBashSeconds: t.untilBashTimeoutSeconds },
      ...req.vars,
    }),
  ) as Record<string, Json>;
  const configView: DurableConfigView = {
    ...req.config,
    models: req.repoConfig?.models ?? req.config.models,
    variants: req.repoConfig?.variants ?? req.config.variants,
    ...(req.repoConfig?.fix && !req.config.fix ? { fix: req.repoConfig.fix } : {}),
    ...(req.repoConfig?.review && !req.config.review ? { review: req.repoConfig.review } : {}),
    gate,
    approval: {},
  };

  const phases: DurableEvalResult["phases"] = [];
  const pending: Promise<unknown>[] = [];
  const observe: TurnObserver = {
    start: (step) => {
      if (req.hooks?.onStepStart) pending.push(Promise.resolve(req.hooks.onStepStart(step)).catch(() => {}));
    },
    end: (step, r: ExecutionResult, config) => {
      const row: DurableEvalResult["phases"][number] = {
        phase: step,
        success: r.success,
        output: r.output ?? "",
        ...(r.error ? { error: r.error } : {}),
        ...(r.stopReason ? { stopReason: r.stopReason } : {}),
        ...(config.model ? { model: config.model } : {}),
      };
      phases.push(row);
      if (req.hooks?.onStepEnd) pending.push(Promise.resolve(req.hooks.onStepEnd(step, row)).catch(() => {}));
    },
  };

  const globalAssets = {
    loadPromptTemplate: (p: string) => loadPromptTemplate(p),
    resolveSkillPaths: (names: readonly string[]) => resolveSkillPaths(names),
    loadScript: (name: string) => loadScript(name),
  };
  // The repo layer, resolved by the caller just now: its assets over the
  // operator's, and the agent context composed once for the run.
  const layer = req.repoConfig?.assetRoot ? repoLayerResolver(req.repoConfig.assetRoot, req.repoConfig.repo, log) : undefined;
  let agentContext: string | undefined;
  if (layer) {
    try {
      agentContext = layer.resolver.loadAgentContext();
    } catch (err: unknown) {
      log.warn("Could not compose the run's agent context", { repo: req.repoConfig?.repo, err });
    }
  }

  const db = await StateDb.open(":memory:");
  const engine = new OpenWorkflowEngine(db, { log });
  try {
    const runtime = new DurableRuntime(
      engine,
      (d, run) => ({
        ...createWorkflowServices(
          {
            def: d,
            config: req.executorConfig,
            assets: layer?.assets ?? globalAssets,
            ...(agentContext !== undefined ? { agentContext } : {}),
            store: db,
            ...(req.agent ? { agent: req.agent } : {}),
            observe,
            log,
          },
          run,
        ),
        host: { sandbox: req.executorConfig.sandbox ?? "gondolin", qaImageAvailable },
      }),
      { store: db },
    );
    runtime.register(def);

    // The row the projection, the turn hooks and post-review's scratch write
    // to. No `engine` mark: it is bookkeeping, never admitted or resumed.
    const owner = typeof vars.owner === "string" ? vars.owner : undefined;
    const repo = typeof vars.repo === "string" ? vars.repo : undefined;
    const number = typeof vars.issueNumber === "number" && vars.issueNumber > 0 ? vars.issueNumber : undefined;
    await db.runs.createRun({
      id: runId,
      workflowName: def.name,
      triggerId: `${owner ?? ""}/${repo ?? ""}${number ? `#${number}` : ""}`,
      owner,
      repo,
      issueNumber: number,
      currentPhase: "running",
      status: "running",
      context: { taskId: vars.taskId, eval: true },
      startedAt: new Date().toISOString(),
    } as Parameters<StateDb["runs"]["createRun"]>[0]);

    const configLayer = configOptionLayer(def.name, configView);
    const { engineRunId } = await runtime.start(def.name, {
      runId,
      vars,
      optionLayers: [...(configLayer ? [configLayer] : []), ...(req.optionLayers ?? [])],
    });

    const snap = await settle(engine, engineRunId);
    await Promise.all(pending);
    const scratch = ((await db.runs.getRun(runId))?.scratch ?? {}) as Record<string, unknown>;
    if (snap.status === "parked") {
      throw new Error(`durable eval run of "${def.name}" parked (gates are off, so it waited on something the harness cannot answer)`);
    }
    const outcome = snap.status === "completed" ? (snap.output as WorkflowOutcome | null | undefined) ?? undefined : undefined;
    const success = snap.status === "completed" && outcome?.success !== false;
    const error = success ? undefined : (outcome?.summary ?? snap.error ?? `run ${snap.status}`);
    return {
      runId,
      success,
      ...(error ? { error } : {}),
      blocked: !success && /\bBLOCKED\b/.test(outcome?.summary ?? ""),
      phases,
      scratch,
      ...(outcome ? { outcome } : {}),
    };
  } finally {
    await engine.stop().catch((err: unknown) => log.warn("durable eval engine stop failed", { runId, err }));
    await db.close().catch(() => {});
  }
}

/** Tick until the run is neither pending nor running. A step can run for many minutes: no deadline. */
async function settle(engine: OpenWorkflowEngine, runId: string) {
  for (;;) {
    const snap = await engine.snapshot(runId);
    if (snap && snap.status !== "running" && snap.status !== "pending") return snap;
    await engine.tick();
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
