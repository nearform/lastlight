/**
 * `DurableRuntime`: code-defined workflows on the durable engine (#435).
 *
 * It registers each `defineWorkflow` definition with the engine adapter and,
 * for every execution of a run, builds a fresh `WorkflowContext` over the
 * engine's step port and the services core supplies for that run.
 *
 * - **Run identity.** `ctx.runId` is the `workflow_runs` id, carried in the
 *   engine input, never OpenWorkflow's own run id. A run is started with the
 *   `workflow_runs` id as its idempotency key, so one row maps to exactly one
 *   engine run however many times dispatch is retried.
 * - **Live in this process while it executes** (`live-runs.ts`): from the
 *   start of each execution until it and every step body it started have
 *   settled, so a superseding review waits for it to stop and a reused
 *   workspace is not reset under it. A parked run is not live (nothing of it
 *   runs). The worker runs in the server process, the only one (Postgres
 *   included), so this process-local registry sees every execution.
 * - **Options are resolved once, here** (decision 20): defaults, then each
 *   layer in order, validated and frozen into the run input. An execution
 *   reads them back from the input and never re-resolves, so a run parked for
 *   days resumes under the options it started with.
 *
 * `bootDurable` (`boot.ts`) constructs the one runtime on every boot.
 */

import {
  createWorkflowContext,
  resolveWorkflowOptions,
  type Json,
  type WorkflowDefinition,
  type WorkflowInput,
  type WorkflowServices,
  type DurableStep,
  type StepFn,
  type StepRunOptions,
} from "lastlight-workflow-engine/durable";
import type { StateDb } from "../../state/db.js";
import type { OpenWorkflowEngine } from "./engine/index.js";
import { recordRunTrace } from "./telemetry.js";
import { deriveSubjectVars } from "../subject-vars.js";
import { markRunLive } from "../live-runs.js";

/** What the engine stores as a run's input. */
export interface DurableRunInput {
  /** The `workflow_runs` id. */
  runId: string;
  input: WorkflowInput;
}

/** Services for one run of `def`. Called once per execution, before the workflow body. */
export type ServicesFactory = (
  def: WorkflowDefinition,
  run: { runId: string; vars: Record<string, Json> },
) => WorkflowServices | Promise<WorkflowServices>;

export interface StartRequest {
  /** The `workflow_runs` id this run belongs to. Also the idempotency key. */
  runId: string;
  /** Template variables (owner, repo, issueNumber, branch, taskId, …). Must be JSON. */
  vars: Record<string, Json>;
  /** Option layers, lowest precedence first (operator, repo, eval arm). */
  optionLayers?: readonly unknown[];
}

/**
 * The step port, with each step BODY holding the run live (`live-runs.ts`)
 * until it settles. The execution's own registration is not enough: on a
 * cancel the engine races a step against its abort signal and the execution
 * ends at once, while the body (a sandbox turn being killed and disposed) is
 * still running. The supersede wait and `prePopulateWorkspace`'s guard must
 * see the run live until that body has actually stopped. Registrations are
 * counted, so the two nest.
 */
function liveStep(step: DurableStep, runId: string): DurableStep {
  return {
    run<T>(name: string, fn: StepFn<T>, opts: StepRunOptions): Promise<T> {
      return step.run<T>(
        name,
        async (env) => {
          const release = markRunLive(runId);
          try {
            return await fn(env);
          } finally {
            release();
          }
        },
        opts,
      );
    },
    waitForSignal: (name, signal, timeout) => step.waitForSignal(name, signal, timeout),
    sleep: (name, duration) => step.sleep(name, duration),
  };
}

export class DurableRuntime {
  private readonly defs = new Map<string, WorkflowDefinition>();

  constructor(
    readonly engine: OpenWorkflowEngine,
    private readonly services: ServicesFactory,
    private readonly opts: {
      /** Where the run's trace coordinates go (the `workflow_runs` row). Absent ⇒ no run span. */
      store?: Pick<StateDb, "runs">;
      /**
       * Called after every execution of a run exits: it finished, failed,
       * parked or will retry. The engine records which only after the function
       * returns, so the call is deferred a turn; the bridge reads the engine's
       * snapshot to tell them apart. Never awaited by the engine.
       */
      onExecutionEnd?: (e: { runId: string; engineRunId: string }) => void;
    } = {},
  ) {}

  /** Register a definition. Every definition must be registered before the worker starts. */
  register(def: WorkflowDefinition): void {
    if (this.defs.has(def.name)) throw new Error(`durable workflow "${def.name}" is already registered`);
    this.defs.set(def.name, def);
    this.engine.register(def.name, def.version, async (step, run) => {
      const { runId, input: stored } = run.input as unknown as DurableRunInput;
      // The subject vars (`subjectRef`, …) are worked out from the stored vars
      // on every execution rather than stored, so a run parked across a deploy
      // or retried from its old input still renders them (#501).
      const input = { ...stored, vars: { ...stored.vars, ...deriveSubjectVars(stored.vars) } };
      // Live for the whole execution (see `liveStep` for why a step also holds it).
      const release = markRunLive(runId);
      try {
        const ctx = createWorkflowContext({
          step: liveStep(step, runId),
          services: await this.services(def, { runId, vars: input.vars }),
          runId,
          input,
          // A step naming a prompt or skill the definition does not declare fails (decision 9).
          ...(def.assets ? { declared: { workflow: def.name, assets: def.assets } } : {}),
        });
        return (await def.run(ctx)) as unknown as Json;
      } finally {
        release();
        const onEnd = this.opts.onExecutionEnd;
        if (onEnd) setTimeout(() => onEnd({ runId, engineRunId: run.id }), 0);
      }
    });
  }

  definition(name: string): WorkflowDefinition | undefined {
    return this.defs.get(name);
  }

  /** Every registered definition. */
  definitions(): WorkflowDefinition[] {
    return [...this.defs.values()];
  }

  /**
   * Resolve the run's options and start it. Returns the engine's run id and
   * the input it stored. Starting the same `runId` again returns the same
   * engine run.
   */
  async start(name: string, req: StartRequest): Promise<{ engineRunId: string; input: WorkflowInput }> {
    const def = this.defs.get(name);
    if (!def) throw new Error(`durable workflow "${name}" is not registered`);
    if (!req.runId) throw new Error(`durable workflow "${name}": a run needs its workflow_runs id`);
    const options = resolveWorkflowOptions(def, req.optionLayers ?? []) as Record<string, Json>;
    // Round-tripped like the options: an execution must read back exactly what
    // the first one saw, and a value that is not JSON would not survive the store.
    const vars = JSON.parse(JSON.stringify(req.vars)) as Record<string, Json>;
    const input: WorkflowInput = { vars, options };
    const runInput: DurableRunInput = { runId: req.runId, input };
    // Before the engine run exists, so the first step's span has a parent.
    if (this.opts.store) {
      await recordRunTrace(this.opts.store, {
        runId: req.runId,
        workflowName: name,
        owner: typeof vars.owner === "string" ? vars.owner : undefined,
        repo: typeof vars.repo === "string" ? vars.repo : undefined,
      });
    }
    const engineRunId = await this.engine.start(name, runInput as unknown as Json, { idempotencyKey: req.runId });
    return { engineRunId, input };
  }
}
