/**
 * Booting the durable-workflow runtime (#435): everything `startServer` needs,
 * built in one place. Since the cut-over (Phase 3) it is the only engine and
 * always boots.
 *
 * Ownership and dispatch arrive together (the rule `registerRunEngine`'s doc
 * states): this registers the `durable` engine AND hands admission its
 * `durable` branch, so a build that owns durable rows always has the code to
 * drive them. The order `startServer` must keep:
 *
 * 1. `bootDurable(...)` before the admission controller (it takes `.admission`);
 * 2. `setAdmitNext(admission.admitNext)` once the controller exists;
 * 3. `closeEngineLessRuns()` before boot recovery: rows no engine owns (a
 *    record a crash left open, or a pre-durable run) are failed, so nothing
 *    tries to resume them;
 * 4. `start()` after boot recovery and before `admission.start()`: the
 *    retired-version sweep runs BEFORE the engine worker starts, so a run of a
 *    retired version is never claimed;
 * 5. `stop()` on shutdown, before the database closes.
 *
 * Definitions come from the caller: `startServer` passes the built-in ports
 * (`builtInDurableWorkflows`), with any test fixtures layered on top.
 */
import type { AgentPort, ExecutorConfig, LoggerPort } from "lastlight-workflow-engine";
import type { HostInfo, NotifyMeta, WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { RepoLayer } from "../../config/repo-config.js";
import { getBotName, getRuntimeConfig } from "../../config/config.js";
import { clearStaleBuildBranch } from "../../engine/stale-build-branch.js";
import { logger } from "../../logging/logger.js";
import type { TransportDeps } from "../../notify/transport-for.js";
import type { SandboxFactory } from "../../sandbox/sandbox.js";
import { registerRunEngine, type StateDb } from "../../state/db.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";
import type { BlobStore } from "../../storage/blob-store.js";
import type { DurableConfig } from "../../storage/blob-config.js";
import { loadPromptTemplate, loadScript, resolveSkillPaths } from "../loader.js";
import { DURABLE_ENGINE, DurableBridge, type EnqueueRequest } from "./bridge.js";
import { OpenWorkflowEngine } from "./engine/index.js";
import { qaImageAvailable } from "../../sandbox/images.js";
import { durableChecklist } from "./checklist.js";
import { durableReplyPoster, durableRunPoster } from "./notify.js";
import { sweepRetiredVersions } from "./retired-versions.js";
import { closeEngineLessRuns } from "./engine-less-runs.js";
import { DurableRuntime } from "./runtime.js";
import { runAssetsFor } from "./repo-assets.js";
import { createWorkflowServices } from "./services.js";
import { jiraEffects } from "./lib/jira.js";
import { issueLabelEffects } from "./lib/issue-label.js";
import { agentLabelPolicy, issueActionEffects } from "./lib/issue-actions.js";
import { harnessControlLabels } from "./lib/control-labels.js";
import { securityScanAnchorEffects } from "./lib/security-scan-anchor.js";
import { dependencyPrEffects } from "./lib/dependency-merge.js";
import { buildAutoMergeEffects } from "./lib/build-merge.js";
import { postFallbackFailureNote } from "./failure-note.js";
import { isManagedRepo } from "../../managed-repos.js";
import { reapSucceededRunWorkspace } from "./reap.js";
import { artifactStore } from "../../sandbox/artifact-store.js";
import { closedTargetGuard, guardTarget } from "./target-guard.js";
import { signArtifactUrls } from "../../admin/artifact-url.js";

/** What the GitHub / Slack / dashboard approval responders call for a durable run. */
export interface DurableResponder {
  engine: string;
  /** `resumed`: a re-queued run was admitted at once (see `DurableBridge.decide`). */
  decide(approvalId: string, approved: boolean, responder: string, reason?: string): Promise<{ requeued: boolean; resumed?: boolean }>;
  reply(approvalId: string, text: string, responder: string): Promise<{ requeued: boolean }>;
  /**
   * Post `text` where the run posts its own messages (the issue, PR or Slack
   * thread). For a decision that arrived with no reply channel of its own:
   * the dashboard and the CLI.
   */
  announce(runId: string, text: string): Promise<void>;
}

export interface DurableBoot {
  runtime: DurableRuntime;
  engine: OpenWorkflowEngine;
  bridge: DurableBridge;
  /** Admission's `durable` dependency. */
  admission: { engine: string; dispatch(run: WorkflowRun): Promise<void>; sweep(): Promise<void> };
  responder: DurableResponder;
  /** Whether `name` is a registered durable workflow (dispatch routes it to `enqueue`). */
  handles(name: string): boolean;
  /** The registered definition of `name`, if any. */
  definition(name: string): WorkflowDefinition | undefined;
  enqueue(req: EnqueueRequest): Promise<void>;
  /** Retry a failed/cancelled durable run as a new run (`DurableBridge.retry`). */
  retry(run: WorkflowRun, sender: string): Promise<string | null>;
  /** Fail the engine-less rows a crash left open (`engine-less-runs.ts`); boot, before recovery. */
  closeEngineLessRuns(): Promise<string[]>;
  setAdmitNext(fn: () => Promise<void>): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface DurableBootDeps {
  db: StateDb;
  /**
   * A Jira ticket's sync (#501 plan §8), told when a run first starts, after
   * its checklist (so the run's thread exists). Best effort: it never throws.
   */
  ticketSync?: { onRunStart(run: WorkflowRun): Promise<void> };
  config: DurableConfig;
  executorConfig: ExecutorConfig;
  blobs: BlobStore;
  definitions: readonly WorkflowDefinition[];
  transport: TransportDeps;
  publicUrl?: string;
  /** Signs the public artifact URLs a run's messages embed (`artifactUrlKey(ADMIN_SECRET)`); unset posts them as written. */
  artifactUrlKey?: Buffer;
  /** Test seams, as for `createWorkflowServices`. */
  agent?: AgentPort;
  sandboxFactory?: SandboxFactory;
  /** Test seam: the repo-layer lookup a run's assets are restored through (`repo-assets.ts`). */
  resolveRepoLayer?: (repo: string) => Promise<RepoLayer | undefined>;
  /** Test seam: the host facts `ctx.host` reports (default: the executor config's backend + `qaImageAvailable`). */
  host?: HostInfo;
  /** Test seam: the live-container probe reap-on-completion consults (default: `docker ps`). */
  isWorkspaceLive?: (taskId: string) => boolean;
  /** Engine timings (tests shorten them). */
  engine?: { leaseDurationMs?: number; cancelPollMs?: number };
  log?: LoggerPort;
}

/** The run's frozen `artifactBaseUrl` var, as dispatch stored it on the row. */
function runArtifactBaseUrl(run: WorkflowRun): string | undefined {
  const vars = (run.context as { durable?: { vars?: Record<string, unknown> } } | undefined)?.durable?.vars;
  const base = vars?.artifactBaseUrl;
  return typeof base === "string" && base ? base : undefined;
}

export function bootDurable(deps: DurableBootDeps): DurableBoot {
  const log = deps.log ?? logger("durable");
  const { db } = deps;
  registerRunEngine(DURABLE_ENGINE);
  const engine = new OpenWorkflowEngine(db, { ...deps.engine, log });
  const assets = {
    loadPromptTemplate: (p: string) => loadPromptTemplate(p),
    resolveSkillPaths: (names: readonly string[]) => resolveSkillPaths(names),
    loadScript: (name: string) => loadScript(name),
  };
  // A workflow's own messages (`ctx.notify`), on the dispatch delivery rules
  // (see notify.ts): a plain post, or an update of the run's checklist when
  // its definition declares one (checklist.ts).
  const checklist = durableChecklist({ db, transport: deps.transport, publicUrl: deps.publicUrl, log });
  const notify = async (runId: string, rendered: string, meta?: NotifyMeta): Promise<void> => {
    const run = await db.runs.getRun(runId);
    const def = run && runtime.definition(run.workflowName);
    if (!run || !def) return;
    // The public media URLs a message embeds (an agent's report built on
    // `{{artifactBaseUrl}}`) are served only signed: sign those under this
    // run's own base as the message is posted (admin/artifact-url.ts).
    const message = deps.artifactUrlKey
      ? signArtifactUrls(rendered, runArtifactBaseUrl(run), deps.artifactUrlKey)
      : rendered;
    await checklist.notify(run, def, message, meta);
    // A skipped step never ran: the ledger row the YAML scheduler writes beside
    // its `skipped` report (`recordSkippedPhase`), so the dashboard and stats
    // see the same skip on both engines. After the checklist edit, so a retry
    // of a failed insert only repeats an idempotent edit.
    if (meta?.status === "skipped" && meta.step) {
      await db.executions.recordSkippedPhase(`${run.workflowName}:${meta.step}`, run.triggerId, run.id, run.repo, run.owner);
    }
    // The YAML bookkeeping a port asks for beside the edit (`NotifyMeta.ledger`):
    // a deferred phase-history entry (`persistPhase`: `success` unless the step
    // failed), or a BLOCKED verdict's failed execution row (`markLatestAsFailed`,
    // with the message's first line as the reason).
    if (meta?.ledger === "phase" && meta.step) {
      await db.runs.appendPhase(run.id, meta.step, {
        phase: meta.step,
        timestamp: new Date().toISOString(),
        success: meta.status !== "failed",
      });
    } else if (meta?.ledger === "failed" && meta.step) {
      const reason = message.split("\n").find((l) => l.trim())?.trim() || "BLOCKED";
      await db.executions.markLatestAsFailed(`${run.workflowName}:${meta.step}`, run.triggerId, reason, run.id);
    }
  };
  // What `requires_sandbox`-style gates read (`lib/sandbox.ts`): the backend
  // this deployment runs, and whether the browser-QA image is built.
  const host: HostInfo = deps.host ?? {
    sandbox: deps.executorConfig.sandbox ?? "gondolin",
    qaImageAvailable,
  };
  // Late-bound: the bridge needs the runtime, the runtime's services need the bridge.
  let bridge!: DurableBridge;
  const runtime = new DurableRuntime(
    engine,
    async (def, run) => {
      const services = createWorkflowServices(
        {
          def,
          config: deps.executorConfig,
          // The run's repo layer, restored at the tree sha dispatch recorded.
          ...(await runAssetsFor({
            runId: run.runId,
            globalAssets: assets,
            store: db,
            blobs: deps.blobs,
            resolveLayer: deps.resolveRepoLayer,
            log,
          })),
          blobs: deps.blobs,
          store: db,
          ...(deps.agent ? { agent: deps.agent } : {}),
          ...(deps.sandboxFactory ? { sandboxFactory: deps.sandboxFactory } : {}),
          log,
        },
        run,
      );
      // A PR-scoped run stops before a turn once its PR has closed (target-guard.ts).
      const guard = closedTargetGuard(
        { db, github: deps.transport.github, post: (r, m) => bridge.post(r, m), log },
        def.policy?.prScoped === true,
      );
      // A Jira run's ports post on the ticket through these (`lib/jira.ts`):
      // added before the guard wraps the effects, so they are guarded too.
      const withJira = {
        ...services,
        effects: {
          ...services.effects,
          ...jiraEffects({ client: deps.transport.jiraClient, db }),
          ...issueLabelEffects({ github: deps.transport.github, log }),
          ...issueActionEffects({
            github: deps.transport.github,
            log,
            botLogin: getRuntimeConfig()?.botLogin ?? `${getBotName()}[bot]`,
            runStartedAt: async (id) => (await db.runs.getRun(id))?.startedAt ?? undefined,
            isManagedRepo,
            labelPolicy: agentLabelPolicy(def.name, harnessControlLabels()),
          }),
          ...securityScanAnchorEffects({
            github: deps.transport.github,
            botLogin: getRuntimeConfig()?.botLogin ?? `${getBotName()}[bot]`,
            log,
          }),
          ...dependencyPrEffects({
            github: deps.transport.github,
            log,
            botLogin: getRuntimeConfig()?.botLogin ?? `${getBotName()}[bot]`,
            runStartedAt: async (id) => (await db.runs.getRun(id))?.startedAt ?? undefined,
            isManagedRepo,
          }),
          ...buildAutoMergeEffects({
            github: deps.transport.github,
            log,
            botLogin: getRuntimeConfig()?.botLogin ?? `${getBotName()}[bot]`,
            runStartedAt: async (id) => (await db.runs.getRun(id))?.startedAt ?? undefined,
            isManagedRepo,
          }),
        },
      };
      return {
        ...guardTarget(withJira, guard, run),
        ...bridge.services(),
        notify,
        host,
      };
    },
    { store: db, onExecutionEnd: (e) => bridge.onExecutionEnd(e) },
  );
  for (const def of deps.definitions) runtime.register(def);
  bridge = new DurableBridge(db, runtime, { log, blobs: deps.blobs, publicUrl: deps.publicUrl });
  bridge.post = durableRunPoster(deps.transport, log);
  bridge.replyPost = durableReplyPoster(deps.transport, log);
  // A gate that holds a checklist step (the YAML loop's reply gate): once the
  // gate row exists, the step goes `awaiting` and the message is a note beside
  // the checklist (`reporter.step(…, "awaiting")` then `reporter.note`). Without
  // a checklist the transition is dropped and the note is a plain post.
  // An approve gate's message is the YAML `approvalNote` (Slack buttons
  // carrying the run id); a reply gate's stays a plain note.
  bridge.postGate = async (run, step, message, kind) => {
    const def = runtime.definition(run.workflowName);
    if (!def) return { attempted: 0, delivered: 0, errors: [] };
    // The step's `awaiting` is an in-place edit; only the message below is
    // checked (and retried) by the bridge (#635).
    await checklist.notify(run, def, "", { step, status: "awaiting" }).catch((err: unknown) =>
      log.warn("could not mark the gate's step awaiting", { runId: run.id, step, err }),
    );
    return checklist.deliver(run, def, message, kind === "approve");
  };
  bridge.postNote = async (run, message) => {
    const def = runtime.definition(run.workflowName);
    if (!def) return { attempted: 0, delivered: 0, errors: [] };
    return checklist.deliver(run, def, message, false);
  };
  // The checklist's lifecycle: seeded at the first admission, failed step and
  // completion ping when the row finishes (checklist.ts).
  bridge.onStart = async (run) => {
    const def = runtime.definition(run.workflowName);
    if (!def) return;
    // Before the run's first turn, never again (a park and resume does not
    // re-admit from scratch): a branch an earlier run of this issue left on
    // GitHub, which this run's fresh-from-base checkout could not publish over.
    try {
      if (def.policy?.workspace === "per-target-recreate") await clearLeftoverBranch(run);
      await checklist.start(run, def);
    } finally {
      // The ticket's start (status, run link) doesn't depend on the checklist
      // posting: the bridge starts the run either way, and nothing retries this.
      // Not awaited: the bridge waits for onStart before the run starts, and a
      // slow Jira (several calls, each with its timeout and retries) must not
      // hold up the first turn for something best effort.
      void deps.ticketSync?.onRunStart(run).catch((err: unknown) => log.warn("Jira ticket sync failed at run start", { runId: run.id, err }));
    }
  };
  const clearLeftoverBranch = async (run: WorkflowRun): Promise<void> => {
    const github = deps.transport.github;
    const ctx = (run.context ?? {}) as Record<string, unknown>;
    const branch = typeof ctx.branch === "string" ? ctx.branch : "";
    const base = typeof ctx.baseBranch === "string" ? ctx.baseBranch : "";
    if (!github || !run.owner || !run.repo || !branch || !base || branch === base) return;
    await clearStaleBuildBranch(
      { owner: run.owner, repo: run.repo, branch, base, runId: run.id },
      { github, botLogin: getRuntimeConfig()?.botLogin ?? `${getBotName()}[bot]`, log },
    );
  };
  bridge.onFinish = async (run, status, outcome) => {
    const def = runtime.definition(run.workflowName);
    if (!def) return;
    if (status === "cancelled") return checklist.forget(run.id);
    try {
      // Asked before `finish`, which releases the run's surface.
      const hasChecklist = status === "failed" && checklist.hasSurface(run, def);
      await checklist.finish(run, def, { status, ...(outcome?.prNumber ? { prNumber: outcome.prNumber } : {}) });
      // A failed run that nothing else reports (no checklist, no chat line,
      // no note of its own) gets the engine's note (#646).
      if (status === "failed") {
        await postFallbackFailureNote(run, {
          hasChecklist,
          steps: () => runtime.engine.listSteps(run.durableRunId!),
          post: (message) => checklist.deliver(run, def, message, false),
          publicUrl: deps.publicUrl,
          log,
        }).catch((err: unknown) => log.warn("could not post the failure note", { runId: run.id, err }));
      }
    } finally {
      // `cleanup.sandbox.reapOnCompletion`: a succeeded run's per-run
      // workspace goes now, not at the next sweep (reap.ts).
      if (status === "succeeded") {
        const rt = getRuntimeConfig();
        await reapSucceededRunWorkspace(run, def, {
          enabled: rt?.cleanup?.sandbox?.reapOnCompletion !== false,
          stateDir: deps.executorConfig.stateDir ?? rt?.stateDir ?? "data",
          sandboxDir: deps.executorConfig.sandboxDir ?? rt?.sandboxDir,
          gc: (taskId) => artifactStore.gc(taskId),
          ...(deps.isWorkspaceLive ? { isLive: deps.isWorkspaceLive } : {}),
          log,
        });
      }
    }
  };
  log.info("durable runtime booted", { workflows: deps.definitions.map((d) => `${d.name}@${d.version}`) });

  return {
    runtime,
    engine,
    bridge,
    admission: {
      engine: DURABLE_ENGINE,
      dispatch: (run) => bridge.dispatch(run),
      sweep: () => bridge.sweep({ gateTimeoutHours: deps.config.gateTimeoutHours, retentionDays: deps.config.retentionDays }),
    },
    responder: {
      engine: DURABLE_ENGINE,
      decide: (id, approved, responder, reason) => bridge.decide(id, approved, responder, reason),
      reply: (id, text, responder) => bridge.reply(id, text, responder),
      announce: async (runId, text) => {
        const run = await db.runs.getRun(runId);
        if (run) await bridge.post(run, text);
      },
    },
    handles: (name) => !!runtime.definition(name),
    definition: (name) => runtime.definition(name),
    enqueue: (req) => bridge.enqueue(req),
    retry: (run, sender) => bridge.retry(run, sender),
    closeEngineLessRuns: () => closeEngineLessRuns(db, { log }),
    setAdmitNext: (fn) => {
      bridge.kick = fn;
    },
    start: async () => {
      await sweepRetiredVersions(db, runtime, { log, post: bridge.post, publicUrl: deps.publicUrl });
      await engine.startWorker();
    },
    stop: async () => {
      await engine.stop();
      await bridge.settled();
      // No `unregisterRunEngine`: `durable` is a built-in engine since the
      // cut-over (`KNOWN_RUN_ENGINES`), owned whether or not a runtime is up.
    },
  };
}
