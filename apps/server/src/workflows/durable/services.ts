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
 * - **assets / prompts:** the run's asset loader (the repo layer's, built by
 *   `repo-assets.ts`, when the run has one), and prompt snapshots
 *   (`prompts.ts`, decision 20) over it when a BlobStore is given, so a repo's
 *   prompt override is what gets snapshotted. Shell scripts (`ctx.bash(name,
 *   { script })`) are snapshotted the same way (`runs/<runId>/scripts/`).
 * - **baseConfig:** the deployment's executor config, tagged with the workflow
 *   name for telemetry and the per-run skill-bundle keys, plus the run's
 *   composed agent context when a repo layer applies, plus where its handoff
 *   docs live ({@link runAssetsConfig}), read from the frozen input vars.
 *
 * Approvals, admission and notify are slice 4, beside the bridge that owns
 * `workflow_runs` and `workflow_approvals`. A workflow that reaches one of them
 * before then fails loudly in `context.ts`.
 */

import { fileVerdictReader } from "../handlers/verdict-reader.js";
import { noopLogger, type AgentPort, type AgentRunOpts, type AssetLoader, type ExecutionResult, type ExecutorConfig, type LoggerPort } from "lastlight-workflow-engine";
import type { Json, SandboxSessionPort, WorkflowDefinition, WorkflowServices } from "lastlight-workflow-engine/durable";
import { executeAgent, executeCommand } from "../../engine/agent-executor.js";
import type { SandboxFactory } from "../../sandbox/sandbox.js";
import type { BlobStore } from "../../storage/blob-store.js";
import { logger } from "../../logging/logger.js";
import { durableGitAccess } from "./git-access.js";
import { blobCodec, redaction } from "./middleware.js";
import { promptSnapshots, scriptSnapshots, type PromptSnapshots } from "./prompts.js";
import { executionsProjection, type ProjectionStore } from "./projection.js";
import { parkCheckpoints, runWorkspace } from "./workspace.js";
import { stepSpans } from "./telemetry.js";
import { sandboxSessionPort } from "./sessions.js";
import { buildAssetIssueKey } from "../../state/build-assets.js";
import { runTarget } from "../run-target.js";
import { isNotesDir } from "../../engine/claude-code/publish-notes.js";
import { claudeCodePromptContext } from "../../engine/claude-code/model-ref.js";
import { harvestFixMarkers } from "../../engine/fix-harvest.js";
import { PR_HARVEST_HOOK } from "./lib/fix-loop.js";
import { resolveReviewGitHubClient, reviewPoster, type PostReviewRunScope, type ReviewPostPlan } from "../handlers/post-review.js";
import { dismissUnpostedReviews, reviewGuardBaseline, type ReviewGuardTarget } from "../handlers/review-guard.js";
import { readReviewRecord, reviewRecorder, type ReviewRecordStore } from "../handlers/review-record.js";
import type { StateDb } from "../../state/db.js";
import { getRuntimeConfig } from "../../config/config.js";
import { agentLabelPolicy, issueActionEffects, type IssueActionsDeps } from "./lib/issue-actions.js";
import { harnessControlLabels } from "./lib/control-labels.js";
import { securityScanAnchorEffects } from "./lib/security-scan-anchor.js";
import { dependencyPrEffects } from "./lib/dependency-merge.js";
import { buildAutoMergeEffects } from "./lib/build-merge.js";
import { issueLabelEffects } from "./lib/issue-label.js";
import { isManagedRepo } from "../../managed-repos.js";
import type { GitHubClient } from "../../engine/github/github.js";
import {
  REVIEW_FANOUT_PLAN_EFFECT,
  REVIEW_LEDGER_EFFECT,
  REVIEW_GUARD_BASELINE_EFFECT,
  REVIEW_GUARD_EFFECT,
  REVIEW_PLAN_EFFECT,
  REVIEW_PUBLISH_EFFECT,
  REVIEW_SURVEY_EFFECT,
  type FanoutPlanArgs,
  type ReviewLedgerArgs,
  type ReviewGuardArgs,
  type ReviewPlanArgs,
  type ReviewSurveyArgs,
} from "./lib/review-effects.js";
import { type WorkflowStateStore } from "lastlight-workflow-engine";
import { renderPrompt, renderPromptValue } from "../../engine/screen/prompt-vars.js";
import { assertDeclaredAsset, type AppEffect } from "lastlight-workflow-engine/durable";
import { surveyUnitsBody, type UnitModelCall } from "../handlers/survey-units.js";

/**
 * The run's handoff-docs placement on its executor config: in server mode the store key (`buildAssetsKey`) and whether the
 * docs sit at the workspace root (`buildAssetsRelocated`, an `issueDir` the
 * dispatch made `../`-relative); in repo mode the run's own notes dir. Read
 * from the frozen input vars dispatch wrote (`issueDir`, `owner`, `repo`,
 * the number), so every execution of the run agrees with the first.
 */
export function runAssetsConfig(
  config: Pick<ExecutorConfig, "buildAssets">,
  workflowName: string,
  runId: string,
  vars: Record<string, Json>,
): Partial<ExecutorConfig> {
  const issueDir = typeof vars.issueDir === "string" ? vars.issueDir : undefined;
  if (!issueDir) return {};
  if (config.buildAssets === "server") {
    // The run's target from its frozen vars, as dispatch derived it.
    const target = runTarget({ issueNumber: vars.issueNumber, prNumber: vars.prNumber, triggerId: vars.triggerId });
    return {
      buildAssetsKey: {
        owner: String(vars.owner ?? ""),
        repo: String(vars.repo ?? ""),
        issueKey: buildAssetIssueKey(workflowName, target, runId),
      },
      buildAssetsRelocated: issueDir.startsWith("../"),
    };
  }
  return isNotesDir(issueDir) ? { notesDir: issueDir } : {};
}

/**
 * The sandbox profile dispatch froze into the run's vars (issue #179,
 * `sandboxProfile: { name, image }`), as the executor reads it. Absent or
 * malformed ⇒ the stock image.
 */
export function runSandboxProfileConfig(vars: Record<string, Json>): Pick<ExecutorConfig, "sandboxProfile"> {
  const p = vars.sandboxProfile;
  if (!p || typeof p !== "object" || Array.isArray(p)) return {};
  const { name, image } = p as Record<string, Json>;
  return typeof name === "string" && typeof image === "string" && name && image
    ? { sandboxProfile: { name, image } }
    : {};
}

/**
 * The workflow's pi configuration dispatch froze into the run's vars
 * (`piConfig`, harness-owned), as the executor reads it. Absent ⇒ none; the
 * orchestrator re-validates the shape (`readFrozenPiConfig`) per turn.
 */
export function runPiConfig(vars: Record<string, Json>): Pick<ExecutorConfig, "piConfig"> {
  const p = vars.piConfig;
  return p && typeof p === "object" && !Array.isArray(p) ? { piConfig: p } : {};
}

export interface WorkflowServicesDeps {
  def: WorkflowDefinition;
  /** The deployment's executor config: backend, state dir, sessions dir, OTel, … */
  config: ExecutorConfig;
  /** The run's asset loader: the operator's, or the run's repo layer over it (`repo-assets.ts`). */
  assets: AssetLoader;
  /**
   * The run's composed agent context when a repo layer applies
   * (`repo-assets.ts`), carried as `ExecutorConfig.agentContext`. Undefined ⇒
   * the executor composes the operator's.
   */
  agentContext?: string;
  /**
   * The run's repo-layer sandbox inputs (`repo-assets.ts`): dependency services
   * and their frozen bounds. Laid over every step's config.
   */
  repoExecutorConfig?: Pick<ExecutorConfig, "services" | "serviceBounds">;
  /** Run state store for prompt snapshots. Absent ⇒ prompts are read live. */
  blobs?: BlobStore;
  /**
   * The state store: the `executions` projection (one row per turn or command
   * a step ran, `projection.ts`) and a session's usage row. Absent ⇒ neither.
   * With `activity`, the record of the reviews the harness posts
   * (`handlers/review-record.ts`) that the review guard reads.
   */
  store?: ProjectionStore & Partial<Pick<StateDb, "activity">>;
  /** Test seam: replaces the executor (both agent turns and commands). */
  agent?: AgentPort;
  /** Test seam: a FakeSandbox factory for the executor and the sessions. */
  sandboxFactory?: SandboxFactory;
  /** Test seam: pr-review's `survey-units` model call (default: the real completion, `completeUnitCall`). */
  surveyCall?: UnitModelCall;
  /**
   * Sees every turn or command a step really runs (never a replay), outermost,
   * so it brackets the projection's own work: the evals harness's phase
   * windows and per-step results (`evals.ts`). Absent in production.
   */
  observe?: TurnObserver;
  log?: LoggerPort;
}

/** One executed turn or command, as {@link WorkflowServicesDeps.observe} sees it. */
export interface TurnObserver {
  start(step: string): void;
  end(step: string, result: ExecutionResult, config: ExecutorConfig): void;
}

/** `port` with every call bracketed by `observer` (the step is the call's `telemetry.phaseName`). */
export function observedPort<P extends Pick<AgentPort, "runAgent" | "runCommand">>(port: P, observer: TurnObserver | undefined): P {
  if (!observer) return port;
  const bracket = async (config: ExecutorConfig, call: () => Promise<ExecutionResult>): Promise<ExecutionResult> => {
    const step = config.telemetry?.phaseName ?? "step";
    observer.start(step);
    let result: ExecutionResult | undefined;
    try {
      result = await call();
      return result;
    } finally {
      observer.end(
        step,
        result ?? { success: false, output: "", error: "step threw", turns: 0, durationMs: 0, stopReason: "error" },
        config,
      );
    }
  };
  return {
    ...port,
    runAgent: (prompt, config, opts) => bracket(config, () => port.runAgent(prompt, config, opts)),
    runCommand: (spec, config, opts) => bracket(config, () => port.runCommand(spec, config, opts)),
  };
}

/** {@link issueActionEffects}, {@link issueLabelEffects} and {@link securityScanAnchorEffects} on the run config's GitHub client. */
function harnessIssueEffects(deps: { config: ExecutorConfig; store?: ProjectionStore; log?: LoggerPort }, workflowName: string): Record<string, AppEffect> {
  const log = deps.log ?? noopLogger;
  // Built on first use: a run that never writes to GitHub never builds one.
  let client: GitHubClient | undefined;
  const gh = () => (client ??= resolveReviewGitHubClient(deps.config));
  const lazy: IssueActionsDeps["github"] & Pick<GitHubClient, "addLabels"> = {
    addLabels: (...a) => gh().addLabels(...a),
    removeLabel: (...a) => gh().removeLabel(...a),
    ensureLabel: (...a) => gh().ensureLabel(...a),
    setIssueState: (...a) => gh().setIssueState(...a),
    postComment: (...a) => gh().postComment(...a),
    listIssueComments: (...a) => gh().listIssueComments(...a),
    createIssue: (...a) => gh().createIssue(...a),
    listIssuesCreatedSince: (...a) => gh().listIssuesCreatedSince(...a),
  };
  const botLogin = getRuntimeConfig()?.botLogin ?? "last-light[bot]";
  const runStartedAt = async (id: string) => (deps.store ? ((await deps.store.runs.getRun(id))?.startedAt ?? undefined) : undefined);
  // A mocked GitHub (an eval) has no managed list to consult and no real repo to protect.
  const managed = deps.config.githubApiBaseUrl ? () => true : isManagedRepo;
  return {
    ...dependencyPrEffects({
      github: {
        ...lazy,
        getPullRequest: (...a) => gh().getPullRequest(...a),
        enablePullRequestAutoMerge: (...a) => gh().enablePullRequestAutoMerge(...a),
        mergePullRequest: (...a) => gh().mergePullRequest(...a),
      },
      log,
      botLogin,
      runStartedAt,
      isManagedRepo: managed,
    }),
    ...buildAutoMergeEffects({
      github: {
        ...lazy,
        getPullRequest: (...a) => gh().getPullRequest(...a),
        enablePullRequestAutoMerge: (...a) => gh().enablePullRequestAutoMerge(...a),
      },
      log,
      botLogin,
      runStartedAt,
      isManagedRepo: managed,
    }),
    ...issueLabelEffects({ github: lazy, log }),
    ...securityScanAnchorEffects({ github: { listIssuesByLabel: (...a) => gh().listIssuesByLabel(...a) }, botLogin, log }),
    ...issueActionEffects({
      github: lazy,
      log,
      botLogin: getRuntimeConfig()?.botLogin ?? "last-light[bot]",
      runStartedAt: async (id) => (deps.store ? ((await deps.store.runs.getRun(id))?.startedAt ?? undefined) : undefined),
      // A mocked GitHub (an eval) has no managed list to consult and no real repo to protect.
      isManagedRepo: deps.config.githubApiBaseUrl ? () => true : isManagedRepo,
      labelPolicy: agentLabelPolicy(workflowName, harnessControlLabels()),
    }),
  };
}

/**
 * pr-review's post-review as app effects (`lib/review-effects.ts`): the
 * YAML engine's own `post-review` code (`reviewPoster`), scoped to the run
 * from its frozen vars (the template context the YAML handler reads), the
 * deployment's executor config (the checkout's host path, the GitHub client)
 * and the policy the port froze at dispatch.
 */
export function reviewEffects(
  deps: {
    config: ExecutorConfig;
    store?: ProjectionStore & Partial<Pick<StateDb, "activity">>;
    def?: Pick<WorkflowDefinition, "name" | "assets">;
    assets?: AssetLoader;
    prompts?: PromptSnapshots;
    surveyCall?: UnitModelCall;
  },
  run: { runId: string; vars: Record<string, Json> },
  /** Wraps a port in the `executions` projection (`projection.ts`): the survey's row, cost and phase entry. */
  project: (port: AgentPort) => AgentPort = (port) => port,
): Record<string, AppEffect> {
  const scope = (args?: ReviewPlanArgs): PostReviewRunScope => ({
    ctx: run.vars as unknown as PostReviewRunScope["ctx"],
    config: deps.config,
    taskId: typeof run.vars.taskId === "string" ? run.vars.taskId : "",
    ...(deps.store ? { store: deps.store as unknown as WorkflowStateStore, workflowId: run.runId } : {}),
    ...(args ? { reviewPolicy: args.policy, modelFor: () => args.summaryModel || undefined } : {}),
  });
  const guardTarget = (): ReviewGuardTarget | null => {
    const pr = typeof run.vars.prNumber === "number" ? run.vars.prNumber : typeof run.vars.issueNumber === "number" ? run.vars.issueNumber : 0;
    if (!(pr > 0)) return null;
    return {
      owner: String(run.vars.owner ?? ""),
      repo: String(run.vars.repo ?? ""),
      prNumber: pr,
      botLogin: getRuntimeConfig()?.botLogin ?? "last-light[bot]",
    };
  };
  // The state DB's record of the reviews the harness posts, shared by every
  // run (`handlers/review-record.ts`). Absent without a store.
  const recordStore: ReviewRecordStore | undefined =
    deps.store?.activity ? { activity: deps.store.activity, runs: deps.store.runs } : undefined;
  return {
    // The review guard (`handlers/review-guard.ts`): only post-review posts.
    [REVIEW_GUARD_BASELINE_EFFECT]: async () => {
      const target = guardTarget();
      if (!target) return { ids: [], since: new Date().toISOString() } as unknown as Json;
      return (await reviewGuardBaseline(resolveReviewGitHubClient(deps.config), target)) as unknown as Json;
    },
    [REVIEW_GUARD_EFFECT]: async ({ args }) => {
      const target = guardTarget();
      if (!target) return { rogue: [], dismissed: [] } as unknown as Json;
      const a = args as unknown as ReviewGuardArgs;
      const readRecord = recordStore ? () => readReviewRecord(recordStore, target, run.runId) : undefined;
      return (await dismissUnpostedReviews(resolveReviewGitHubClient(deps.config), target, a.baseline, a.after, readRecord)) as unknown as Json;
    },
    [REVIEW_PLAN_EFFECT]: async ({ args }) => {
      const target = guardTarget();
      const readRecord = recordStore && target ? () => readReviewRecord(recordStore, target, run.runId) : undefined;
      return (await reviewPoster({ ...scope(args as unknown as ReviewPlanArgs), ...(readRecord ? { readRecord } : {}) }).plan()) as unknown as Json;
    },
    [REVIEW_PUBLISH_EFFECT]: async ({ args }) => {
      const plan = args as unknown as ReviewPostPlan;
      const record = recordStore
        ? reviewRecorder(recordStore, { owner: plan.owner, repo: plan.repo, prNumber: plan.prNumber }, run.runId)
        : undefined;
      return (await reviewPoster(scope()).publish(plan, record)) as unknown as Json;
    },
    [REVIEW_LEDGER_EFFECT]: async ({ args }) => {
      const { ledger, hostRepoDir } = args as unknown as ReviewLedgerArgs;
      await reviewPoster(scope()).ledger(ledger, hostRepoDir ?? undefined);
      return null;
    },
    // `survey-units`: the YAML handler's body (`surveyUnitsBody`) behind an
    // agent port, so the projection writes the phase's executions row (model,
    // session id, summed cost) and its phase entry as for any turn. Degrades,
    // never fails; the step's signal (a cancel) aborts the calls in flight.
    [REVIEW_SURVEY_EFFECT]: async ({ args, signal }) => {
      const a = args as unknown as ReviewSurveyArgs;
      // An undeclared prompt fails the step like any agent step's (decision 9),
      // outside the degrade-don't-fail try below.
      if (deps.def?.assets) {
        assertDeclaredAsset({ workflow: deps.def.name, assets: deps.def.assets }, a.phase, "prompt", a.prompt);
      }
      let system: string | undefined;
      let promptError: unknown;
      try {
        const template = deps.prompts
          ? await deps.prompts.load(run.runId, a.prompt)
          : (deps.assets?.loadPromptTemplate(a.prompt) ?? "");
        system = renderPrompt(template, run.vars);
      } catch (err) {
        promptError = err;
      }
      const surveyPort: AgentPort = {
        runAgent: (_prompt, _config, opts) =>
          surveyUnitsBody(
            {
              config: deps.config,
              taskId: typeof run.vars.taskId === "string" ? run.vars.taskId : "",
              backend: deps.config.sandbox ?? "gondolin",
              owner: String(run.vars.owner ?? ""),
              repo: String(run.vars.repo ?? ""),
              ...(deps.surveyCall ? { callUnit: deps.surveyCall } : {}),
            },
            {
              name: a.phase,
              model: a.model || undefined,
              variant: a.variant || undefined,
              prompt: a.prompt,
              renderPrompt: () => {
                if (system === undefined) throw promptError instanceof Error ? promptError : new Error(String(promptError));
                return system;
              },
              deadlineSeconds: () => a.deadlineSeconds,
              concurrency: a.concurrency,
              cancel: signal,
            },
            opts.onSessionId ?? (() => {}),
          ),
        runCommand: () => Promise.reject(new Error("survey-units runs no command")),
      };
      const config: ExecutorConfig = {
        ...deps.config,
        ...(a.model ? { model: a.model } : {}),
        telemetry: { ...deps.config.telemetry, workflowName: deps.def?.name ?? "pr-review", phaseName: a.phase },
      };
      const result = await project(surveyPort).runAgent("", config, {});
      return { success: result.success, output: result.output ?? "", costUsd: result.costUsd ?? 0 };
    },
    // The resolved fan-out plan, onto `scratch.fanout[<phase>]` before any
    // branch runs (the YAML `resolveManifest`). `mergeScratch` is shallow, so
    // a sibling phase's plan is merged by hand.
    [REVIEW_FANOUT_PLAN_EFFECT]: async ({ args }) => {
      if (!deps.store) return null;
      const a = args as unknown as FanoutPlanArgs;
      const prev = ((await deps.store.runs.getRun(run.runId))?.scratch?.fanout ?? {}) as Record<string, unknown>;
      await deps.store.runs.mergeScratch(run.runId, {
        fanout: { ...prev, [a.phase]: { dynamic: true, planned: a.planned, truncated: a.truncated } },
      });
      return null;
    },
  };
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
  const exec = observedPort(projection ? projection.port(base) : base, deps.observe);
  // Checkpoints need a BlobStore; without one a lost workspace is simply re-cloned.
  const workspace = deps.blobs ? runWorkspace({ store: deps.blobs, runId: run.runId, log }) : undefined;
  /**
   * `opts` with the workspace's post-provision hook, which also HOLDS the
   * checkout for as long as the sandbox it provisioned is live: no checkpoint
   * or restore of that checkout runs until `release` (see `RunWorkspace.acquire`).
   */
  const withWorkspace = (opts: AgentRunOpts): { opts: AgentRunOpts; release: () => void } => {
    if (!workspace) return { opts, release: () => {} };
    const releases: Array<() => void> = [];
    return {
      opts: { ...opts, afterProvision: async (w) => void releases.push(await workspace.acquire(w)) },
      release: () => {
        for (const r of releases.splice(0)) r();
      },
    };
  };
  /** Run one turn or command, holding its checkout until its sandbox is disposed (the call settles after that). */
  const heldCall = async <T>(opts: AgentRunOpts, call: (opts: AgentRunOpts) => Promise<T>): Promise<T> => {
    const w = withWorkspace(opts);
    try {
      return await call(w.opts);
    } finally {
      w.release();
    }
  };

  const prompts = deps.blobs ? promptSnapshots(deps.blobs, (path) => deps.assets.loadPromptTemplate(path)) : undefined;
  const scripts = deps.blobs
    ? scriptSnapshots(deps.blobs, (path) => {
        if (!deps.assets.loadScript) throw new Error(`no script loader for "${path}"`);
        return deps.assets.loadScript(path);
      })
    : undefined;
  const sessionPort = sandboxSessionPort({ workflowName: def.name, store: deps.store, sandboxFactory: deps.sandboxFactory });
  const sessions: SandboxSessionPort = {
    open: async (req) => {
      const w = withWorkspace(withAccess(req.opts));
      let opened: Awaited<ReturnType<typeof sessionPort.open>>;
      try {
        opened = await sessionPort.open({ ...req, opts: w.opts });
      } catch (err) {
        w.release();
        throw err;
      }
      const handle = observedPort(projection ? projection.session(opened) : opened, deps.observe);
      if (!workspace) return handle;
      // The end of a session is a checkpoint (decision 17), taken once the
      // session's sandbox is gone: closing disposes it (`docker rm -f` stops
      // every process in the container, a background one an agent left
      // included; the host checkout stays), so no sandbox process can write
      // the checkout while host git snapshots it.
      return {
        ...handle,
        close: async () => {
          try {
            await handle.close();
          } finally {
            w.release();
          }
          await workspace.checkpoint(opened.hostAgentCwd);
        },
      };
    },
  };

  return {
    agent: {
      runAgent: (prompt, config, opts) => heldCall(withAccess(opts), (o) => exec.runAgent(prompt, config, o)),
      runCommand: (spec, config, opts) => heldCall(withAccess(opts), (o) => exec.runCommand(spec, config, o)),
    },
    assets: deps.assets,
    // The reviewer's `reviewer-verdict.md` fallback (`verdictFallback` turns).
    verdictReader: fileVerdictReader,
    // The turn hook a PR-scoped port names on its agent steps (`turnHook`):
    // the fix-marker harvest (`engine/fix-harvest.ts`), which
    // parses the fix family's marker lines, DRAINS the PR journal and READS
    // the push gate onto `scratch.fixMarkers`, from the run row's checkout,
    // inside the agent step, so a replay never drains twice. Fix-shaped is the
    // definition's `policy.prFixShaped`.
    ...(deps.store
      ? {
          turnHooks: {
            [PR_HARVEST_HOOK]: async ({ step, result }) =>
              ((await harvestFixMarkers(deps.store!, run.runId, def.name, step, result.output, {
                wantsMarkers: def.policy.prFixShaped === true,
              })) ?? null) as unknown as Json,
          },
        }
      : {}),
    effects: {
      ...reviewEffects({ ...deps, ...(prompts ? { prompts } : {}) }, run, (port) => observedPort(projection ? projection.port(port) : port, deps.observe)),
      // The harness's writes for read-only turns (labels, close, a comment, a
      // spec). Boot lays its own over these with the transport's client; this
      // copy is what an eval run (a mocked GitHub) gets.
      ...harnessIssueEffects(deps, def.name),
    },
    ...(prompts ? { prompts } : {}),
    ...(scripts ? { scripts } : {}),
    sessions,
    // Spans outermost (they cover the whole body), then redaction ahead of the
    // codec, so the codec only writes redacted values (decision 22). Without a
    // BlobStore, outputs stay inline in the engine.
    middleware: [
      ...(deps.store ? [stepSpans({ runId: run.runId, workflowName: def.name, parent: () => deps.store!.runs.getRun(run.runId).then((r) => r ?? undefined) })] : []),
      ...(workspace ? [parkCheckpoints(workspace)] : []),
      redaction(),
      ...(deps.blobs ? [blobCodec(deps.blobs, run.runId)] : []),
    ],
    log,
    // A claude-code step has no GitHub tools: its prompt must not ask it to
    // publish its notes (repo mode: the orchestrator publishes them after the
    // turn). The retired YAML runner's `promptContextFor`, on the run's frozen
    // `externalizeArtifacts`.
    // Every var an agent prompt renders is wrapped in untrusted-content markers
    // unless it is on the trusted list (`engine/screen/prompt-vars.ts`).
    promptValue: renderPromptValue,
    promptContext: (model) => claudeCodePromptContext(model, run.vars.externalizeArtifacts === true ? "server" : "repo"),
    baseConfig: () => ({
      ...deps.config,
      ...runAssetsConfig(deps.config, def.name, run.runId, run.vars),
      ...(deps.agentContext !== undefined ? { agentContext: deps.agentContext } : {}),
      ...deps.repoExecutorConfig,
      ...runSandboxProfileConfig(run.vars),
      ...runPiConfig(run.vars),
      telemetry: { ...deps.config.telemetry, workflowName: def.name },
    }),
  };
}
