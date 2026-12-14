/**
 * The {@link WorkflowServices} core supplies to a durable workflow (#435).
 *
 * - **agent:** `executeAgent` / `executeCommand`, the same executor every YAML
 *   phase uses, so the token mint, the per-turn model credential, redaction and
 *   the sandbox bracket are unchanged. The step's abort `signal` is forwarded
 *   (slice 2a). `githubAccess` is replaced by the full access the workflow's
 *   policy implies (`git-access.ts`): the kernel only knows owner, repo and
 *   profile.
 * - **executions:** a projection row per turn or command (`projection.ts`).
 * - **sessions:** `ctx.sandboxSession` over `withAgentSession` (`sessions.ts`),
 *   with the same access substitution at open.
 * - **assets / prompts:** the run's asset loader, and prompt snapshots
 *   (`prompts.ts`, decision 20) when a BlobStore is given.
 * - **baseConfig:** the deployment's executor config, tagged with the workflow
 *   name for telemetry and the per-run skill-bundle keys.
 *
 * Approvals, admission and notify are slice 4, beside the bridge that owns
 * `workflow_runs` and `workflow_approvals`. A workflow that reaches one of them
 * before then fails loudly in `context.ts`.
 */

import type { AgentPort, AgentRunOpts, AssetLoader, ExecutorConfig, LoggerPort } from "lastlight-workflow-engine";
import type { Json, SandboxSessionPort, WorkflowDefinition, WorkflowServices } from "lastlight-workflow-engine/durable";
import { executeAgent, executeCommand } from "../../engine/agent-executor.js";
import type { SandboxFactory } from "../../sandbox/sandbox.js";
import type { BlobStore } from "../../storage/blob-store.js";
import { logger } from "../../logging/logger.js";
import { durableGitAccess } from "./git-access.js";
import { blobCodec, redaction } from "./middleware.js";
import { promptSnapshots } from "./prompts.js";
import { executionsProjection, type ProjectionStore } from "./projection.js";
import { sandboxSessionPort } from "./sessions.js";

export interface WorkflowServicesDeps {
  def: WorkflowDefinition;
  /** The deployment's executor config: backend, state dir, sessions dir, OTel, … */
  config: ExecutorConfig;
  assets: AssetLoader;
  /** Run state store for prompt snapshots. Absent ⇒ prompts are read live. */
  blobs?: BlobStore;
  /**
   * The state store: the `executions` projection (one row per turn or command
   * a step ran, `projection.ts`) and a session's usage row. Absent ⇒ neither.
   */
  store?: ProjectionStore;
  /** Test seam: replaces the executor (both agent turns and commands). */
  agent?: AgentPort;
  /** Test seam: a FakeSandbox factory for the executor and the sessions. */
  sandboxFactory?: SandboxFactory;
  log?: LoggerPort;
}

/** The executor as an {@link AgentPort}, forwarding every per-call option. */
export function executorAgentPort(sandboxFactory?: SandboxFactory): AgentPort {
  return {
    runAgent: (prompt, config, opts) => executeAgent(prompt, config, { ...opts, sandboxFactory }),
    runCommand: (spec, config, opts) => executeCommand(spec, config, { ...opts, sandboxFactory }),
  };
}

/**
 * The services for ONE run. Built per execution by the runtime, so the run's
 * id and frozen vars are in scope for every call (an `AgentPort` call carries
 * neither).
 */
export function createWorkflowServices(
  deps: WorkflowServicesDeps,
  run: { runId: string; vars: Record<string, Json> },
): WorkflowServices {
  const { def } = deps;
  const base = deps.agent ?? executorAgentPort(deps.sandboxFactory);

  /** The full access for a turn that asked for one; a turn that asked for none stays without. */
  const withAccess = (opts: AgentRunOpts): AgentRunOpts =>
    opts.githubAccess
      ? {
          ...opts,
          githubAccess: durableGitAccess({
            policy: def.policy,
            runId: run.runId,
            vars: run.vars,
            profile: opts.githubAccess.profile,
          }),
        }
      : opts;

  const log = deps.log ?? logger("durable");
  const projection = deps.store
    ? executionsProjection({ store: deps.store, runId: run.runId, workflowName: def.name, log })
    : undefined;
  const exec = projection ? projection.port(base) : base;

  const sessionPort = sandboxSessionPort({ workflowName: def.name, store: deps.store, sandboxFactory: deps.sandboxFactory });
  const sessions: SandboxSessionPort = {
    open: async (req) => {
      const handle = await sessionPort.open({ ...req, opts: withAccess(req.opts) });
      return projection ? projection.session(handle) : handle;
    },
  };

  return {
    agent: {
      runAgent: (prompt, config, opts) => exec.runAgent(prompt, config, withAccess(opts)),
      runCommand: (spec, config, opts) => exec.runCommand(spec, config, withAccess(opts)),
    },
    assets: deps.assets,
    ...(deps.blobs ? { prompts: promptSnapshots(deps.blobs, (path) => deps.assets.loadPromptTemplate(path)) } : {}),
    sessions,
    // Redaction ahead of the codec, so the codec only writes redacted values
    // (decision 22). Without a BlobStore, outputs stay inline in the engine.
    middleware: deps.blobs ? [redaction(), blobCodec(deps.blobs, run.runId)] : [redaction()],
    log,
    baseConfig: () => ({
      ...deps.config,
      telemetry: { ...deps.config.telemetry, workflowName: def.name },
    }),
  };
}
