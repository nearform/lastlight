import { reviewLedgerContext } from "../engine/pr-decisions.js";
import type {
  ExecutorConfig,
  GitAccessProfile,
  GitSandboxAccess,
} from "../engine/github/profiles.js";
import type { StateDb } from "../state/db.js";
import type { PhaseHistoryEntry } from "../state/db.js";
import type { ModelConfig, VariantConfig } from "../config/config.js";
import { resolveModel, resolveVariant, getBotName, effectiveGate, getSandboxTimeouts } from "../config/config.js";
import type { RunExecutorConfig } from "../engine/executors/orchestrator.js";
import { logger } from "../logging/logger.js";
import type { AgentWorkflowDefinition } from "./schema.js";
import {
  createAssetResolver,
  getAssetLayers,
  getDisabledAssets,
  loadPromptTemplate,
  makeLayer,
  resolveSkillPaths,
  type AssetResolver,
} from "./loader.js";
import { renderTemplate, type TemplateContext } from "./templates.js";
import { claudeCodePromptContext } from "../engine/claude-code/model-ref.js";
import type { RunRepoConfig } from "./simple.js";
import { gitAccessFor, isPerTargetRecreate } from "./target-policy.js";
import { qaImageAvailable, SANDBOX_IMAGE_QA } from "../sandbox/images.js";
import { executeAgent, executeCommand } from "../engine/agent-executor.js";
import { listRunningContainers } from "../admin/docker.js";
import { withSpan, recordExecutionMetrics, recordError } from "../telemetry/index.js";
import type { Span } from "@opentelemetry/api";
import { isTerminated, type PhaseRunContext } from "./phase-executor.js";
import { runWorkflowCore } from "lastlight-workflow-engine";
import type {
  EnginePorts,
  EngineSpan,
  ExecutionResult,
  ObservabilityPort,
  PhaseReporter,
  PhaseResolver,
  PhaseResult,
  ReportStepOpts,
  StepStatus,
  ProgressStep,
  WorkflowResult,
} from "lastlight-workflow-engine";
import { makePostReviewHandler } from "./handlers/post-review.js";
import {
  REVIEW_TRIAGE_SCRATCH_KEY,
  reviewTriageSeed,
  type ReviewTriageScratch,
} from "../engine/review-triage.js";
import { makeFanoutHandler } from "./handlers/fanout.js";
import { makeSurveyUnitsHandler } from "./handlers/survey-units.js";
import { fileVerdictReader } from "./handlers/verdict-reader.js";
import { QuotaExceededError } from "../sandbox/k8s/quota.js";
import type { ProgressReporter } from "../notify/types.js";
import { collapseDetail } from "../notify/render.js";
import { markRunLive } from "./live-runs.js";
import type { StoredNotice } from "../notify/stored-notice.js";
import { nextNotBefore } from "./usage-wait.js";
import { deriveSubjectVars } from "./subject-vars.js";

// `isTerminated` used to live here; re-exported for API stability.
export { isTerminated };
export type { PhaseResult, WorkflowResult };

const repoConfigLog = logger("repo-config");

/**
 * Map of approval gate name → enabled. Gate names are arbitrary strings
 * declared in YAML (`phase.approval_gate`, `phase.loop.approval_gate`); a
 * gate pauses only if the corresponding key is `true` here.
 */
export type ApprovalGateConfig = Record<string, boolean>;

export interface RunnerCallbacks {
  onPhaseStart?: (phase: string) => Promise<void>;
  onPhaseEnd?: (phase: string, result: PhaseResult) => Promise<void>;
  /**
   * Post a one-off comment to whichever surface triggered the run. Resolves to
   * where it landed when that is a GitHub issue/PR or a Jira ticket, so a caller
   * can retract or edit that comment later — the enqueue ack does this (issue
   * #244). Resolves to `void` for Slack and for any post that failed; callers
   * posting a permanent comment ignore it.
   */
  postComment?: (body: string) => Promise<StoredNotice | void>;
  /**
   * In-place "task list" progress surface. When set (workflows that opt in via
   * `status_checklist: true`), the runner drives this instead of posting a new
   * comment per phase. When unset, the runner falls back to `postComment`.
   */
  reporter?: ProgressReporter;
  /**
   * Fires once the workflow_runs row is known. Used by the Slack dispatch path
   * to post the "Starting <skill>" reply with a deep link to the run.
   */
  onRunStart?: (runId: string) => Promise<void>;
  /**
   * Public base URL of the admin dashboard (`config.publicUrl`). When set, the
   * progress checklist embeds a live-run deep link in its meta. Undefined when
   * no public URL is configured (the link is simply omitted).
   */
  publicUrl?: string;
}

/**
 * The permission profile this workflow's GitHub token is minted against.
 *
 * A map lookup over each workflow's own `git_access` key, defaulting to `read`
 * for a name the loader has never heard of (every in-process handler). This was
 * a `switch` over literal names until issue #368 — see `./target-policy.js` for
 * why that could not be, and the schema for what each profile buys.
 *
 * The signature is unchanged from that switch, so no call site plumbs a
 * definition through.
 */
export function gitAccessProfileForWorkflow(workflowName: string): GitAccessProfile {
  return gitAccessFor(workflowName);
}

export function gitSandboxAccessForWorkflow(
  workflowName: string,
  owner: string,
  repo: string,
  prePopulateBranch?: string,
  runId?: string,
  baseBranch?: string,
  headFetchRef?: string,
): GitSandboxAccess {
  const profile = gitAccessProfileForWorkflow(workflowName);
  return {
    owner,
    repo,
    profile,
    // Never forward the App PEM into sandboxes. The harness already mints a
    // profile-scoped token and forwards it as GITHUB_TOKEN, so the agent gets
    // github tools in static-token mode without the App private key ever
    // entering the sandbox.
    allowMcpAppAuth: false,
    prePopulateBranch,
    // The PR base ref, so the pre-clone can fetch it + deepen to the merge-base
    // (see PrePopulate.baseBranch in src/sandbox/index.ts). Only meaningful for
    // PR-diff workflows (pr-review / pr-fix); harmless elsewhere.
    baseBranch,
    // A fork PR's head is fetched by `refs/pull/<N>/head` — its branch is not
    // on origin (set at dispatch, see `src/server.ts`).
    headFetchRef,
    runId,
    // Read-only workflows never need git history — clone at --depth 1. Only
    // the code-pushing profiles (build / pr-fix / security-feedback) keep the
    // deeper clone for rebase/amend headroom.
    shallow: profile !== "repo-write",
    // `workspace: per-target-recreate` recreates the workspace from the default
    // branch on a fresh run (issue #153) rather than refreshing a possibly-stale
    // feature branch. `build` is the sole built-in that declares it.
    recreateFromBase: isPerTargetRecreate(workflowName),
  };
}

// ── Default engine ports (app adapters) ──────────────────────────────────────
//
// Thin delegations to the real app functions; injected into the engine so the
// core stays domain-agnostic. Built once at module load (they hold no run
// state) except the post-review handler and the agent/command port (both
// per-run — the latter closes over a per-run quota-detection flag, below).

const defaultAssetLoader: EnginePorts["assets"] = {
  loadPromptTemplate: (relativePath) => loadPromptTemplate(relativePath),
  resolveSkillPaths: (names) => resolveSkillPaths(names),
};

/**
 * The asset resolver for one run.
 *
 * With no repo layer this is `undefined` and every asset call goes through the
 * module-level facade exactly as before — the no-repo path must stay
 * bit-identical, since it is every run today.
 *
 * With a repo layer we build a resolver over `globals + the repo layer` and use
 * THAT for the whole run. Not `configureWorkflowAssets` — several workflows (and
 * a cron fan-out across every managed repo) are in flight at once, so mutating
 * the module globals would let one run's repo layer leak into another's prompts.
 *
 * `agentContextAdditiveOnly` is non-negotiable for a repo layer: without it a
 * repo could neuter the operator's `security.md` / `rules.md` for every run
 * against itself simply by committing a file of the same name.
 */
function runAssetResolver(repoConfig?: RunRepoConfig): AssetResolver | undefined {
  if (!repoConfig?.assetRoot) return undefined;
  try {
    return createAssetResolver(
      [...getAssetLayers(), makeLayer("repo", repoConfig.assetRoot)],
      getDisabledAssets(),
      { agentContextAdditiveOnly: true },
    );
  } catch (err: unknown) {
    // Warn, drop the layer, run anyway — the repo-config failure rule. A repo
    // whose cache dir vanished mid-run must not take the run down with it.
    repoConfigLog.warn("Could not build the per-run asset resolver", { repo: repoConfig.repo, err });
    return undefined;
  }
}

/**
 * Compose this run's agent context (the AGENTS.md body) off the per-run
 * resolver, ONCE.
 *
 * This is the only path by which a target repo's `.lastlight/agent-context/*.md`
 * reaches the agent: every downstream composition site (the orchestrator's
 * workspace write, the kubernetes init-fetch channel) reads
 * `ExecutorConfig.agentContext` and never re-derives the text, because the
 * module-level loader has no knowledge of a per-run repo layer.
 *
 * **Security boundary.** `assets` was built with `agentContextAdditiveOnly` (see
 * `runAssetResolver`), so a repo file whose basename an operator layer already
 * owns — `soul.md`, `rules.md`, `security.md` — is DROPPED here rather than
 * replacing it. Composing once, here, is what makes that structural: nothing
 * downstream can reach the repo layer except through this value, so a repo
 * cannot neuter the operator's rules by naming a file after one of them. The
 * drops are recorded as resolver warnings and surfaced on the run by
 * {@link recordAssetWarnings}.
 *
 * Best-effort, like the resolver itself: a read failure drops back to the
 * operator-only context (`undefined` ⇒ the module-level facade downstream)
 * rather than failing the run.
 */
function runAgentContext(assets: AssetResolver, repoConfig?: RunRepoConfig): string | undefined {
  try {
    return assets.loadAgentContext();
  } catch (err: unknown) {
    repoConfigLog.warn("Could not compose the run's agent context", { repo: repoConfig?.repo ?? "?", err });
    return undefined;
  }
}

const dockerLivenessPort: EnginePorts["liveness"] = {
  isPhaseContainerAlive: async (taskId) => {
    const containers = await listRunningContainers();
    return containers.some((c) => c.taskId === taskId);
  },
};

// The engine types the span opaquely (EngineSpan: addEvent/setAttributes) so it
// never pulls in @opentelemetry; the real OTEL `Span` satisfies that shape at
// runtime — the cast bridges the structural-vs-nominal gap while preserving T.
function obsWithSpan<T>(
  name: string,
  attrs: Record<string, unknown>,
  fn: (span?: EngineSpan) => Promise<T> | T,
): Promise<T> {
  return withSpan<T>(name, attrs, fn as (span: unknown) => Promise<T> | T);
}
const telemetryObservability: ObservabilityPort = {
  withSpan: obsWithSpan,
  recordExecutionMetrics: (surface, attrs) =>
    recordExecutionMetrics(surface as "workflow" | "phase" | "agent" | "chat", attrs),
  recordError: (surface, error, attrs) => recordError(surface, error, attrs),
};

/**
 * The observability port, plus one side effect: when the run-level span opens,
 * persist its trace/span ids onto the run row (issue #255).
 *
 * A feedback signal — somebody reacting 👍 on what this run wrote — can arrive
 * days later, long after every span has closed. Without the trace's coordinates
 * the score can only be exported as a disconnected trace of its own; with them
 * it is emitted as a late child of `lastlight.workflow.run` and lands *on the
 * trace it grades*, which is the whole point of exporting it.
 *
 * This lives here, in the app's adapter, rather than in the engine: the engine
 * has no database and no OTel dependency, and the span is already flowing
 * through this one function. Best-effort — a failed write must never take down
 * a run over telemetry bookkeeping.
 */
function runScopedObservability(db: StateDb, workflowId: string): ObservabilityPort {
  let captured = false;
  return {
    ...telemetryObservability,
    withSpan: (name, attrs, fn) =>
      obsWithSpan(name, attrs, (span) => {
        if (!captured && name === RUN_SPAN_NAME && span) {
          captured = true;
          try {
            const ctx = (span as unknown as Span).spanContext();
            // Not awaited: this fires from inside the span body, and blocking
            // every run's first span on a DB write to record telemetry
            // bookkeeping would be the tail wagging the dog. The write is
            // best-effort by design — see the doc comment above.
            if (ctx?.traceId && ctx.spanId) {
              void db.runs.setTraceContext(workflowId, ctx.traceId, ctx.spanId).catch((err: unknown) => {
                logger("runner").debug("Could not record run trace context", { workflowId, err });
              });
            }
          } catch (err: unknown) {
            logger("runner").debug("Could not record run trace context", { workflowId, err });
          }
        }
        return fn(span);
      }),
  };
}

/** The engine's run-level span name — the parent a feedback signal attaches to. */
const RUN_SPAN_NAME = "lastlight.workflow.run";

// ── Unified workflow scheduler (composition root) ────────────────────────────

/**
 * Run an agent workflow defined by a YAML definition. This is the frozen
 * `lastlight/evals` surface — the 9-arg signature is byte-stable. It builds the
 * default engine ports, the reporter/resolver collaborators, and the run-scoped
 * {@link PhaseRunContext}, then delegates the DAG walk to `runWorkflowCore`.
 */
/**
 * Seed `scratch.reviewTriage` before the first phase of a review run (#378).
 *
 * The whole tier mechanism hangs off this namespace, and it must never be
 * ABSENT. An absent value in a `skip_if` coerces to false, so
 * `scratch.reviewTriage.depth == 'light'` would not match — which is the safe
 * direction for the pipeline phases — but `prompts/review.md` chooses between
 * two mutually exclusive `{{#if}}` arms, and with neither key set it would
 * render NO brief at all. Seeding is what makes "exactly one arm" true by
 * construction rather than by the triage phase having run.
 *
 * `harvestReviewTriage` replaces the whole namespace with
 * `{ depth: "light", light: true }` when the triage phase asks for a single
 * pass, which is what clears `baseline` — and `skipReview`, the flag that
 * skips the `review` phase when the pipeline is on. A light review therefore
 * always runs it.
 *
 * Scoped to REVIEW-SHAPED workflows by the structural fact rather than by name:
 * a workflow that declares a `post-review` phase is one that posts a review, so
 * an overlay fork keeps the seed without declaring anything new, and nothing
 * else ever gets an unused namespace stamped on its scratch.
 *
 * Idempotent, and deliberately does not overwrite: a resumed run re-enters here
 * after its triage phase already wrote `light`, and re-seeding would re-arm the
 * pipeline it had decided to skip.
 *
 * Best-effort — a scratch write that fails leaves the run on the full path,
 * which is the same direction every other failure here points.
 */
async function seedReviewTriage(
  definition: AgentWorkflowDefinition,
  ctx: TemplateContext,
  scratch: Record<string, unknown>,
  db: StateDb | undefined,
  workflowId: string | undefined,
): Promise<void> {
  const posts = definition.phases.some((p) => p.type === "post-review");
  if (!posts || scratch[REVIEW_TRIAGE_SCRATCH_KEY]) return;
  // The same projections the phases gate on, read the same way: the render
  // context carries the literal string "true". `skipReview` rides the seed
  // (see `reviewTriageSeed`) so the light harvest's replacement clears it.
  const seed: ReviewTriageScratch = reviewTriageSeed(ctx as unknown as Record<string, unknown>);
  scratch[REVIEW_TRIAGE_SCRATCH_KEY] = seed;
  if (!db || !workflowId) return;
  try {
    await db.runs.mergeScratch(workflowId, { [REVIEW_TRIAGE_SCRATCH_KEY]: seed });
  } catch (err: unknown) {
    logger("runner").warn("Could not seed the review triage namespace", { runId: workflowId, err });
  }
}

export async function runWorkflow(
  definition: AgentWorkflowDefinition,
  ctx: TemplateContext,
  config: ExecutorConfig,
  callbacks: RunnerCallbacks,
  db?: StateDb,
  models?: ModelConfig,
  approvalConfig?: ApprovalGateConfig,
  workflowId?: string,
  variants?: VariantConfig,
  // The target repo's `.lastlight/` layer (issue #180), resolved at dispatch.
  // DEFAULTED rather than optional on purpose: `runWorkflow.length` is the
  // frozen `lastlight/evals` surface (evals-contract.test.ts pins it at 9), and
  // a parameter with a default doesn't count toward it. Existing callers are
  // unaffected — omitting it reproduces today's behaviour exactly.
  repoConfig: RunRepoConfig | undefined = undefined,
): Promise<WorkflowResult & { backpressure?: boolean; notBefore?: string }> {
  // Every route into the runner crosses here, so this is where a run becomes
  // "live in this process" (`./live-runs.ts`) — for the whole execution, not
  // just while its row says `running`.
  const release = workflowId ? markRunLive(workflowId) : () => {};
  // The subject vars (`subjectRef`, …), worked out from the run's own vars, as
  // the durable runtime does (`workflows/subject-vars.ts`). In place: the
  // body reads and writes this same ctx.
  Object.assign(ctx, deriveSubjectVars(ctx as unknown as Record<string, unknown>));
  try {
    return await runWorkflowBody(
      definition, ctx, config, callbacks, db, models, approvalConfig, workflowId, variants, repoConfig,
    );
  } finally {
    release();
  }
}

async function runWorkflowBody(
  definition: AgentWorkflowDefinition,
  ctx: TemplateContext,
  config: ExecutorConfig,
  callbacks: RunnerCallbacks,
  db: StateDb | undefined,
  models: ModelConfig | undefined,
  approvalConfig: ApprovalGateConfig | undefined,
  workflowId: string | undefined,
  variants: VariantConfig | undefined,
  repoConfig: RunRepoConfig | undefined,
): Promise<WorkflowResult & { backpressure?: boolean; notBefore?: string }> {
  const outputs: Record<string, unknown> = {};
  const { taskId } = ctx;
  // Slack-originated runs carry an explicit `slack:` trigger id — everything
  // else (GitHub webhook, CLI) uses the legacy owner/repo#N shape.
  const triggerId = (ctx.triggerIdOverride as string | undefined)
    || `${ctx.owner}/${ctx.repo}#${ctx.issueNumber}`;

  // Load scratch state from the workflow run so generic loops can resume
  // iteration at the right index and templates can read {{scratch.*}}.
  const scratch: Record<string, unknown> = ctx.scratch
    ? { ...(ctx.scratch as Record<string, unknown>) }
    : (db && workflowId ? { ...((await db.runs.getRun(workflowId))?.scratch ?? {}) } : {});
  ctx.scratch = scratch;

  await seedReviewTriage(definition, ctx, scratch, db, workflowId);

  // Issue #429 — the review ledger's template keys, derived here (in memory,
  // for the fresh run and a resume alike) from the snapshot the run row
  // already persists, rather than stored in `context` a second time.
  if (ctx.analysisEnabled === "true" && ctx.priorReviewJson === undefined) {
    Object.assign(ctx, reviewLedgerContext(ctx.prState));
  }

  const prePopulateBranch = typeof ctx.prePopulateBranch === "string"
    ? ctx.prePopulateBranch
    : undefined;
  const baseBranch = typeof ctx.baseBranch === "string" ? ctx.baseBranch : undefined;
  const headFetchRef = typeof ctx.headFetchRef === "string" ? ctx.headFetchRef : undefined;
  const githubAccess = gitSandboxAccessForWorkflow(
    definition.name,
    ctx.owner,
    ctx.repo,
    prePopulateBranch,
    workflowId,
    baseBranch,
    headFetchRef,
  );
  const notify = callbacks.postComment || (async () => {});
  const reporter = callbacks.reporter;
  const onStart = callbacks.onPhaseStart || (async () => {});
  const onEnd = callbacks.onPhaseEnd || (async () => {});

  // Terminal step key — dynamic loop steps (re-review / fix cycles) are
  // inserted just above it so the checklist reads top-to-bottom in run order.
  const lastPhaseKey = [...definition.phases]
    .reverse()
    .find((p) => (p.type ?? "agent") !== "context")?.name;

  // Effective (base ⊕ repo) config. `simple.ts` already hands us the merged
  // maps, but re-applying here is idempotent (the repo maps ARE the merged
  // ones) and makes the runner correct for any caller that passes a repo layer
  // without pre-merging — notably `resume.ts` when it grows the same wiring.
  const effectiveModels = repoConfig?.models ?? models;
  const effectiveVariants = repoConfig?.variants ?? variants;
  // The repo map's leaves over the caller's — `true` AND `false`, because a
  // repo may clear a gate as well as raise one. Two kinds of caller:
  //  - `simple.ts` / `resume.ts` compose the full map themselves (operator ⊕
  //    repo `approval:`, then the autonomy stage's gates and the repo's
  //    `autonomy.gates` — `composeRunApproval`) and hand it over BOTH as
  //    `approvalConfig` and as `repoConfig.approval` (`withRunApproval`), so
  //    this is the identity on what they composed.
  //  - a caller that did not pre-merge the repo layer (`runWorkflow` is in the
  //    `lastlight/evals` API) passes the operator's map, and `repoConfig.approval`
  //    is operator ⊕ repo — so the repo wins, as it does at dispatch.
  // The old `repoConfig?.approval ?? approvalConfig` dropped the caller's
  // autonomy gates whenever the repo had a layer; laying the bare repo map over
  // a composed one would do the same, which is why composing callers pass the
  // composed map as the repo's. `gateEnabled` tests `=== true`.
  const effectiveApproval: ApprovalGateConfig = { ...(approvalConfig ?? {}) };
  for (const [gate, on] of Object.entries(repoConfig?.approval ?? {})) {
    if (typeof on === "boolean") effectiveApproval[gate] = on;
  }

  // Per-run asset stack. `assets` is undefined for every run without a repo
  // layer, in which case the module-level functions are used unchanged.
  const assets = runAssetResolver(repoConfig);
  const loadPrompt = assets ? assets.loadPromptTemplate : loadPromptTemplate;

  // The config every phase of this run executes with. Identical to the caller's
  // unless a repo layer applies, in which case it carries this run's composed
  // agent context (see `runAgentContext`) — the only channel through which a
  // repo's `agent-context/*.md` reaches AGENTS.md.
  // …and this run's dependency services, which reach the sandbox adapters through
  // `SandboxFactoryOpts.services`. Carried as the RAW declarations plus the bounds in
  // force at dispatch; `servicesFor` parses and admits them at the orchestrator
  // boundary. A run with no repo layer, or a repo declaring none, leaves both undefined
  // and nothing downstream changes.
  const runServices: Partial<ExecutorConfig> =
    repoConfig && Object.keys(repoConfig.services ?? {}).length > 0
      ? { services: repoConfig.services, serviceBounds: repoConfig.serviceBounds }
      : {};

  // Issue #385: the run's effective (repo-clamped) gate budget. Backfilled onto
  // the context for callers that build their own (a resume of an older run, the
  // evals harness) — `dispatchWorkflow` already seeds both — and carried on the
  // executor config so EVERY agent run is launched with `--gate-timeout`.
  const runGate = repoConfig?.gate ?? effectiveGate();
  if (ctx.gate === undefined) ctx.gate = { ...runGate };
  if (ctx.timeouts === undefined) {
    const t = getSandboxTimeouts();
    ctx.timeouts = {
      agentSeconds: t.agentTimeoutSeconds,
      commandSeconds: t.commandTimeoutSeconds,
      untilBashSeconds: t.untilBashTimeoutSeconds,
    };
  }
  const runGateConfig: RunExecutorConfig = { gateTimeoutSeconds: runGate.timeoutSeconds };

  const runConfig: RunExecutorConfig = assets
    ? { ...config, ...runServices, ...runGateConfig, agentContext: runAgentContext(assets, repoConfig) }
    : { ...config, ...runServices, ...runGateConfig };

  const modelFor = (taskType: string): string | undefined =>
    effectiveModels ? resolveModel(effectiveModels, taskType) : undefined;
  const variantFor = (taskType: string): string | undefined =>
    effectiveVariants ? resolveVariant(effectiveVariants, taskType) : undefined;

  /** Render a prompt template with current context + outputs. */
  const renderPrompt = (promptPath: string, extraCtx?: Partial<TemplateContext>): string => {
    const template = loadPrompt(promptPath);
    return renderTemplate(template, { ...ctx, phaseOutputs: outputs, ...(extraCtx || {}) });
  };

  /**
   * Render a YAML message template and post it as a *standalone* message.
   * Routes through `reporter.note()` when the in-place checklist is active,
   * else the legacy `postComment`.
   */
  const notifyMessage = async (
    template: string | undefined,
    extraCtx?: Partial<TemplateContext>,
  ): Promise<void> => {
    if (!template) return;
    const rendered = renderTemplate(template, { ...ctx, phaseOutputs: outputs, ...(extraCtx || {}) });
    if (!rendered.trim()) return;
    if (reporter) await reporter.note(rendered);
    else await notify(rendered);
  };

  /** Post a pre-rendered standalone message (already-built string). */
  const postNote = async (text: string): Promise<void> => {
    if (!text.trim()) return;
    if (reporter) await reporter.note(text);
    else await notify(text);
  };

  /**
   * Render a YAML message template and post it as an interactive approval
   * prompt — Approve/Reject buttons on rich surfaces (Slack), plain text on the
   * legacy `notify` path or a surface without buttons (GitHub).
   */
  const approvalNote = async (
    template: string | undefined,
    extraCtx: Partial<TemplateContext>,
    meta: { workflowRunId: string },
  ): Promise<void> => {
    if (!template) return;
    const rendered = renderTemplate(template, { ...ctx, phaseOutputs: outputs, ...(extraCtx || {}) });
    if (!rendered.trim()) return;
    if (reporter) await reporter.noteApproval(rendered, meta);
    else await notify(rendered);
  };

  /** Transition a checklist step (and optionally render a YAML message detail). */
  const reportStep = async (
    key: string,
    status: StepStatus,
    template?: string,
    extraCtx?: Partial<TemplateContext>,
    opts?: ReportStepOpts,
  ): Promise<void> => {
    // Backpressure, not a failure (see `quota` below): the run is re-queued and
    // will post its real result, so posting a phase's `on_failure` message now
    // would leave a second, false comment. The checklist still records the step.
    const deferred = status === "failed" && quota.hit;
    const rendered = template
      ? renderTemplate(template, { ...ctx, phaseOutputs: outputs, ...(extraCtx || {}) }).trim()
      : "";
    if (reporter) {
      const detail = collapseDetail(rendered);
      if (opts?.insert) {
        const step: ProgressStep = { key, label: opts.label ?? key, status, detail };
        await reporter.insertStep(step, opts.insertBefore ?? lastPhaseKey);
      } else {
        await reporter.step(key, status, detail);
      }
      if (opts?.alsoNote && rendered) await reporter.note(rendered);
    } else if (rendered && !deferred) {
      await notify(rendered);
    }
  };

  /** Persist a phase transition to the DB workflow run. */
  const persistPhase = async (phase: string, summary?: string): Promise<void> => {
    if (db && workflowId) {
      const entry: PhaseHistoryEntry = {
        phase,
        timestamp: new Date().toISOString(),
        success: true,
        summary,
      };
      await db.runs.appendPhase(workflowId, phase, entry);
    }
  };

  // Backpressure flag (k8s ResourceQuota, spec/09-sandbox.md (Concurrency)). Set by `noteStopReason`
  // / `flagQuotaThrow` (wired into the agent port below) the moment a phase comes
  // back `error_quota` or throws `QuotaExceededError`. Declared HERE — above
  // `failWorkflow`/`noteTerminal` — because both must defer to the backpressure
  // requeue: the engine treats `error_quota` as an ordinary phase failure and
  // calls `failWorkflow`, but if that finalized the run `failed` the later
  // `requeueRunning` (CAS on `status = 'running'`) would no-op and the run would
  // be stuck failed instead of re-queued. This is the root cause #8/#11 missed:
  // they converted the RESULT/THROW to backpressure but not the fail-flip that
  // ran first.
  // A phase that hit a model provider's usage limit is backpressure too, with
  // the time the run may be admitted again.
  const quota: { hit: boolean; notBefore?: string } = { hit: false };

  /** Mark the workflow run as failed. */
  const failWorkflow = async (errorMsg?: string): Promise<void> => {
    // Backpressure, not a failure: leave the run `running` so the caller
    // (`simple.ts`/`resume.ts`) can requeue it for the next admission probe.
    if (quota.hit) return;
    if (db && workflowId) {
      await db.runs.finishRun(workflowId, "failed", { error: errorMsg });
    }
  };

  /**
   * Should an approval gate with this name actually pause the workflow?
   * Reads the EFFECTIVE map, so a repo that raised a gate for runs against
   * itself pauses here, and one that cleared a gate (`false`) does not.
   */
  const gateEnabled = (gateName: string | undefined): boolean =>
    !!gateName && effectiveApproval?.[gateName] === true;

  /** Fold a workflow's final synthesized result into the checklist footer. */
  const footer = async (markdown: string): Promise<void> => {
    if (reporter) await reporter.footer(markdown);
    else await notify(markdown);
  };

  /** Post the run's completion ping — terminal-ping surfaces (Slack) only. */
  const noteTerminal = async (markdown: string): Promise<void> => {
    // On backpressure the run is being re-queued, not finished — suppress the
    // `❌ … failed` ping so a quota-deferred run doesn't look like a failure.
    if (quota.hit) return;
    if (reporter) await reporter.noteTerminal(markdown);
  };

  // ── Collaborators ───────────────────────────────────────────────────────────

  const runScope: PhaseRunContext = {
    definition,
    ctx,
    config: runConfig,
    taskId,
    triggerId,
    githubAccess,
    scratch,
    store: db,
    workflowId,
    botName: getBotName(),
  };
  const phaseReporter: PhaseReporter = {
    onStart,
    onEnd,
    step: reportStep,
    message: notifyMessage,
    approvalNote,
    postNote,
    persistPhase,
    failWorkflow,
    footer,
    noteTerminal,
  };
  const phaseResolver: PhaseResolver = {
    modelFor,
    variantFor,
    renderPrompt,
    gateEnabled,
  };

  // Backpressure detection: a phase whose ExecutionResult carries
  // `stopReason: "error_quota"` means the k8s ResourceQuota rejected its pod
  // (spec/09-sandbox.md (Concurrency)). `quota.hit` (declared above, next to `failWorkflow`) is
  // flipped here so the terminal handlers defer to the requeue instead of
  // failing. The engine (runWorkflowCore) stays backend-agnostic — this lives
  // entirely in the server-owned port wrapper.
  const noteStopReason = (r: ExecutionResult): ExecutionResult => {
    if (r.stopReason === "error_quota") quota.hit = true;
    if (r.stopReason === "usage_limit") {
      quota.hit = true;
      const at = nextNotBefore(r.retryAfter ?? null, new Date());
      if (!quota.notBefore || at > quota.notBefore) quota.notBefore = at;
    }
    return r;
  };
  // A quota rejection usually surfaces as a resolved `error_quota` ExecutionResult
  // (noteStopReason above), but on some paths it propagates as a THROWN
  // QuotaExceededError — the `.then` is skipped, so flag it here too. Re-throw so
  // the phase still fails; the run is converted to backpressure (requeue) at the
  // return AND the catch below, both gated on `quota.hit`.
  const flagQuotaThrow = (err: unknown): never => {
    if (err instanceof QuotaExceededError) quota.hit = true;
    throw err;
  };
  const agentPort: EnginePorts["agent"] = {
    runAgent: (prompt, cfg, opts) =>
      executeAgent(prompt, cfg, opts).then(noteStopReason).catch(flagQuotaThrow),
    runCommand: (spec, cfg, opts) =>
      executeCommand(spec, cfg, opts).then(noteStopReason).catch(flagQuotaThrow),
  };

  const ports: EnginePorts = {
    agent: agentPort,
    promptContextFor: (model) => claudeCodePromptContext(model, ctx.externalizeArtifacts ? "server" : "repo"),
    logger: logger("runner"),
    // The repo's prompt/skill overrides reach the agent through this port:
    // `resolveSkillPaths` returns HOST paths (the repo-config cache dir is just
    // another one), which the orchestrator stages into the sandbox exactly like
    // a built-in or overlay skill — copy for docker, tar for kubernetes. No
    // backend needs to know a repo layer exists.
    assets: assets
      ? {
          loadPromptTemplate: (relativePath) => assets.loadPromptTemplate(relativePath),
          resolveSkillPaths: (names) => assets.resolveSkillPaths(names),
        }
      : defaultAssetLoader,
    liveness: dockerLivenessPort,
    observability: db && workflowId ? runScopedObservability(db, workflowId) : telemetryObservability,
    verdictReader: fileVerdictReader,
    handlers: new Map([
      ["post-review", makePostReviewHandler({ ctx, config: runConfig, modelFor, taskId, store: db, workflowId }, phaseReporter)],
      [
        "fanout",
        makeFanoutHandler(
          {
            workflowName: definition.name,
            ctx,
            config: runConfig,
            taskId,
            triggerId,
            githubAccess,
            backend: runConfig.sandbox ?? "gondolin",
            assets: assets
              ? {
                  loadPromptTemplate: (p) => assets.loadPromptTemplate(p),
                  resolveSkillPaths: (n) => assets.resolveSkillPaths(n),
                }
              : defaultAssetLoader,
            resolver: phaseResolver,
            store: db,
            workflowId,
            ledger: {
              liveness: dockerLivenessPort,
              observability:
                db && workflowId ? runScopedObservability(db, workflowId) : telemetryObservability,
              logger: logger("fanout"),
            },
            // The same two quota hooks the AgentPort above is wrapped in — a
            // fan-out branch bypasses that port, so without these a k8s
            // ResourceQuota rejection inside a branch would fail the run red
            // instead of requeueing it as backpressure.
            observeResult: noteStopReason,
            observeError: flagQuotaThrow,
          },
          phaseReporter,
        ),
      ],
      [
        // The per-unit survey (`review.analysis.surveyEngine: units`). In-process
        // model calls against the host checkout — no sandbox, so no quota hooks —
        // but on the same ledger, so it gets an `executions` row like any phase.
        "survey-units",
        makeSurveyUnitsHandler(
          {
            workflowName: definition.name,
            ctx,
            config: runConfig,
            taskId,
            triggerId,
            githubAccess,
            backend: runConfig.sandbox ?? "gondolin",
            assets: assets
              ? {
                  loadPromptTemplate: (p) => assets.loadPromptTemplate(p),
                  resolveSkillPaths: (n) => assets.resolveSkillPaths(n),
                }
              : defaultAssetLoader,
            resolver: phaseResolver,
            store: db,
            workflowId,
            ledger: {
              liveness: dockerLivenessPort,
              observability:
                db && workflowId ? runScopedObservability(db, workflowId) : telemetryObservability,
              logger: logger("survey-units"),
            },
          },
          phaseReporter,
        ),
      ],
    ]),
  };

  try {
    const result = await runWorkflowCore(runScope, {
      reporter: phaseReporter,
      resolver: phaseResolver,
      ports,
      store: db,
      reporterActive: !!reporter,
      capabilities: { qaImageAvailable, qaImageName: SANDBOX_IMAGE_QA },
    }, outputs);
    return quota.hit ? { ...result, backpressure: true, ...(quota.notBefore ? { notBefore: quota.notBefore } : {}) } : result;
  } catch (err) {
    // A hard phase failure — notably a single-phase workflow (e.g. issue-triage)
    // whose only phase fails — throws OUT of the engine, bypassing the quota.hit
    // check above. `noteStopReason` already flagged quota.hit on the resolved
    // `error_quota` result, so convert it to backpressure here too — otherwise
    // the run terminal-fails red instead of requeuing. Every other error (a real
    // failure) propagates unchanged.
    if (quota.hit || err instanceof QuotaExceededError) {
      return { success: false, phases: [], backpressure: true, ...(quota.notBefore ? { notBefore: quota.notBefore } : {}) };
    }
    throw err;
  } finally {
    // Asset-level drops are only knowable once the resolver has been exercised,
    // so they can't ride along on the run row's `context.repoConfig` (written at
    // creation). Record them beside it, on scratch, on every exit path —
    // including a failed run, where "the repo's prompt override was ignored" is
    // exactly the thing someone will want to see.
    await recordAssetWarnings(assets, repoConfig, db, workflowId);
  }
}

/**
 * Persist the per-run resolver's warnings (e.g. a repo `agent-context/*.md`
 * dropped because a higher-trust layer already owns that filename) to
 * `workflow_runs.scratch.repoConfig.assetWarnings`, next to the config-time
 * warnings on `context.repoConfig.warnings`.
 *
 * Best-effort and silent when there's nothing to say — this is reporting, and a
 * reporting failure must never surface as a run failure.
 */
async function recordAssetWarnings(
  assets: AssetResolver | undefined,
  repoConfig: RunRepoConfig | undefined,
  db?: StateDb,
  workflowId?: string,
): Promise<void> {
  const warnings = assets?.warnings ?? [];
  if (!warnings.length || !db || !workflowId) return;
  try {
    for (const w of warnings) {
      repoConfigLog.warn(w.message, { repo: repoConfig?.repo ?? "?" });
    }
    await db.runs.mergeScratch(workflowId, { repoConfig: { assetWarnings: [...warnings] } });
  } catch (err: unknown) {
    repoConfigLog.warn("Could not record asset warnings", { runId: workflowId, err });
  }
}
