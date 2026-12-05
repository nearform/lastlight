import { existsSync, mkdirSync, readFileSync } from "fs";
import { resolve } from "path";
import { randomUUID } from "crypto";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import {
  loadConfig,
  resolveModel,
  resolveVariant,
  resolveGithubAuth,
  getBotName,
  effectiveGate,
  getAutonomyConfig,
  getSandboxTimeouts,
} from "./config/config.js";
import { createBlobStore, getInstalledBlobStore, installBlobStore } from "./storage/blob-config.js";
import { moveLegacyUnitSurveyCache } from "./storage/legacy-cache-migration.js";
import { ConnectorRegistry, GitHubWebhookConnector, SlackConnector, SessionManager } from "./connectors/index.js";
import { dispatch, type DispatchDeps } from "./engine/dispatcher.js";
import { preparePrDispatch, type PrDispatch, type PrDispatchRequest } from "./engine/pr-dispatch.js";
import { MessageBatcher } from "./engine/chat/message-batcher.js";
import { chatSystemSuffix, handleChatMessage, loadAgentContext } from "./engine/chat/chat.js";
import { configureWorkflowAssets, validateAssets } from "./workflows/loader.js";
import { ChatRunner } from "./engine/chat/chat-runner.js";
import { buildReadSkillTool, loadChatSkillCatalogue } from "./engine/chat/chat-skills.js";
import { configureGitAuth } from "./engine/github/git-auth.js";
import {
  getInstallationDirectory,
  initInstallationDirectory,
} from "./engine/github/installations.js";
import { StateDb, ApprovalNotPendingError, type TriggerActorType, type WorkflowRun } from "./state/db.js";
import { redactDbUrl } from "lastlight-shared/database-url";
import { CronScheduler, type WorkflowRunner } from "./cron/scheduler.js";
import { getJobs } from "./cron/jobs.js";
import { makeCronRunner, type CronDiscoverer } from "./cron/runner.js";
import { sweepSandboxes } from "./cron/sandbox-sweep.js";
import { sweepK8sSandboxes } from "./sandbox/k8s/sweep.js";
import {
  discoverGreenDependencyPrs,
  discoverRedDependencyPrs,
  REQUIRES_HUMAN_LABEL,
} from "./cron/dependabot-discovery.js";
import { buildCronHandlers } from "./cron/handlers.js";
import type { KnownBlock } from "@slack/web-api";
import { discoverPrsAwaitingReview } from "./cron/review-discovery.js";
import { discoverIssuesReadyForAgent } from "./cron/issue-discovery.js";
import { mountAdmin } from "./admin/index.js";
import { cleanupOrphanedSandboxes } from "./sandbox/index.js";
import { mountSkillBundle } from "./sandbox/k8s/skill-bundle-route.js";
import { skillBundleRegistry } from "./sandbox/k8s/skill-bundle.js";
import { mountAgentContext } from "./sandbox/k8s/agent-context-route.js";
import { agentContextRegistry } from "./sandbox/k8s/agent-context-registry.js";
import { mountArtifactUpload } from "./sandbox/k8s/artifact-upload-route.js";
import { artifactStore } from "./sandbox/artifact-store.js";
import { writeEgressFirewallConfigs, writeOtelCollectorConfig } from "./sandbox/egress-firewall-config.js";
import { gatewayHostsStillAllowed } from "./sandbox/egress-allowlist.js";
import { writeModelGatewayConfig } from "./sandbox/model-gateway.js";
import { initTelemetry, shutdownTelemetry } from "./telemetry/index.js";
import { authMiddleware, authIsEnabled, actorFromContext } from "./admin/auth.js";
import { recordActivity } from "./activity.js";
import { readPackageVersion } from "./admin/version.js";
import { GitHubClient } from "./engine/github/github.js";
import {
  setInstallationRepos,
  isManagedRepo,
  unmanagedReposInContext,
  refreshRepoApproval,
  overriddenYamlApprovalKeys,
  setInstallationDiscoveryError,
} from "./managed-repos.js";
import {
  runSimpleWorkflow,
  resolveRepoRunConfig,
  repoConfigRunRecord,
  prepopulatesPrHeadRef,
  isPrFixShaped,
  resolveAutonomyMerge,
  escalateFixModel,
  isFlakyPromoted,
  type SimpleWorkflowRequest,
} from "./workflows/simple.js";
import { isBotOwnedBranch } from "agentic-pi/dist/bot-branches.js";
import { prScopedWorkflows } from "./engine/pr-state.js";
import {
  buildContextSnapshot,
  effectiveRunApproval,
  enrichIssueThread,
  gateIssueDispatch,
  ISSUE_THREAD_WORKFLOWS,
  resolveDefaultBaseBranch,
  resolveIssueCheckout,
} from "./engine/issue-dispatch.js";
import {
  REVIEW_WORKFLOW,
  bindQueuedReviewCheck,
  installReviewCheckObserver,
  openAndBindReviewCheck,
} from "./engine/review-check.js";
import { installStageObserver } from "./engine/stage-observer.js";
import { installWebhooks } from "./notify/webhook/emitter.js";
import { invalidateBoard } from "./admin/board-cache.js";
import { refreshAutonomyRepos, yamlAutonomyOverridden } from "./autonomy-repos.js";
import { noteBoardRunChange } from "./admin/board-stream.js";
import { runDashboardUrl } from "./notify/model.js";
import { harvestFixMarkers } from "./engine/fix-harvest.js";
import { harvestReviewTriage } from "./engine/review-triage.js";
import { handleSlackReaction, registerSlackAnchor } from "./engine/feedback/slack.js";
import { buildRunDelivery } from "./notify/run-delivery.js";
import { feedbackAnchorObserver, pollFeedbackReactions } from "./cron/feedback-poll.js";
import { drainFeedbackExport } from "./engine/feedback/ingest.js";
import type { RunnerCallbacks } from "./workflows/runner.js";
import { resumeOrphanedWorkflows, resumeSimpleRun, type ResumeOptions } from "./workflows/resume.js";
import { createAdmissionController, type AdmissionController } from "./workflows/admission.js";
import { bootDurable, type DurableBoot } from "./workflows/durable/boot.js";
import { configOptionLayer } from "./workflows/durable/workflows/index.js";
import { reviewLedgerContext } from "./engine/pr-decisions.js";
import { durableTaskId } from "./workflows/durable/git-access.js";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { EventEnvelope } from "./connectors/types.js";
import { JiraWebhookConnector } from "./connectors/jira/connector.js";
import { JiraClient } from "./engine/jira/client.js";
import { logger } from "./logging/logger.js";
import { createStorageGuard } from "./state/storage-guard.js";
import { indexTranscripts } from "./admin/transcript-index.js";
import { SessionLog } from "./session-log.js";
import { logPhaseEnd, logPhaseStart } from "./logging/phase-log.js";
import { triggerActorTypeFor } from "./engine/trigger-actor.js";
import { JiraHealth } from "./engine/jira/health.js";

/**
/**
 * Pre-flight validation — checks that config is sane before starting any
 * services. Exits with code 78 (EX_CONFIG) on configuration errors so
 * Docker's restart policy doesn't loop forever on a misconfigured container.
 */
function validateConfig(config: ReturnType<typeof loadConfig>): void {
  const log = logger("startup");
  const fatal = (msg: string, fields?: Record<string, unknown>) => {
    log.fatal(msg, fields);
    log.fatal("Fix your .env and restart.");
    process.exit(78); // EX_CONFIG — sysexits.h convention
  };

  if (config.githubApp) {
    const { appId, privateKeyPath } = config.githubApp;
    // No installation-id check: installations are DISCOVERED from the App JWT
    // and resolved per repo owner, because an App installed on several accounts
    // has one id per account. `GITHUB_APP_INSTALLATION_ID` is honoured as a
    // legacy fallback when set, and is no longer required.
    if (!appId) {
      fatal("GITHUB_APP_ID is required when the GitHub App is configured.");
    }
    if (!existsSync(resolve(privateKeyPath))) {
      fatal(`GITHUB_APP_PRIVATE_KEY_PATH points to "${privateKeyPath}" which does not exist.`);
    }
    try {
      const content = readFileSync(resolve(privateKeyPath), "utf8");
      if (!content.startsWith("-----BEGIN")) {
        fatal(`GITHUB_APP_PRIVATE_KEY_PATH ("${privateKeyPath}") does not look like a PEM file.`);
      }
    } catch (err: any) {
      fatal(`Cannot read GITHUB_APP_PRIVATE_KEY_PATH ("${privateKeyPath}")`, { err });
    }
  }

  if (!config.webhookSecret && config.githubApp) {
    log.warn("WEBHOOK_SECRET is not set — webhook signature verification is disabled.");
  }
}

/**
 * Boot options. Production (`src/server.ts`) passes none, so every field below
 * defaults to exactly the behaviour the old `main()` had.
 */
export interface StartServerOptions {
  /** Listen port. Default: `config.port`. `0` picks an ephemeral port. */
  port?: number;
  /** Listen address. Default: `0.0.0.0`. */
  hostname?: string;
  /**
   * TEST-ONLY seams for the in-process e2e harness (`tests/e2e/`). Nothing in
   * production sets them, and none of them loosens a validation: each one
   * redirects an external dependency the harness has a fake for.
   */
  /**
   * Durable workflows (#435) to register when `durable.enabled` is set. Phase 1
   * ships none built in; this is where they are handed in until then (the e2e
   * harness passes its fixtures). Ignored when the runtime is off.
   */
  durableWorkflows?: readonly WorkflowDefinition[];
  testing?: {
    /**
     * Point every GitHub client at this REST base URL — the App-authed harness
     * client, installation discovery and token exchange (via
     * `config.githubApp.baseUrl`), and the agent's `github_*` tools (via
     * `ExecutorConfig.githubApiBaseUrl`, the evals' seam). Needs the App
     * configured (`GITHUB_APP_ID`) so the webhook connector mounts.
     */
    githubApiBaseUrl?: string;
    /**
     * Skip the boot-time `docker rm -f` of `lastlight-sandbox` containers. A
     * test process must never reap a developer's live local sandboxes.
     */
    skipOrphanedSandboxCleanup?: boolean;
    /**
     * Called once per `dispatchWorkflow` after the PR dispatch gate decided. A
     * dropped dispatch writes nothing, so this is how a test knows it ran.
     */
    onPrDispatch?: (e: { workflowName: string; decision: "run" | "skip" }) => void;
    /** The same for the build (stage) gate: once per STAGE dispatch, after it decided. */
    onIssueGate?: (e: { decision: "dispatch" | "skip"; reason?: string }) => void;
    /**
     * Point the Slack connector's Web API client at this base URL (the e2e
     * harness's FakeSlack). Needs Slack configured (`SLACK_BOT_TOKEN`).
     */
    slackApiUrl?: string;
  };
}

/** A running server. `close()` is the old SIGINT/SIGTERM shutdown, minus `process.exit`. */
export interface ServerHandle {
  /** The shared Hono app (admin, /api/*, /webhooks/*) — callable in-process via `app.fetch`. */
  app: Hono;
  db: StateDb;
  config: ReturnType<typeof loadConfig>;
  /** The port the HTTP listener bound. */
  port: number;
  close: () => Promise<void>;
}

/**
 * Boot Last Light: load + validate config, open the state DB, wire connectors,
 * the dispatch pipeline, cron and the admin dashboard, open the HTTP listener
 * and start boot recovery. `src/server.ts` is the process entry around it.
 */
export async function startServer(opts: StartServerOptions = {}): Promise<ServerHandle> {
  const testing = opts.testing ?? {};
  const startupLog = logger("startup");
  startupLog.info(`Last Light v${readPackageVersion() ?? "unknown"} — Agent SDK Harness`);
  startupLog.info("====================================");

  // Load and validate config + overlay assets before starting anything. These
  // throw on a broken/empty overlay, a cron targeting a missing workflow, or a
  // phase whose prompt/skill can't resolve — all unfixable by a restart, so we
  // exit 78 (EX_CONFIG) to stop Docker's restart policy from looping.
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
    configureWorkflowAssets({
      builtInRoot: config.builtInRoot,
      overlayRoot: config.overlayDir,
      disabled: config.disabled,
    });
    validateAssets(config.routes, logger("workflows"));
  } catch (err: unknown) {
    startupLog.fatal((err as Error).message, { err });
    startupLog.fatal("Fix your config/overlay and restart.");
    process.exit(78); // EX_CONFIG — sysexits.h convention
  }
  validateConfig(config);
  // The durable-workflow BlobStore (#435 decision 17): installed before
  // anything can ask for it. Building it never loads the S3 SDK.
  const blobStore = createBlobStore(config.durable, config.stateDir);
  installBlobStore(blobStore);
  startupLog.info("Blob store", { adapter: blobStore.kind, retentionDays: config.durable.retentionDays });
  moveLegacyUnitSurveyCache(config.stateDir, blobStore, logger("blob-store"));
  // Test seam: every App-authed client built from runtime config (the harness
  // client below, the repo-config and post-review fallbacks) reads `baseUrl`.
  if (testing.githubApiBaseUrl && config.githubApp) config.githubApp.baseUrl = testing.githubApiBaseUrl;
  const packageJson = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version?: string };
  await initTelemetry(config.otel, { packageVersion: packageJson.version });
  let telemetryShutdownStarted = false;
  const configLog = logger("config");
  configLog.info(
    config.otel.enabled ? "otel enabled" : "otel disabled",
    config.otel.enabled
      ? {
          service: config.otel.serviceName,
          forwardToSandbox: config.otel.forwardToSandbox,
          includeContent: config.otel.includeContent,
        }
      : undefined,
  );

  configLog.info("Port and model", { port: config.port, model: config.model });
  const modelOverrides = Object.entries(config.models).filter(([k]) => k !== "default");
  if (modelOverrides.length > 0) {
    configLog.info("Model overrides", {
      overrides: Object.fromEntries(modelOverrides),
    });
  }

  // Clean up any sandbox containers left over from a previous run
  if (!testing.skipOrphanedSandboxCleanup) cleanupOrphanedSandboxes();

  // Ensure state directory structure exists (mountable as Docker volume)
  for (const sub of ["sessions", "logs", "sandboxes"]) {
    mkdirSync(resolve(config.stateDir, sub), { recursive: true });
  }
  configLog.info("State dirs", { stateDir: config.stateDir, sessionsDir: config.sessionsDir });
  // Crons, event dispatch and /health ask this before starting work: a state
  // directory that cannot be written (full or read-only disk) pauses new work.
  const storage = createStorageGuard({ dir: config.stateDir, log: logger("storage") });
  configLog.info("Sandbox backend", { backend: config.sandbox });

  // Regenerate egress firewall configs (nginx ssl_preread + coredns) from
  // the allowlist source of truth. Only meaningful for the docker backend;
  // cheap enough to do unconditionally so a backend switch doesn't leave
  // stale configs on disk. The docker backend forwards sandbox telemetry
  // through the in-network OTEL collector (reached by IP), so the strict
  // SNI allowlist no longer needs collector hosts — that hop happens on
  // the collector's trusted outbound leg, not through the firewall.
  const proxyDir = writeEgressFirewallConfigs(config.stateDir);
  configLog.info("Egress firewall configs", { dir: proxyDir });
  for (const { host, coveredBy } of gatewayHostsStillAllowed()) {
    configLog.warn("Gateway-only provider host stays reachable from docker sandboxes", {
      host,
      coveredBy,
      reason: `allowlist entry ${coveredBy} also matches its subdomains`,
    });
  }

  // Model gateway (docker backend): the nginx config that holds the keys of
  // `sandboxGateway` providers, mode 0600. Removed again when no provider uses
  // it. Throws on a missing key or one nginx can't carry — fail the boot
  // rather than start runs that can't authenticate.
  const modelGatewayPath = await writeModelGatewayConfig(config.stateDir, process.env, config.sandbox, (msg, fields) =>
    configLog.warn(msg, fields),
  );
  configLog.info("Model gateway config", { path: modelGatewayPath ?? "none (no sandboxGateway provider)" });

  // Generate the in-network OTEL collector config (docker backend). Derived
  // from the harness's OTEL_* backend env so the collector re-exports to the
  // same backend the harness uses — with auth headers that stay host-side.
  // Forwarding is gated on telemetry being active: when disabled (or sandbox
  // forwarding off) the collector renders an inert debug-only config so the
  // static collector IP can't be used as a sandbox exfil path.
  const collectorConfigPath = writeOtelCollectorConfig(config.stateDir, {
    active: config.otel.enabled && config.otel.forwardToSandbox,
  });
  configLog.info("OTEL collector config", {
    path: collectorConfigPath,
    forwarding: config.otel.enabled && config.otel.forwardToSandbox ? "active" : "disabled",
  });

  // Initialize state database first — ChatRunner needs SessionManager
  // (DB-backed) at construction time.
  // open() normalizes both forms (plan locked decision 9): a DATABASE_URL like
  // "file:/app/data/lastlight.db" passes through untouched; the bare dbPath
  // fallback gets resolved + `file:`-prefixed inside open(). Do NOT prefix here.
  const dbTarget = config.database.url ?? config.dbPath;
  const db = await StateDb.open(dbTarget, {
    driver: config.database.driver,
    poolMax: config.database.poolMax,
  });
  // NEVER log dbTarget raw: on the Postgres runtime it carries the userinfo,
  // and operational logs go to a sink that outlives the process.
  configLog.info("Database", { path: redactDbUrl(dbTarget), dialect: db.dialect });

  // The dashboard's repo approval state (Config → Managed repos) lives in the
  // state db and wins over the overlay's managedRepos / requireRepoApproval once
  // written. Load it before anything can route an event; a failed read here is
  // fatal on purpose (the db is unusable). Re-read every minute so a second
  // process sharing the db picks up changes; a failed re-read keeps the last copy.
  // The autonomy allow-list (board + ready-for-agent builds) follows the same
  // rule: a stored row from Config → Managed repos wins over `autonomy.repos`.
  await refreshRepoApproval(db);
  await refreshAutonomyRepos(db);
  const overriddenApprovalKeys = overriddenYamlApprovalKeys();
  if (overriddenApprovalKeys) {
    configLog.warn(
      "Managed repos are set from the dashboard; the overlay's values are ignored until Config → Managed repos → Reset to config",
      { ignored: overriddenApprovalKeys },
    );
  }
  if (yamlAutonomyOverridden()) {
    configLog.warn(
      "Autonomous builds are set from the dashboard; the overlay's autonomy.repos is ignored until Config → Managed repos → Reset to config",
      { ignored: ["autonomy.repos"] },
    );
  }
  setInterval(() => {
    refreshRepoApproval(db).catch((err: unknown) =>
      configLog.warn("Repo approval refresh failed; keeping the last copy", { err }),
    );
    refreshAutonomyRepos(db).catch((err: unknown) =>
      configLog.warn("Autonomy repos refresh failed; keeping the last copy", { err }),
    );
  }, 60_000).unref();

  // Session manager for messaging connectors (shared across Slack, Discord, etc.)
  const sessionManager = new SessionManager(db.client, db.dialect);

  // In-process chat runner backs the messaging chat skill. One pi-ai
  // conversation per Slack/Discord thread; locked down to read-only
  // GitHub tools plus a `read_skill` tool that exposes the curated
  // chat skill catalogue. Skills are listed in the system prompt via
  // an XML <available_skills> block; the agent pulls full SKILL.md on
  // demand — same progressive-disclosure model the sandbox phases use.
  const chatSkills = loadChatSkillCatalogue();
  const readSkill = buildReadSkillTool(chatSkills.skills);
  // Resolve GitHub auth once (App wins; PAT fallback; else none). Drives the
  // chat GitHub tools, the harness client, and the chat prompt's tool section.
  const githubAuth = resolveGithubAuth(config);
  const chatGithubAuth =
    githubAuth?.kind === "app"
      ? {
          appId: githubAuth.appId,
          privateKeyPath: githubAuth.privateKeyPath,
          installationId: githubAuth.installationId,
        }
      : githubAuth?.kind === "token"
        ? { token: githubAuth.token }
        : undefined;
  // Boot-stable — the persona doesn't change under us, so it stays out of the
  // per-turn thunk below and off the filesystem on every chat message.
  const agentContext = loadAgentContext();
  const chatRunner = new ChatRunner(
    {
      model: resolveModel(config.models, "chat"),
      thinking: resolveVariant(config.variants, "chat"),
      // A thunk, not a string: the suffix advertises the ENABLED workflow set,
      // and the dashboard's per-workflow kill switch changes that without a
      // restart. The persona and skill catalogue are boot-stable, so only the
      // suffix is re-derived (and it caches on the loader's asset version).
      // The kill-switch predicate `chatSystemSuffix` takes stays SYNCHRONOUS
      // (it is applied inside `.filter()` callbacks), so the enabled set is
      // resolved ONCE per turn here and closed over — one read rather than one
      // per workflow.
      systemPrompt: async () => {
        const overrides = await db.getAllWorkflowOverrides();
        return (
          agentContext +
          chatSystemSuffix(githubAuth !== undefined, {
            // Same rule as `db.isWorkflowEnabled`: enabled unless an explicit
            // row says otherwise.
            isWorkflowEnabled: (name) => overrides.get(name)?.enabled ?? true,
          }) +
          chatSkills.catalogueXml
        );
      },
      github: chatGithubAuth,
      extraTools: chatSkills.skills.length > 0
        ? { tools: [readSkill.tool], execute: readSkill.execute }
        : undefined,
    },
    sessionManager,
  );
  const chatLog = logger("chat");
  if (chatSkills.skills.length > 0) {
    chatLog.info("Loaded skills", { names: chatSkills.skills.map((s) => s.name) });
  } else {
    chatLog.warn("No skills loaded — frontmatter missing or no matching SKILL.md found");
  }

  // The App may be installed on several ACCOUNTS, each with its own installation
  // id — and a token minted against the wrong one is rejected. The directory is
  // the single owner→installation authority every mint and every App-authed
  // Octokit resolves through, so it has to exist before either.
  if (config.githubApp) {
    initInstallationDirectory({
      appId: config.githubApp.appId,
      privateKeyPath: config.githubApp.privateKeyPath,
      fallbackInstallationId: config.githubApp.installationId,
      baseUrl: config.githubApp.baseUrl,
    });
  }

  // GitHub API client for harness-level operations (posting comments, fetching
  // issues). App auth when configured; otherwise a PAT (read-only unless the
  // token carries write scope); null in chat-only mode.
  const github = config.githubApp
    ? new GitHubClient(config.githubApp)
    : config.githubToken
      ? GitHubClient.withToken(config.githubToken)
      : null;

  // The `last-light/review` check is a PROJECTION OF RUN STATE (09 → S2): this
  // is the one wiring that makes every terminal transition — `simple.ts`,
  // `resume.ts`, the queued-run TTL expiry, the admin cancel — conclude an open
  // check, instead of a `.then()` on an in-memory promise that a deploy,
  // a crash or an admission-queued run silently outlives.
  installReviewCheckObserver(db, {
    github,
    botLogin: config.botLogin,
    botMention: `@${config.botName}`,
  });

  // The STAGE LABEL is a projection of run state in exactly the same sense, and
  // is wired here for exactly the same reason (`src/engine/stage-observer.ts`).
  // The dispatch gate moves an issue onto `agent-building`; this is the only
  // thing that ever moves it off, so without it every issue the pipeline picks
  // up strands there while the run that owns it has long since finished.
  // The board stream's run-side signal. The GitHub half of a card is cached
  // and the run half is read live, so a run FINISHING changes what the board
  // shows without touching the cache — invisible to `boardRevision` alone.
  // A counter bump satisfies the observer contract (synchronous, never throws,
  // never re-enters the store) exactly.
  db.runs.addTerminalObserver(() => noteBoardRunChange());

  installStageObserver(db, {
    github,
    // A moved label makes the board's cached copy wrong, and the board is the
    // surface somebody is watching this happen on. Without this the card shows
    // its run as FAILED while still sitting in the "building" column until the
    // TTL lapses — the run read is live, the label read is cached, and the card
    // disagrees with itself in the meantime.
    onAdvanced: (repo) => invalidateBoard(repo),
  });

  // Outgoing webhooks (`webhooks:`): run started, approval requested, finished.
  // Inert without config. Wired as store observers for the same reason as the
  // two projections above: every path into those transitions goes through the
  // store, so no dispatch path can be added without its event.
  const webhookLog = logger("webhooks");
  const webhookEmitter = installWebhooks(db, config, process.env, webhookLog);
  if (webhookEmitter) webhookLog.info("Outgoing webhooks enabled", { endpoints: config.webhooks.length });

  // Feedback signals recorded while telemetry was off carry no export watermark
  // (issue #255), so enabling OTel later can still put them on the traces they
  // grade instead of starting the backend from zero. Bounded per boot; a no-op
  // when telemetry is disabled or there is no backlog.
  if (config.feedback.enabled && config.feedback.otel) await drainFeedbackExport(db);

  // Discover the repos the App can access — across EVERY installation — and seed
  // the managed-repo list. When the overlay's `managedRepos` is empty this
  // becomes the effective allowlist (getManagedRepos falls back to the union); a
  // configured list still wins. Kept live afterwards by installation webhooks
  // (github-webhook.ts). Non-fatal: on failure we fall back to whatever
  // `managedRepos` config provides. Runs before the HTTP listener opens, so the
  // list is warm before the first event.
  if (github && config.githubApp) {
    const githubLog = logger("github");
    try {
      const grants = await github.listAllInstallationRepos();
      for (const grant of grants) {
        if (grant.error) {
          githubLog.warn("Installation repo discovery failed for one account", {
            account: grant.account,
            installationId: grant.installationId,
            error: grant.error,
          });
          setInstallationDiscoveryError(grant.installationId, grant.account);
          continue;
        }
        setInstallationRepos(grant.installationId, grant.repos);
      }
      githubLog.info("Discovered App installations", {
        installations: grants.length,
        accounts: grants.map((g) => `${g.account}=${g.installationId}(${g.repos.length})`).join(","),
      });
      if (grants.length === 0) {
        githubLog.warn(
          "The GitHub App has no installations — install it on an account before it can act",
        );
      }
    } catch (err) {
      githubLog.warn("Installation discovery failed", { err });
    }
  }

  // Configure git with a GitHub App token — only meaningful when the operator
  // opted into a global `~/.gitconfig` write (LASTLIGHT_WRITE_GLOBAL_GIT=1) and
  // only defensible with a single installation, since a global credential can
  // name exactly one. Every agent run mints its own owner-scoped token
  // regardless, so this is non-fatal and skipped when ambiguous.
  if (config.githubApp) {
    const gitAuthLog = logger("git-auth");
    try {
      const soleInstallation = await getInstallationDirectory()?.soleInstallationId();
      if (soleInstallation) {
        await configureGitAuth({
          appId: config.githubApp.appId,
          privateKeyPath: config.githubApp.privateKeyPath,
          installationId: soleInstallation,
          botLogin: config.botLogin,
          baseUrl: config.githubApp.baseUrl,
        });
      }
    } catch (err: any) {
      gitAuthLog.warn("Initial token mint failed (will retry per-execution)", { err });
    }
  }

  // Late-bound: constructed after resumeOpts (below) because it closes over
  // resumeOpts. dispatchWorkflow closures run long after boot, so assignment
  // before first use is safe. Mirrors the cron/notifier late-bound patterns.
  let admissionController: AdmissionController;
  // Late-bound like the controller: dispatchWorkflow closes over it.
  let durable: DurableBoot | undefined;

  /**
   * Gate, project and place a dispatch against a PR (`engine/pr-dispatch.ts`),
   * for both engines' branches of `dispatchWorkflow` below.
   */
  const prDispatchFor = async (
    req: PrDispatchRequest,
  ): Promise<PrDispatch> => {
    const result = await preparePrDispatch(req, { db, github, botLogin: config.botLogin, botName: config.botName });
    testing.onPrDispatch?.({ workflowName: req.workflowName, decision: result.decision });
    return result;
  };

  /**
   * The build (stage) dispatch gate (`engine/issue-dispatch.ts`), for both
   * engines' branches of `dispatchWorkflow` below. Stamps the context on a
   * let-through stage dispatch.
   */
  const issueGateFor = async (context: Record<string, unknown>, repo: string) => {
    const result = await gateIssueDispatch({ context, repo }, { db, github });
    if (result.decision === "skip") testing.onIssueGate?.({ decision: "skip", reason: result.reason });
    else if (result.gated) testing.onIssueGate?.({ decision: "dispatch" });
    return result;
  };

  /**
   * Dispatch a workflow by name. Used by webhook events, cron jobs, and the
   * /api/run endpoint. Every dispatch creates a workflow_run row visible in
   * the dashboard, regardless of whether it's a single-phase workflow (like
   * issue-triage) or a multi-phase one.
   *
   * The router still uses skill names for backwards compat — for the four
   * agent skills they're 1:1 with workflow names.
   */
  const dispatchWorkflow = async (
    workflowName: string,
    context: Record<string, unknown>,
    onRunStart?: (runId: string) => Promise<void>,
  ): Promise<{ success: boolean; error?: string; paused?: boolean; queued?: boolean }> => {
    const log = logger("dispatch");
    // Slack-initiated workflows (explore, /explore) carry a
    // `slack:{team}:{channel}:{thread}` triggerId and don't require a
    // managed `repo` — their postComment goes back to the Slack thread.
    const slackTriggerId = typeof context.triggerId === "string" && context.triggerId.startsWith("slack:")
      ? (context.triggerId as string)
      : undefined;
    // A Jira-started run carries `jira:{site}:{KEY}` (and always a mapped repo):
    // the ticket is its subject, so the run is keyed on it and replies to it (#501).
    const jiraTriggerId = typeof context.triggerId === "string" && context.triggerId.startsWith("jira:")
      ? (context.triggerId as string)
      : undefined;

    const repoStr = context.repo as string | undefined;
    if (!repoStr && !slackTriggerId) {
      const msg = `dispatchWorkflow(${workflowName}): missing 'repo' in context`;
      log.error(msg, { workflowName });
      return { success: false, error: msg };
    }
    const [owner, repo] = repoStr && repoStr.includes("/")
      ? repoStr.split("/")
      : repoStr
      ? ["", repoStr]
      : ["", ""];
    if (repoStr && (!owner || !repo)) {
      const msg = `dispatchWorkflow(${workflowName}): invalid repo format '${repoStr}'`;
      log.error(msg, { workflowName, repoStr });
      return { success: false, error: msg };
    }

    // Choke-point managedRepos guard: every trigger path (webhook, router,
    // cron, `/api/*`, resume) funnels through here, so this is the one place
    // that guarantees no workflow acts on a repo outside the allowlist —
    // notably the direct CLI/API triggers, which don't pass through the
    // connector/router ingress filters. Contexts with no concrete repo (Slack
    // triggers) yield an empty list and pass through untouched.
    const unmanaged = unmanagedReposInContext(context);
    if (unmanaged.length > 0) {
      const msg = `dispatchWorkflow(${workflowName}): refusing unmanaged repo(s): ${unmanaged.join(", ")}`;
      log.warn(msg, { workflowName, unmanaged });
      return { success: false, error: msg };
    }

    // Choke-point admin kill switch. `runSimpleWorkflow` reads it too — and
    // stays the backstop, since it is the function `apps/evals` calls — but it
    // reads it at the BOTTOM of the stack, after everything below has already
    // been paid for: the repo config layer, `resolvePrState`'s GitHub reads,
    // `resolveSpecContext`'s obligation reads, and the review gate, whose
    // `carried-over` placeholder is exempt from the `attention` route limit and
    // so could post a check on behalf of a workflow that is switched off. This
    // is the cron / `/api/run` / resume half of the same fix the dispatcher
    // makes for the webhook and Slack routes.
    //
    // `success: true`, matching `runSimpleWorkflow`: a disabled workflow is a
    // deliberate setting, not a failure, and a cron fan-out must not paint
    // itself red or count the skip against `failures`.
    if (!(await db.isWorkflowEnabled(workflowName))) {
      log.info("Skipped — disabled in admin dashboard", { workflowName, repo: repoStr });
      return { success: true };
    }

    // Actor logging (issue #205): who triggered this run and how, for the run
    // row on either engine. Callers can set `triggerActorType` explicitly (the
    // cron manual-fire / api routes); otherwise derive it from the dispatch
    // shape (a `jira:` trigger is `jira`, a `slack:` one `slack`, …).
    // `triggeredBy` defaults to the acting handle (`sender`).
    const runActor: { triggeredBy: string | undefined; triggerActorType: TriggerActorType } = {
      triggeredBy:
        (typeof context.triggeredBy === "string" && context.triggeredBy) ||
        (typeof context.sender === "string" ? context.sender : undefined),
      triggerActorType: triggerActorTypeFor({
        explicit: context.triggerActorType,
        triggerId: slackTriggerId ?? jiraTriggerId,
        source: context.source,
        triggerType: context._triggerType,
      }),
    };

    // A registered durable workflow (#435) is queued as a durable run; admission
    // starts it. Only reachable with `durable.enabled` AND a definition of this
    // name registered, so every YAML workflow keeps the path below.
    //
    // It crosses the repo config layer and the PR-scoped dispatch gate exactly
    // as the YAML path below does (the refusal, then the run lock / dedup /
    // escalation through `preparePrDispatch`, shared with the YAML path), and reads both ONCE,
    // here, into the run's frozen input (decision 20): the effective
    // models/variants as an option layer, the PR snapshot's projection and
    // checkout as vars, and the issue side of the checkout (`resolveIssueCheckout`:
    // `branch`, the synthesized pre-clone, the default base, `issueDir`) with
    // the rest of the YAML run's run-scope template names.
    // The build (stage) gate too (`gateIssueDispatch`), its result frozen into
    // the run's options and row context.
    const durableDef = durable?.definition(workflowName);
    if (durable && durableDef) {
      const { repoConfig, refusal } = await resolveRepoRunConfig(workflowName, context, { client: github });
      if (refusal) {
        const msg = `dispatchWorkflow(${workflowName}): refusing repo-disabled workflow: ${refusal}`;
        log.warn(msg, { workflowName, refusal });
        return { success: false, error: msg };
      }
      // The build (stage) gate, shared with the YAML branch below. Its result
      // is frozen into the run: `_autonomous` / `_stage` / `_autonomyGates`
      // onto the row context (build-gate.ts reads active rows' `_autonomous`
      // for the concurrency ceiling; the stage observer reads `_stage`), and
      // the effective approval map + autonomy merge into the options layer.
      if ((await issueGateFor(context, repoStr ?? "")).decision === "skip") return { success: true };
      // The lock's span is still `prScopedWorkflows()` (the YAML's `pr_scoped`);
      // a port declares the same on its policy, pinned by its parity test.
      const prDispatch = await prDispatchFor({
        workflowName,
        context,
        repoConfig,
        owner,
        repo,
        policy: {
          prScoped: prScopedWorkflows().has(workflowName) || durableDef.policy.prScoped === true,
          prFixShaped: durableDef.policy.prFixShaped === true,
          prepopulatePrHeadRef: durableDef.policy.prepopulatePrHeadRef === true,
        },
      });
      if (prDispatch.decision === "skip") return { success: true };
      const { projection: prProjection, checkout } = prDispatch;
      // The run's effective config, frozen into its options (decision 20): the
      // approval map with the stage's gates unioned in (add-only), the gate
      // budget, and the autonomy facts the build gate stamped on the context.
      const runGate = repoConfig?.gate ?? effectiveGate();
      const autonomyMerge = resolveAutonomyMerge(context, getAutonomyConfig().stages);
      // The fix family's per-attempt policy, composed as `runSimpleWorkflow`
      // composes the YAML run's, from the same two facts the snapshot projected
      // (`priorAttempts`, `flakyDeferrals`) and the run's effective `fix:`
      // block: the model escalation (`escalateFixModel`, above
      // `fix.escalateModelAfterAttempt`) and the `flaky` promotion
      // (`isFlakyPromoted`, `fix.maxFlakyDeferrals`). Frozen into the options.
      const runFix = repoConfig?.fix ?? config.fix;
      const fixShaped = durableDef.policy.prFixShaped === true;
      const priorAttempts = Array.isArray(prProjection.priorAttempts) ? prProjection.priorAttempts.length : undefined;
      const flakyDeferrals = typeof prProjection.flakyDeferrals === "number" ? prProjection.flakyDeferrals : undefined;
      const configLayer = configOptionLayer(workflowName, {
        models:
          escalateFixModel(workflowName, repoConfig?.models ?? config.models, priorAttempts, runFix, fixShaped) ??
          config.models,
        fix: runFix,
        flakyPromoted: isFlakyPromoted(flakyDeferrals, runFix),
        variants: repoConfig?.variants ?? config.variants,
        approval: effectiveRunApproval(repoConfig?.approval ?? config.approval, context),
        gate: runGate,
        autonomous: context._autonomous === true,
        autonomyMerge,
        review: repoConfig?.review ?? config.review,
      });

      // The YAML branch's `wantsReviewCheck`, on the run's effective review block.
      const reviewCheckHead =
        workflowName === REVIEW_WORKFLOW &&
        (repoConfig?.review ?? config.review).postsCheck &&
        typeof prProjection.headSha === "string" &&
        prProjection.headSha
          ? prProjection.headSha
          : undefined;

      const issueNumber = typeof context.issueNumber === "number" ? context.issueNumber : undefined;
      const prNumber = typeof context.prNumber === "number" ? context.prNumber : undefined;
      // A PR is its own GitHub number: the YAML path keys its row, trigger and
      // workspace on `issueNumber ?? prNumber`, and the PR run lock and dedup
      // look runs up by exactly that trigger id (`prTriggerId`).
      const number = issueNumber ?? prNumber;
      const triggerId =
        slackTriggerId ??
        (typeof context.triggerId === "string" ? context.triggerId : `${owner}/${repo}${number ? `#${number}` : ""}`);
      const id = randomUUID();
      // The workspace key, in the YAML engine's shapes (see `durableTaskId`),
      // named in the vars the steps read and on the row the cancel route reads.
      const taskId =
        typeof context.taskId === "string"
          ? context.taskId
          : durableTaskId({ policy: durableDef.policy, workflow: workflowName, repo, number, runId: id });
      const issueTitle =
        typeof context.title === "string" ? context.title : typeof context.issueTitle === "string" ? context.issueTitle : "";
      // The issue side of the checkout (`engine/issue-dispatch.ts`): the run's
      // `{{branch}}` (the PR head, else a synthesized `lastlight/N-<slug>`),
      // what the sandbox pre-clones (the PR checkout wins, as on the YAML
      // path), the base (the PR's, else the repo default) and `{{issueDir}}`.
      const issue = await resolveIssueCheckout(
        {
          workflowName,
          runId: id,
          owner,
          repo,
          number,
          issueTitle,
          prePopulateBranch: checkout.prePopulateBranch,
          baseBranch: checkout.baseBranch,
          prepopulateSynthBranch: durableDef.policy.prepopulateSynthBranch === true,
          config: { buildAssets: config.buildAssets, sandbox: config.sandbox },
        },
        { github, log },
      );
      // The YAML run's run-scope template names (`runSimpleWorkflow`'s ctx),
      // frozen into the input so every execution renders the same values.
      const publicBase = config.publicUrl ? String(config.publicUrl).replace(/\/+$/, "") : "";
      const sandboxTimeouts = getSandboxTimeouts();
      const runScope = {
        branch: issue.branch,
        ...(issue.prePopulateBranch ? { prePopulateBranch: issue.prePopulateBranch } : {}),
        ...(issue.baseBranch ? { baseBranch: issue.baseBranch } : {}),
        issueDir: issue.issueDir,
        externalizeArtifacts: config.buildAssets === "server",
        skipAgentPublish: config.buildAssets === "server",
        ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}),
        artifactBaseUrl: publicBase ? `${publicBase}/admin/api/public/artifacts/${owner}/${repo}/${issue.issueKey}` : "",
        botMention: `@${getBotName()}`,
        // A dependency-update bot owns the branch: `dependabot-ci-fix` drives
        // the bot instead of pushing, and its messages say so (#442).
        botOwnedBranch: isBotOwnedBranch(issue.branch),
        // `runSimpleWorkflow`'s ctx: the bootstrap label the guardrails prompt
        // names, the effective gate budget (`{{gate.timeoutSeconds}}`) and the
        // sandbox timeouts. (`review` is never seeded: build's reviewer loop
        // output is `{{review.*}}`.)
        bootstrapLabel: config.bootstrapLabel,
        gate: runGate,
        timeouts: {
          agentSeconds: sandboxTimeouts.agentTimeoutSeconds,
          commandSeconds: sandboxTimeouts.commandTimeoutSeconds,
          untilBashSeconds: sandboxTimeouts.untilBashTimeoutSeconds,
        },
      };
      // The issue thread, for a port that declares it (`build`, `pr-fix`,
      // `explore`): after the checkout's reads, in the YAML path's order.
      const combinedContext = durableDef.policy.enrichIssueThread
        ? await enrichIssueThread(github, { owner, repo, issueNumber }, { log })
        : undefined;
      const rawBody = typeof context.body === "string" ? context.body : typeof context.issueBody === "string" ? context.issueBody : "";
      const sender = typeof context.sender === "string" ? context.sender : "unknown";
      // `{{contextSnapshot}}`, as `runSimpleWorkflow` builds it (shared code).
      const contextSnapshot = buildContextSnapshot({
        owner,
        repo,
        issueNumber,
        issueTitle,
        issueBody: rawBody,
        commentBody: typeof context.commentBody === "string" ? context.commentBody : undefined,
        sender,
        branch: issue.branch,
        combinedContext,
      });
      try {
        await durable.enqueue({
          id,
          workflow: workflowName,
          triggerId,
          owner: owner || undefined,
          repo: repo || undefined,
          issueNumber: number,
          triggeredBy: runActor.triggeredBy,
          triggerActorType: runActor.triggerActorType,
          // `owner` + BARE `repo`, as a step's git access reads them, plus the
          // template names the YAML path gives the same fields
          // (`SimpleWorkflowRequest`: `issueTitle`, `issueBody`, `issueLabels`),
          // so a port's prompt renders what its YAML prompt rendered.
          vars: JSON.parse(
            JSON.stringify({
              // Less the webhook's raw `_prState`: its projection is below.
              ...Object.fromEntries(Object.entries(context).filter(([k]) => k !== "_prState")),
              owner,
              repo,
              taskId,
              issueTitle,
              // As the YAML ctx's `issueNumber ?? prNumber ?? 0`.
              issueNumber: number ?? 0,
              // Cleared when the thread is enriched, as on the YAML path.
              issueBody: combinedContext ? "" : rawBody,
              sender,
              contextSnapshot,
              ...(combinedContext ? { combinedContext } : {}),
              ...(Array.isArray(context.labels) ? { issueLabels: context.labels } : {}),
              // As the YAML ctx's `commentBody: request.commentBody || ""`.
              commentBody: typeof context.commentBody === "string" ? context.commentBody : "",
              // The dispatch-time PR snapshot, projected as the YAML run's
              // template context is (`checksState`, `mayMerge`, `prLabels`, …,
              // plus `prState` and `explicitRequest`): the run reads the PR as
              // it was when the gate let it through.
              ...prProjection,
              // pr-review with the evidence pipeline on: the review ledger's
              // template keys (`priorReviewJson` for `units`, `priorLedger`
              // for `select`), which the YAML runner derives from the row's
              // snapshot at run time (#429). Vars only, never the row: the
              // row already carries the snapshot they come from.
              ...(prProjection.analysisEnabled === "true" ? reviewLedgerContext(prProjection.prState) : {}),
              // Where the sandbox pre-clones (`durableGitAccess` reads
              // `prePopulateBranch`, `baseBranch`, `headFetchRef`), and the
              // rest of the run scope.
              ...(checkout.headFetchRef ? { headFetchRef: checkout.headFetchRef } : {}),
              ...runScope,
            }),
          ) as Record<string, never>,
          optionLayers: configLayer ? [configLayer] : [],
          context: {
            taskId,
            // As the YAML row stores them (the dashboard's artifact links and
            // the approval view read `branch` / `issueDir` off the row).
            branch: issue.branch,
            issueDir: issue.issueDir,
            ...(issue.prePopulateBranch ? { prePopulateBranch: issue.prePopulateBranch } : {}),
            ...(issue.baseBranch ? { baseBranch: issue.baseBranch } : {}),
            ...(context.channelId ? { channelId: context.channelId } : {}),
            ...(context.threadId ? { threadId: context.threadId } : {}),
            // A Jira-started run's ticket (#501): its messages go back there.
            ...(context.jira ? { jira: context.jira } : {}),
            ...(context.sender ? { sender: context.sender } : {}),
            ...(context.issueTitle ? { issueTitle: context.issueTitle } : {}),
            // The build gate's marks, as the YAML row carries them in `extra`:
            // `_autonomous` is what build-gate.ts counts for the concurrency
            // ceiling (read off every ACTIVE row), `_stage` what the stage
            // observer advances labels by, `_autonomyGates` the dashboard's record.
            ...(typeof context._stage === "string" ? { _stage: context._stage } : {}),
            ...(context._autonomous === true ? { _autonomous: true } : {}),
            ...(context._autonomyGates ? { _autonomyGates: context._autonomyGates } : {}),
            // Started from a chat message: the bridge posts the dispatcher's
            // closing line when the run finishes (see `DurableBridge.finish`).
            ...(context._triggerType === "chat" ? { replyOnFinish: true } : {}),
            // The repo layer this run was configured from, in the persisted
            // form the YAML row records (`repoConfigRunRecord`): its tree sha
            // is what every execution restores the run's assets from.
            ...(repoConfig ? { repoConfig: repoConfigRunRecord(repoConfig) } : {}),
            // The snapshot on the row, as the YAML row carries it: the next
            // dispatch's run lock (`context.headSha`), per-head-SHA dedup and
            // escalation record (`context.prState`) read it back from here.
            ...prProjection,
          },
          // The `last-light/review` check, opened and bound to the row the
          // moment it exists, before admission can run (or finish) it: a
          // durable run is always created `queued`, so this is the YAML
          // path's `bindQueuedReviewCheck` and `onRunStart` binding in one.
          // The run store's terminal observer concludes it, as for a YAML row.
          ...(reviewCheckHead
            ? {
                afterCreate: async (runId: string) => {
                  await openAndBindReviewCheck(
                    db,
                    runId,
                    { owner, repo, headSha: reviewCheckHead, detailsUrl: runDashboardUrl(config.publicUrl, runId, workflowName) },
                    { github, botLogin: config.botLogin },
                  );
                },
              }
            : {}),
        });
      } catch (err) {
        log.warn("durable enqueue refused", { workflowName, err });
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
      await onRunStart?.(id);
      return { success: true, queued: true };
    }

    // Per-repository config layer (issue #180). Resolved at the SAME choke
    // point and for the same reason as the guard above: every trigger path
    // funnels through here, so one call covers webhook, router, cron, `/api/*`
    // and approval-resume alike. Never throws and never fails a run — a GitHub
    // outage or a malformed `.lastlight/lastlight.yml` degrades to the
    // un-overridden operator config with a warning. `github` is `null` in
    // chat-only mode, which skips the layer entirely.
    const { repoConfig, refusal } = await resolveRepoRunConfig(workflowName, context, { client: github });
    if (refusal) {
      // The repo opting itself out via `disabled.workflows`. Same refusal shape
      // as the unmanaged-repo guard, so every caller already handles it.
      const msg = `dispatchWorkflow(${workflowName}): refusing repo-disabled workflow: ${refusal}`;
      log.warn(msg, { workflowName, refusal });
      return { success: false, error: msg };
    }

    // ── The BUILD dispatch gate (the issue side of the same rule) ──────────
    //
    // The ISSUE-side twin of the PR gate below, at the same choke point:
    // `gateIssueDispatch` (`engine/issue-dispatch.ts`, shared with the durable
    // branch above) gates a stage dispatch and stamps the let-through one
    // `_autonomous` + `_autonomyGates`, which ride `request.extra` into the run
    // (the approval union and `resolveAutonomyMerge` in `workflows/simple.ts`).
    // A skip is `success: true`, as the PR gate's is.
    if ((await issueGateFor(context, repoStr ?? "")).decision === "skip") return { success: true };

    // ── The PR dispatch gate (09-state-machine.md → S3) ─────────────────────
    //
    // One resolved snapshot per dispatch, the gate (run lock, per-head-SHA
    // dedup, escalation) for the routes that have not already decided, the
    // snapshot's projection and the PR checkout: `engine/pr-dispatch.ts`, the
    // same call the durable branch above makes. A skip is not an error: the
    // harness correctly determined there is nothing to do, and reporting it as
    // a failure would paint a cron tick red and count against a fan-out's
    // `failures`.
    const prDispatch = await prDispatchFor({
      workflowName,
      context,
      repoConfig,
      owner,
      repo,
      policy: {
        prScoped: prScopedWorkflows().has(workflowName),
        prFixShaped: isPrFixShaped(workflowName),
        prepopulatePrHeadRef: prepopulatesPrHeadRef(workflowName),
      },
    });
    if (prDispatch.decision === "skip") return { success: true };
    const { prState, projection: prProjection, checkout } = prDispatch;

    // ── The `last-light/review` check (09 → S2) ─────────────────────────────
    //
    // Created at the one choke point every route crosses, rather than in the
    // webhook branch of the dispatcher — a cron-, comment-, Slack- or
    // CLI-triggered review used to get no check at all — and completed from the
    // run's TERMINAL TRANSITION, so it can no longer strand `in_progress` across
    // a deploy. Reaching this line means some gate already said "run".
    //
    // CREATION AND PERSISTENCE ARE ONE STEP, and that is the whole of this
    // helper. The check used to be created here, unconditionally, and recorded
    // on `scratch.reviewCheck` only inside `onRunStart` — but `runSimpleWorkflow`
    // returns `{ queued: true }` BEFORE it invokes `onRunStart` when the run is
    // over the concurrency cap (and again on a duplicate trigger for an
    // already-queued run). The check was then created, never persisted, never
    // observed by the terminal observer, and never concluded. The old accidental
    // repair is gone too: while the run is `queued` it counts as active for the
    // trigger, so the 30-minute sweep resolves `run-in-flight` → placement
    // `none` and posts no superseding check. That is precisely the bug 09 → S2
    // exists to fix, reintroduced through the one path that skips `onRunStart`.
    //
    // So: nothing is created until a run ROW exists to hang it on, and it is
    // recorded in the same breath. `onRunStart` covers the ordinary path; the
    // queued path binds after the fact, below, against the row `runSimpleWorkflow`
    // did create before returning.
    const wantsReviewCheck =
      workflowName === REVIEW_WORKFLOW &&
      (repoConfig?.review ?? config.review).postsCheck &&
      !!prState?.headSha;
    let reviewCheckBound = false;
    const reviewCheckDeps = { github, botLogin: config.botLogin };
    const reviewCheckDetailsUrl = (runId: string) =>
      runDashboardUrl(config.publicUrl, runId, workflowName);
    const bindReviewCheck = async (runId: string): Promise<void> => {
      if (!wantsReviewCheck || reviewCheckBound) return;
      reviewCheckBound = true;
      await openAndBindReviewCheck(
        db,
        runId,
        {
          owner,
          repo,
          headSha: prState!.headSha,
          detailsUrl: reviewCheckDetailsUrl(runId),
        },
        reviewCheckDeps,
      );
    };
    /**
     * The queued half. `runSimpleWorkflow` writes the `queued` row and returns
     * before `onRunStart`, so the run id never reaches us — but the ROW exists,
     * keyed by exactly the trigger id `simple.ts` derived from this same
     * context.
     */
    const bindReviewCheckForQueuedRun = async (): Promise<void> => {
      if (!wantsReviewCheck || reviewCheckBound) return;
      const number =
        typeof context.issueNumber === "number"
          ? context.issueNumber
          : typeof context.prNumber === "number"
          ? context.prNumber
          : undefined;
      const triggerId = slackTriggerId ?? (number !== undefined ? `${owner}/${repo}#${number}` : undefined);
      if (!triggerId) return;
      reviewCheckBound = true;
      await bindQueuedReviewCheck(
        db,
        {
          triggerId,
          workflowName,
          owner,
          repo,
          headSha: prState!.headSha,
          detailsUrl: reviewCheckDetailsUrl,
        },
        reviewCheckDeps,
      );
    };

    // Pluck the standard fields, leave the rest in `extra` for the workflow
    // template to consume.
    const {
      _triggerType,
      _prState: _inheritedPrState,
      _reviewRoute: _ignoredReviewRoute,
      // Plucked so the wire name never reaches the run context: it is projected
      // below, once, under the name every reader uses.
      _explicitRequest: _ignoredExplicitRequest,
      repo: _r,
      issueNumber,
      prNumber,
      title,
      body,
      labels,
      sender,
      commentBody,
      triggerId: _triggerId,
      channelId,
      threadId,
      // Plucked so they stay off the template context: `preparePrDispatch`
      // read them for the checkout.
      prePopulateBranch: _ctxPrePopulateBranch,
      branch: _ctxBranch,
      triggeredBy: _ctxTriggeredBy,
      triggerActorType: _ctxTriggerActorType,
      source: _ctxSource,
      ...rest
    } = context;

    // Actor logging (issue #205), shared with the durable branch above.
    const { triggeredBy, triggerActorType } = runActor;

    // Preserve channelId/threadId in extra so they're stored on the
    // workflow run context — needed by boot-time resume to rebuild the
    // Slack postComment callback after a harness restart.
    const extra: Record<string, unknown> = { ...(rest as Record<string, unknown>) };
    if (typeof channelId === "string") extra.channelId = channelId;
    if (typeof threadId === "string") extra.threadId = threadId;

    // The snapshot's projection (template variables, `prState`, `explicitRequest`)
    // and where the sandbox pre-clones, both from `preparePrDispatch` above.
    Object.assign(extra, prProjection);
    const prePopulateBranch = checkout.prePopulateBranch;
    if (checkout.headFetchRef) extra.headFetchRef = checkout.headFetchRef;
    if (checkout.baseBranch) extra.baseBranch = checkout.baseBranch;

    // Base branch for scoping. PR-triggered runs set it from the PR's base ref
    // above; build/issue-triggered runs have no PR, so resolve the repo's real
    // default branch here. Without this, everything that diffs against the base
    // — notably the reviewer prompt's `git ... {{baseBranch}}..HEAD` — assumes
    // `main` and breaks on a `master`-default (or otherwise non-`main`) repo.
    // Best-effort: on failure fall back to `main` so the template still renders
    // a valid ref rather than an empty `..HEAD`.
    // (`resolveDefaultBaseBranch`, shared with the durable branch above.)
    if (!extra.baseBranch) {
      const base = await resolveDefaultBaseBranch(github, owner, repo, { workflowName, log });
      if (base) extra.baseBranch = base;
    }

    const request: SimpleWorkflowRequest = {
      owner,
      repo,
      issueNumber: typeof issueNumber === "number" ? issueNumber : undefined,
      prNumber: typeof prNumber === "number" ? prNumber : undefined,
      issueTitle: typeof title === "string" ? title : "",
      issueBody: typeof body === "string" ? body : "",
      issueLabels: Array.isArray(labels) ? (labels as string[]) : undefined,
      commentBody: typeof commentBody === "string" ? commentBody : undefined,
      sender: typeof sender === "string" ? sender : "unknown",
      triggeredBy,
      triggerActorType,
      triggerId: slackTriggerId ?? jiraTriggerId,
      extra,
      prePopulateBranch,
      repoConfig,
    };

    // The full issue history for the workflows whose agent needs it
    // (`enrichIssueThread`, shared with the durable branch): the real issue
    // body and the comment thread, screened once, as `combinedContext`, with
    // `issueBody` cleared so simple.ts renders the body once.
    if (ISSUE_THREAD_WORKFLOWS.has(workflowName)) {
      const combinedContext = await enrichIssueThread(github, { owner, repo, issueNumber: request.issueNumber }, { log });
      if (combinedContext) {
        (request.extra ||= {}).combinedContext = combinedContext;
        request.issueBody = "";
      }
    }

    // Set by `onRunStart` below, read by `onPhaseEnd`.
    // Undefined only for the window before the run row exists, during which
    // neither can have fired.
    let harvestRunId: string | undefined;

    const delivery = buildRunDelivery(
      { github, slackConnector, db, sessionManager, jiraClient, feedbackEnabled: config.feedback.enabled },
      // `prNumber` too: a PR-only dispatch posts on the PR, as the run row
      // (`issueNumber ?? prNumber`) and the durable branch already key it.
      {
        workflowName,
        owner,
        repo,
        issueNumber,
        prNumber,
        triggerId: slackTriggerId ?? jiraTriggerId,
        channelId,
        threadId,
        jira: context.jira,
      },
    );

    const callbacks: RunnerCallbacks = {
      reporter: delivery.reporter,
      publicUrl: config.publicUrl,
      postComment: delivery.postComment,
      onPhaseStart: async (phase) => {
        logPhaseStart(log, workflowName, phase);
        delivery.onPhaseStart();
      },
      onPhaseEnd: async (phase, result) => {
        logPhaseEnd(log, workflowName, phase, result);
        // The marker harvest (09 → S1). This is the ONLY moment the two marker
        // lines exist in memory — `{{phaseOutputs}}` is empty across a run
        // boundary and the shared per-PR workspace is `reset --hard`-ed between
        // runs, so a marker not persisted here is gone for good.
        if (harvestRunId) await harvestFixMarkers(db, harvestRunId, workflowName, phase, result.output);
        // The review DEPTH marker rides the same hook (issue #378), and must:
        // the tier it writes is read by every later phase's `skip_if`, so it
        // has to land before the scheduler's next pass.
        if (harvestRunId) await harvestReviewTriage(db, harvestRunId, phase, result.output);
      },
      onRunStart: async (runId: string) => {
        // The run id is not knowable when this object is built — the row is
        // created inside `runSimpleWorkflow` — and `onPhaseEnd` needs it to
        // write the harvest. This callback fires synchronously before the first
        // phase, so the assignment is always in place by the time it is read.
        harvestRunId = runId;
        // Notifier setup must finish before simple.ts calls reporter.start()
        // (the next statement after it invokes this), so it runs FIRST — and is
        // awaited, since its scratch read is no longer synchronous.
        await delivery.onRunStart(runId);
        // Create AND bind the review check the moment the row exists — this is
        // what makes it a projection of run state rather than of an in-memory
        // promise, and it is why every terminal path resolves it for free.
        await bindReviewCheck(runId);
        // The activity log's one workflow seam (issue #206). Here, rather than
        // at the top of dispatchWorkflow, because this fires only once the run
        // ROW exists — so every guard has passed and there is a real target to
        // point at.
        //
        // Gated on the actor type: a cron fan-out dispatches once PER REPO, and
        // those dispatches are not user actions. Logging them would make the
        // dominant row source a thing no human did, and would bury the actions
        // somebody actually took. The fire is recorded once, at its cause, as
        // `cron.fire` from the runner — the same reason `cron_runs` keys on the
        // cron rather than the workflow (spec/10-state.md → `cron_runs`).
        if (triggerActorType !== "cron" && triggerActorType !== "system") {
          await recordActivity(db, {
            actorLogin: triggeredBy ?? null,
            actorType: triggerActorType,
            action: "workflow.trigger",
            targetType: "workflow_run",
            targetId: runId,
            detail: {
              workflow: workflowName,
              ...(repoStr ? { repo: repoStr } : {}),
            },
          });
        }
        if (onRunStart) await onRunStart(runId);
      },
    };

    let result: Awaited<ReturnType<typeof runSimpleWorkflow>> | undefined;
    try {
      result = await runSimpleWorkflow(
        workflowName,
        request,
        {
          model: config.model,
          maxTurns: config.maxTurns,
          stateDir: config.stateDir,
          sandboxDir: config.sandboxDir,
          sessionsDir: config.sessionsDir,
          sandbox: config.sandbox,
          buildAssets: config.buildAssets,
          buildAssetsDir: config.buildAssetsDir,
          otel: config.otel,
          githubApiBaseUrl: testing.githubApiBaseUrl,
        },
        callbacks,
        db,
        config.models,
        config.approval,
        config.bootstrapLabel,
        config.variants,
        config.concurrency,
      );
      const summary = result.phases.map((p) => `${p.phase}=${p.success ? "ok" : "fail"}`).join(", ");
      if (result.queued) {
        log.info("Queued (concurrency cap reached)", { workflowName });
        // A queued run never reaches `onRunStart` — `runSimpleWorkflow` returns
        // the moment it writes the `queued` row — so bind the check here instead
        // of leaving the run's only PR-visible artifact unowned. The row is
        // found the same way `simple.ts` found (or created) it: by trigger id.
        // Admission promotes it through `resumeSimpleRun`, which takes no
        // callbacks at all, so this is the ONLY point at which a queued review's
        // check can be bound to its run.
        await bindReviewCheckForQueuedRun();
      } else if (result.paused) {
        log.info("Paused", { workflowName, summary });
      } else if (result.success) {
        log.info("Completed", { workflowName, summary });
      } else {
        log.warn("Failed", { workflowName, summary });
      }
      return { success: result.success, paused: result.paused, queued: result.queued };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error("Threw", { workflowName, err });
      return { success: false, error: msg };
    } finally {
      // Event-driven admission: after each dispatch settles, pull the next
      // queued run into a free slot. Skip it when THIS dispatch just requeued
      // on quota backpressure — re-promoting instantly would re-hit the full
      // quota in a tight loop; the periodic sweep + real completions pace the
      // retry.
      if (!result?.backpressure) {
        admissionController?.admitNext().catch((err: unknown) => {
          logger("admission").warn("admitNext error", { err });
        });
      }
    }
  };

  // Set up connector registry
  const registry = new ConnectorRegistry();

  // Shared HTTP server — always boots, independent of GitHub. `main()` owns the
  // Hono app + serve() lifecycle that the webhook connector used to own, so the
  // `lastlight` CLI + admin dashboard + /api/* work even with no GitHub App
  // (chat-only / PAT modes). The root /health is what the CLI hits
  // (src/cli/cli.ts, cli-server.ts).
  const app = new Hono();
  app.get("/health", async (c) => {
    const state = await storage.check();
    return state.writable
      ? c.json({ status: "ok" })
      : // Unauthenticated route: the reason (an fs error with paths) stays in the server log.
        c.json({ status: "degraded", since: state.since }, 503);
  });
  mountSkillBundle(app, skillBundleRegistry);
  mountAgentContext(app, agentContextRegistry);
  mountArtifactUpload(app, artifactStore);

  // GitHub webhook connector (optional — requires both webhook secret and GitHub
  // App). It registers /webhooks/github onto the shared app; it no longer owns
  // the HTTP listener.
  let githubConnector: GitHubWebhookConnector | null = null;
  if (config.webhookSecret && config.githubApp) {
    githubConnector = new GitHubWebhookConnector({
      port: config.port,
      webhookSecret: config.webhookSecret,
      botLogin: config.botLogin,
      app,
      // Settle-aware gate: emit a dependency-PR checks event only once the head
      // SHA's checks have fully settled (green/red), so a multi-app repo fires
      // one event per SHA — the last suite to complete — not one per suite.
      // `excludeApp` is the self-gating deadlock fix (07 §7.2): our own
      // `last-light/review` check is on the same head SHA, so without it a
      // queued/in-progress review pins this aggregate at `pending` and the
      // settle event that would dispatch the review never fires.
      getChecksConclusion: github
        ? (owner, repo, ref) =>
            github.getChecksConclusion(owner, repo, ref, { excludeApp: config.botName })
        : undefined,
      // The FORK-PR fallback. `check_suite` / `check_run` payloads carry
      // `pull_requests[]` only for a same-repo PR, so without this every
      // check-driven route is same-repo-only — and under the packaged
      // `review.trigger: after-checks` a fork PR defers on `pr.opened`, posts
      // the `queued` placeholder, and never receives the settle event that
      // would conclude it. Asked of the BASE repo, which is the one the App is
      // installed on, so it needs no access to the fork.
      listOpenPrNumbersForHeadSha: github
        ? (owner, repo, sha) => github.listOpenPrNumbersForHeadSha(owner, repo, sha)
        : undefined,
      // Only broaden `check_suite.completed` beyond dependency PRs when the
      // operator's mode actually consumes a settle event. Deliberately the
      // OPERATOR's value, not a repo's: emitting is what costs event volume,
      // and a repo that opts itself into `after-checks` under an `eager`
      // operator is covered by the 30-minute `check-prs-awaiting-review` sweep.
      reviewTrigger: () => config.review.trigger,
      // The harness client memoizes an Octokit per installation; drop it when
      // the App is uninstalled so a re-install can't be served by a dead one.
      onInstallationRemoved: (installationId) => github?.forgetInstallation(installationId),
      // A delivery that moved, opened, closed or merged something makes the
      // board's cached GitHub answer wrong — and the board is the surface
      // somebody is watching it happen on. This is the hook `invalidateBoard`
      // was written for and never had: until now the ONLY things that
      // invalidated were the dashboard's own mutations and a finished run, so a
      // human labelling an issue on github.com moved nothing for up to the full
      // TTL. Synchronous by contract, like the hooks around it.
      onBoardChanged: (repo) => invalidateBoard(repo),
      // Team/org membership changed — forget the affected slice of the
      // dashboard visibility cache (issue #169). Deleting rows is the whole
      // response: the cache is filled on demand per logged-in user, so the next
      // dashboard request re-resolves, and only for people who actually use it.
      onTeamChanged: ({ org, teamSlug, login }) => {
        // The hook's contract is synchronous — the webhook connector never
        // awaits it — so the invalidation is fired and its failure logged here
        // rather than propagated. The cache refills on demand either way.
        const warn = (err: unknown) =>
          logger("team-visibility").warn("Failed to invalidate team visibility cache", {
            org,
            teamSlug,
            login,
            err,
          });
        try {
          if (login) void db.teams.invalidateLogin(login).catch(warn);
          else if (teamSlug) void db.teams.invalidateTeam(org, teamSlug).catch(warn);
        } catch (err: unknown) {
          warn(err);
        }
      },
    });
    registry.register(githubConnector);
  }

  // Slack connector (optional — only if SLACK_BOT_TOKEN is set)
  let slackConnector: SlackConnector | null = null;
  if (config.slack) {
    slackConnector = new SlackConnector(
      {
        botToken: config.slack.botToken,
        mode: config.slack.mode,
        appToken: config.slack.appToken,
        signingSecret: config.slack.signingSecret,
        // Webhook mode mounts /webhooks/slack on the shared HTTP server.
        honoApp: app,
        allowedUsers: config.slack.allowedUsers,
        deliveryChannel: config.slack.deliveryChannel,
        // Match a Slack user's email to a `users` row so a Slack-initiated
        // run/approval attributes to their GitHub login (issue #205).
        users: db.users,
        ...(testing.slackApiUrl ? { slackApiUrl: testing.slackApiUrl } : {}),
        botIdentifier: "", // Will be resolved from Slack API on connect
        // Every chat reply the bot posts becomes a reaction target (issue
        // #255). The `ts` is only ever knowable here, in the send response —
        // and the connector layer must not reach for the database itself, so
        // the write is injected as a hook.
        // `workflowName: "chat"` because a chat turn has no workflow run to
        // borrow a name from, and a null there renders as "unattributed" — the
        // label for a signal we could not place at all. Chat is placed
        // precisely; it just isn't a workflow. Matches how the executions
        // ledger already names this surface (`skill: "chat"`).
        onBotMessage: config.feedback.enabled
          ? ({ channelId, messageId, sessionId }) => {
              // Synchronous hook (the connector never awaits it), so the anchor
              // write is fired and its failure logged here.
              void registerSlackAnchor(db, {
                channelId,
                messageId,
                messagingSessionId: sessionId,
                workflowName: "chat",
              }).catch((err: unknown) => {
                logger("feedback").warn("Failed to register a Slack feedback anchor", { err });
              });
            }
          : undefined,
      },
      sessionManager
    );
    registry.register(slackConnector);

    // Score emoji reactions on the bot's own messages (issue #255). Needs the
    // `reactions:read` bot scope + the reaction_added/removed subscriptions;
    // without them Slack never delivers and this is simply dormant.
    if (config.feedback.enabled) {
      slackConnector.onReactionAction((event) => {
        // The connector's handler slot is synchronous and nothing awaits it, so
        // the ingest is fired here and a failure logged rather than propagated.
        void handleSlackReaction(
          {
            db,
            botLogin: config.botLogin,
            otel: config.feedback.otel,
            allowedUsers: config.slack?.allowedUsers,
          },
          event,
        ).catch((err: unknown) => {
          logger("feedback").warn("Failed to handle a Slack reaction", { err });
        });
      });
    }

  }

  // Jira connector (issue #501) — only when `jira.enabled`; otherwise no route
  // is mounted and no Jira call is made.
  let jiraClient: JiraClient | null = null;
  let jiraHealth: JiraHealth | null = null;
  if (config.jira) {
    // Rejected signatures and a rejected runtime token, counted for the admin
    // dashboard and logged at most every 15 minutes (plan §11).
    jiraHealth = new JiraHealth();
    const health = jiraHealth;
    jiraClient = new JiraClient(config.jira, { onAuthError: () => health.tokenRejected() });
    registry.register(
      new JiraWebhookConnector({ jira: config.jira, client: jiraClient, botName: config.botName, honoApp: app, health }),
    );
  }

  // Host-side cron handlers — what a `cron-*.yaml` may name in `handler:`.
  // Built here rather than imported as a constant because every handler needs
  // collaborators that only exist once the server has booted.
  //
  // The digest is registered only when there is BOTH a GitHub client to read
  // repos through and a Slack connector to post with. Missing either, the
  // handler is absent and `getJobs` drops `cron-digest.yaml` with a warning
  // naming it — which is the whole point: a cron that silently ticks into
  // nothing is exactly the failure mode this feature replaced.
  const cronHandlers = buildCronHandlers({
    db,
    digest:
      github && slackConnector
        ? {
            db,
            github,
            configClient: github,
            routing: config.slack
              ? { repoChannels: config.slack.repoChannels, deliveryChannel: config.slack.deliveryChannel }
              : undefined,
            config: config.digest,
            escalationLabel: REQUIRES_HUMAN_LABEL,
            post: async (channel, top, thread) => {
              // No unfurls: a digest cites several PRs, and a preview card per
              // citation buries the summary they annotate.
              const ts = await slackConnector!.sendMessage(channel, null, top.text, top.blocks as KnownBlock[], {
                unfurl: false,
              });
              // Thread the detail under the top-level post (issue #383). If the top-level
              // send returned no ts we cannot thread — post the detail to the channel
              // unthreaded rather than drop it, and warn.
              if (typeof ts === "string") {
                await slackConnector!.sendMessage(channel, ts, thread.text, thread.blocks as KnownBlock[], {
                  unfurl: false,
                });
                // A digest is a thing the bot wrote, so a 👍/👎 on it is a real signal
                // (issue #255). Anchor on the TOP-LEVEL message — that is what a reader
                // reacts to in the channel — and the ts exists only in this response.
                if (config.feedback.enabled) {
                  await registerSlackAnchor(db, { channelId: channel, messageId: ts, workflowName: "repo-digest" });
                }
              } else {
                logger("repo-digest").warn("Digest top-level post returned no ts — posting detail unthreaded", { channel });
                await slackConnector!.sendMessage(channel, null, thread.text, thread.blocks as KnownBlock[], {
                  unfurl: false,
                });
              }
            },
          }
        : undefined,
  });

  // PR discoverers keyed by a cron context's `discover` value. Each returns the
  // eligible PRs (in code, no LLM) and the runner fans out one bounded single-PR
  // run each (with prNumber + head ref) — the shape the pr.* webhooks produce.
  // Add a discoverer + a `cron-*.yaml` with the matching `discover:` key to
  // introduce a new sweep. The harness `github` client (App auth) is passed to
  // every discoverer, so a discoverer only needs the subset of it it uses.
  // Named CRON_DISCOVERERS, not PR_DISCOVERERS: the autonomy backstop sweep
  // discovers ISSUES, so the registry is no longer PR-only. `CronDiscoverer` is
  // the runner's own contract, imported rather than re-spelled here so the two
  // cannot drift.
  const CRON_DISCOVERERS: Record<string, CronDiscoverer> = {
    // The green sweep's notion of "green" must match the webhook's: on a repo
    // with no *required* checks, `mergeable_state: "clean"` is true for a PR
    // whose CI is red. `requireSettledChecks` makes it ask the checks too.
    "green-dependency-prs": (repos, gh, opts) =>
      discoverGreenDependencyPrs(repos, gh, {
        ...opts,
        requireSettledChecks: config.dependencies.requireSettledChecks,
        botName: config.botName,
      }),
    "red-dependency-prs": (repos, gh, opts) =>
      discoverRedDependencyPrs(repos, gh, { ...opts, botName: config.botName }),
    // The pr-review cron: find open PRs awaiting review and fan out one single-PR
    // pr-review run each. Replaces the old `mode: scan` review run, which ran the
    // whole listing/reviewing inside the sandbox with a static token it couldn't
    // re-mint and no way to hand its chosen PR to post-review.
    //
    // A pure CANDIDATE FINDER (09 → S2): it filters nothing but "open, not ours".
    // Draft, already-reviewed-at-this-SHA, run-in-flight and the trigger mode are
    // all decided once by `resolveReviewTrigger` at the dispatch choke point,
    // which the webhook route crosses too.
    "prs-awaiting-review": (repos, gh, opts) =>
      discoverPrsAwaitingReview(repos, gh, { ...opts, botLogin: config.botLogin }),
    // The autonomy backstop sweep (`workflows/cron-autonomy.yaml`): find the
    // open issues sitting at a stage's `enter` label and fan out one bounded
    // single-issue run of the stage's workflow each. It closes the one gap the
    // label pipeline has — a dropped or undelivered `issues.labeled` webhook
    // leaves an issue at `ready-for-agent` with nothing ever re-checking.
    //
    // A pure CANDIDATE FINDER: open, carries `enter`, does NOT carry `running`.
    // The allow-list, the hold, already-built, run-in-flight and every budget
    // are decided once by `resolveBuildTrigger` at the dispatch choke point the
    // webhook route crosses too — which is also why this sweep cannot become
    // the re-dispatch spend loop. See `cron/issue-discovery.ts`.
    "issues-ready-for-agent": (repos, gh, opts) => discoverIssuesReadyForAgent(repos, gh, opts),
  };

  // Construct the cron scheduler before mounting admin so the dashboard can
  // list/toggle/edit registered cron jobs. Jobs are registered further down
  // (after we know whether webhooks are enabled). The runner closes over
  // `dispatchWorkflow`, which is defined earlier in this file. Named (not inline)
  // so the admin `triggerCron` callback can reuse it to fire a cron on demand.
  const cronRunner: WorkflowRunner = makeCronRunner({
    db,
    github,
    discoverers: CRON_DISCOVERERS,
    dispatch: dispatchWorkflow,
  });
  const cron = new CronScheduler(db, cronRunner, storage);

  // Options for the ledger-driven resume machinery (`resumeSimpleRun`). Shared
  // by the boot-time orphan sweep (`resumeOrphanedWorkflows`, below) AND the
  // dashboard/CLI "retry a failed run" callback (`retryWorkflow`, in mountAdmin)
  // so both reconstruct context from the stored `workflow_runs` row identically.
  const resumeOpts: ResumeOptions = {
    db,
    github,
    config: {
      model: config.model,
      maxTurns: config.maxTurns,
      stateDir: config.stateDir,
      sandboxDir: config.sandboxDir,
      sessionsDir: config.sessionsDir,
      sandbox: config.sandbox,
      buildAssets: config.buildAssets,
      buildAssetsDir: config.buildAssetsDir,
      otel: config.otel,
      githubApiBaseUrl: testing.githubApiBaseUrl,
    },
    models: config.models,
    variants: config.variants,
    approvalConfig: config.approval,
    bootstrapLabel: config.bootstrapLabel,
    publicUrl: config.publicUrl,
    // A resumed or queued run's delivery (`notify/transport-for.ts`, resume
    // rules): a Slack run's messages go to its thread and are recorded into
    // its conversation, since a run that finished after a restart still owes
    // its thread a transcript.
    slackConnector,
    sessionManager,
    // A Jira run's messages go back to its ticket after a queue or restart too.
    jiraClient,
  };

  // The durable-workflow runtime (#435), only when enabled. Built before the
  // admission controller, which takes its `durable` branch; see boot.ts for
  // the order the rest of boot keeps.
  durable = config.durable.enabled
    ? bootDurable({
        db,
        config: config.durable,
        executorConfig: resumeOpts.config,
        blobs: blobStore,
        definitions: opts.durableWorkflows ?? [],
        // `feedbackEnabled` as the YAML dispatch's: `ctx.notify` posts on the
        // dispatch rules, so a Slack answer registers its feedback anchor
        // (#255). The bridge's own notices use the resume rules: none.
        transport: { github, slackConnector, db, sessionManager, jiraClient, feedbackEnabled: config.feedback.enabled },
        publicUrl: config.publicUrl,
      })
    : undefined;

  // Construct the admission controller now that resumeOpts is ready.
  // `admissionController` was declared (let) above dispatchWorkflow so the
  // closure can reference it; we assign here, after resumeOpts.
  admissionController = createAdmissionController({
    db,
    resumeOpts,
    maxWorkflows: config.concurrency.maxWorkflows,
    maxQueueWaitMs: config.concurrency.maxQueueWaitMs,
    backpressureMode: config.sandbox === "kubernetes",
    ...(durable ? { durable: durable.admission } : {}),
  });
  durable?.setAdmitNext(() => admissionController.admitNext());

  // Mount admin dashboard on the shared HTTP server (always available).
  {
    const adminLog = logger("admin");
    mountAdmin(app, db, {
      jiraHealth: jiraHealth ?? undefined,
      ...(durable ? { durable: durable.responder } : {}),
      cronScheduler: cron,
      triggerCron: cronRunner,
      // "Run now" for a host-side cron. Resolved against the SAME registry the
      // scheduler uses, so a manual fire is indistinguishable from a tick. An
      // unknown name throws rather than silently no-opping — the route has
      // already established the cron exists, so an absent handler here means
      // the registry declined to build it (e.g. no Slack connector), and that
      // is worth surfacing to whoever pressed the button.
      runCronHandler: async (handler, context) => {
        const fn = cronHandlers[handler];
        if (!fn) throw new Error(`No host-side cron handler named "${handler}" is available on this instance`);
        await fn(context);
      },
      // The three collaborators `POST /prs/:owner/:repo/:number/retry` needs to
      // do what `lastlight pr retry` asks: resolve the PR, cross the same gate
      // every other route crosses, and dispatch. `resolveRepoPolicy` is the very
      // same closure `dispatchDeps` gets below — one resolution of a repo's
      // clamped budgets, so the admin route can't read them looser than the repo
      // set them.
      github,
      dispatchWorkflow,
      resolveRepoPolicy: async (workflowName, context) => {
        const { repoConfig } = await resolveRepoRunConfig(workflowName, context, { client: github });
        return repoConfig;
      },
      stateDir: config.stateDir,
      sessionsDir: config.sessionsDir,
      buildAssetsDir: config.buildAssetsDir,
      buildAssets: config.buildAssets,
      adminPassword: process.env.ADMIN_PASSWORD ?? "",
      adminSecret: process.env.ADMIN_SECRET ?? "lastlight-dev-secret",
      publicConfig: config.publicConfig,
      builtInRoot: config.builtInRoot,
      overlayDir: config.overlayDir,
      slackOAuthClientId: process.env.SLACK_OAUTH_CLIENT_ID,
      slackOAuthClientSecret: process.env.SLACK_OAUTH_CLIENT_SECRET,
      slackOAuthRedirectUri: process.env.SLACK_OAUTH_REDIRECT_URI,
      slackAllowedWorkspace: process.env.SLACK_ALLOWED_WORKSPACE,
      githubOAuthClientId: process.env.GITHUB_OAUTH_CLIENT_ID,
      githubOAuthClientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET,
      githubOAuthRedirectUri: process.env.GITHUB_OAUTH_REDIRECT_URI,
      githubAllowedOrg: process.env.GITHUB_ALLOWED_ORG,
      resumeWorkflow: async (workflowRun, sender) => {
        if (!github) {
          // Config, not a dead run — the run stays paused and resumes once the
          // App is configured, so don't tell the operator it's "no longer active".
          adminLog.warn("Cannot resume workflow: GitHub App not configured", { runId: workflowRun.id });
          return "unavailable";
        }
        // The route already recorded the approval; enqueue the paused run for
        // the admission controller, which owns the cap and does the resume
        // (resumeSimpleRun) when it promotes (#519 review). A run cancelled/ended
        // while the approval sat pending is NOT revived (#518). The stored-row
        // resume carries a Slack-/Jira-keyed run too (#518). The outcome flows
        // back so the route can tell the operator it didn't resume (#519 review).
        const enqueued = await db.runs.enqueuePausedRun(workflowRun.id);
        if (!enqueued) {
          adminLog.warn("Not resuming: run is no longer paused", { runId: workflowRun.id });
          return "inactive";
        }
        adminLog.info("Enqueued after dashboard approval", {
          workflowName: workflowRun.workflowName,
          runId: workflowRun.id,
          sender,
        });
        await admissionController.admitNext().catch((err) =>
          adminLog.error("admitNext after approval failed", { runId: workflowRun.id, err }));
        return (await db.runs.getRun(workflowRun.id))?.status === "running" ? "resumed" : "queued";
      },
      // Retry a FAILED or CANCELLED run, resuming from where it stopped with the
      // full context reconstructed from the stored `workflow_runs.context` +
      // `scratch` — so it also retries Slack-thread-scoped runs (e.g. an
      // `explore` started from Slack). Same `resumeSimpleRun` path the approval
      // resume (`resumeWorkflow` / `resumeGatedRun`) now takes.
      // The failed phase's ledger row is `success=0`, so it re-runs while
      // already-succeeded phases skip; a queue-dropped `cancelled` run ran no
      // phases and starts clean.
      retryWorkflow: async (workflowRun, sender) => {
        if (workflowRun.status !== "failed" && workflowRun.status !== "cancelled") {
          adminLog.warn("Cannot retry: not in a retryable status", {
            runId: workflowRun.id,
            status: workflowRun.status,
          });
          return;
        }
        if (workflowRun.engine != null) {
          // A durable run (#435) is keyed on its row id, so restarting the row
          // would re-find the ended engine run. Durable retry is a later phase.
          adminLog.warn("Cannot retry: retry of a durable-engine run is not supported yet", {
            runId: workflowRun.id,
            engine: workflowRun.engine,
          });
          return;
        }
        // Compare-and-set: flip failed/cancelled→running and clear the terminal
        // markers. If a racing retry already flipped it, changes===0 and we don't
        // dispatch.
        const changed = await db.runs.restartRun(workflowRun.id);
        if (changed !== 1) {
          adminLog.warn("Retry: run is no longer retryable (raced) — skipping dispatch", {
            runId: workflowRun.id,
          });
          return;
        }
        const fresh = await db.runs.getRun(workflowRun.id);
        if (!fresh) return;
        adminLog.info("Retrying", {
          workflowName: fresh.workflowName,
          runId: fresh.id,
          previousPhase: workflowRun.currentPhase,
          sender,
        });
        resumeSimpleRun(fresh, resumeOpts).catch((err) =>
          adminLog.error("Retry failed", { runId: fresh.id, err }));
      },
    });
    adminLog.info("Dashboard mounted at /admin");
  }

  // Protect API endpoints with auth when any login method is configured
  // (password OR OAuth) — same gate as the dashboard, via the shared helper.
  const adminPassword = process.env.ADMIN_PASSWORD ?? "";
  const adminSecret = process.env.ADMIN_SECRET ?? "lastlight-dev-secret";
  const apiAuthEnabled = authIsEnabled({
    adminPassword,
    slackOAuthClientId: process.env.SLACK_OAUTH_CLIENT_ID,
    slackOAuthClientSecret: process.env.SLACK_OAUTH_CLIENT_SECRET,
    githubOAuthClientId: process.env.GITHUB_OAUTH_CLIENT_ID,
    githubOAuthClientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET,
    githubAllowedOrg: process.env.GITHUB_ALLOWED_ORG,
  });
  const apiLog = logger("api");
  if (apiAuthEnabled) {
    app.use("/api/*", authMiddleware(apiAuthEnabled, adminSecret));
    apiLog.info("API endpoints protected with auth");
  }

  // API endpoint for CLI triggers
  app.post("/api/run", async (c) => {
    const body = await c.req.json();
    // Accept either `skill` (legacy) or `workflow` (preferred). They map 1:1
    // for the four agent skills (issue-triage, pr-review, repo-health,
    // issue-comment) which are now backed by single-phase YAML workflows.
    const workflowName = (body.workflow ?? body.skill) as string | undefined;
    const context = (body.context ?? {}) as Record<string, unknown>;

    if (!workflowName) {
      return c.json({ error: "Missing 'workflow' (or 'skill') field" }, 400);
    }

    // Reject unmanaged repos up front so the CLI caller gets an immediate,
    // clear error. The dispatch below is fire-and-forget (returns 202 then runs
    // async), so dispatchWorkflow's own guard alone would be invisible here.
    const unmanaged = unmanagedReposInContext(context);
    if (unmanaged.length > 0) {
      return c.json({ error: `Repo not managed: ${unmanaged.join(", ")}` }, 403);
    }

    // Fail a context the dispatcher will reject BEFORE returning 202. The
    // dispatch below is fire-and-forget, so without this the caller gets
    // `{accepted: true}` and an execution id for a run that dies moments later
    // in the harness log — indistinguishable, from the CLI, from success.
    // Mirrors `dispatchWorkflow`'s own condition exactly, Slack exemption
    // included: a `slack:`-prefixed triggerId legitimately carries no repo.
    const hasSlackTrigger =
      typeof context.triggerId === "string" && context.triggerId.startsWith("slack:");
    if (typeof context.repo !== "string" && !hasSlackTrigger) {
      return c.json(
        { error: `Missing 'repo' in context for workflow '${workflowName}'` },
        400,
      );
    }

    apiLog.info("CLI triggered", { workflowName });

    // Run asynchronously — return immediately with a stable id the caller
    // can correlate with workflow_runs in the dashboard.
    const executionId = randomUUID();
    // Actor logging (issue #205): attribute to the authenticated CLI user when
    // the token carries a login (OAuth), else dispatchWorkflow falls back to
    // the context `sender` and the `cli` actor type (from `_triggerType: api`).
    const apiActor = actorFromContext(c);
    dispatchWorkflow(workflowName, {
      ...context,
      ...(apiActor ? { triggeredBy: apiActor } : {}),
      _triggerType: "api",
    }).catch((err: unknown) => {
      apiLog.error("Workflow failed", { workflowName, err });
    });

    return c.json({ accepted: true, executionId, workflow: workflowName }, 202);
  });

  // API endpoint for build cycle triggers (issue URL)
  app.post("/api/build", async (c) => {
    const body = await c.req.json();
    const { owner, repo, issueNumber, issueTitle, issueBody, issueLabels, sender } = body;

    if (!owner || !repo || !issueNumber) {
      return c.json({ error: "Missing owner, repo, or issueNumber" }, 400);
    }
    if (!isManagedRepo(`${owner}/${repo}`)) {
      return c.json({ error: `Repo not managed: ${owner}/${repo}` }, 403);
    }

    apiLog.info("CLI build triggered", { repo: `${owner}/${repo}`, issueNumber });

    // If labels weren't supplied, fetch them so the orchestrator can detect
    // bootstrap tasks (lastlight:bootstrap label) and skip the BLOCKED gate.
    let resolvedLabels: string[] | undefined = issueLabels;
    if (!resolvedLabels && github) {
      try {
        const issue = await github.getIssue(owner, repo, issueNumber);
        resolvedLabels = (issue.labels || []).map((l: any) =>
          typeof l === "string" ? l : l.name,
        ).filter(Boolean);
      } catch { /* non-fatal */ }
    }

    // Run build cycle asynchronously via the generic dispatcher
    dispatchWorkflow("build", {
      repo: `${owner}/${repo}`,
      issueNumber,
      title: issueTitle || `Issue #${issueNumber}`,
      body: issueBody || "",
      labels: resolvedLabels,
      sender: sender || "cli",
      // Attribute to the authenticated CLI user when the token carries a login
      // (OAuth); else falls back to the `sender` handle (issue #205).
      ...(actorFromContext(c) ? { triggeredBy: actorFromContext(c) } : {}),
      _triggerType: "api",
    }).catch((err) => {
      apiLog.error("Build failed", { err });
    });

    return c.json({ accepted: true, owner, repo, issueNumber }, 202);
  });

  // Handle events from any connector
  // Handle events from any connector. The dispatcher turns each EventEnvelope
  // into a workflow dispatch (or in-process handler run) through one testable
  // seam; every per-event branch lives in src/engine/dispatcher.ts. main()
  // only constructs the deps and relays the typed outcome.
  const dispatchDeps: DispatchDeps = {
    db,
    github,
    storage,
    dispatchWorkflow,
    ...(durable ? { durable: durable.responder } : {}),
    // Resolve an approved gate and admit its run under the concurrency cap:
    // resume now (under cap), queue for admission (at cap), or inactive
    // (cancelled while the approval sat pending). Full-context resume, so a
    // Slack-/Jira-keyed run resumes too (#518) without overrunning the cap (#519).
    resumeGatedRun: async (approvalId, sender) => {
      // Resolve the gate and ENQUEUE the run; the admission controller owns the
      // cap and does the resume (resumeSimpleRun) when it promotes — serialized,
      // so an approval can't overrun maxWorkflows (#519 review). admitNext
      // promotes it now if a slot is free, else it waits in the queue; null means
      // the run was cancelled while the approval sat pending (#518).
      let resolved: WorkflowRun | null;
      try {
        resolved = await db.runs.resolveGateAndResume(approvalId, sender);
      } catch (err) {
        // A racing responder resolved this gate between the dispatcher's
        // pre-read and the serialized respond CAS — the loser. Report it so the
        // approver gets a reply rather than a swallowed "Dispatch threw" (#519 review).
        // A typed error, not a message match, so a reworded message can't silently
        // turn this expected race back into a crash (#519 review).
        if (err instanceof ApprovalNotPendingError) return "already-resolved";
        throw err;
      }
      if (!resolved) return "inactive";
      // Capture the narrowed run as a const so the admitNext `.catch` closure
      // below reads a plainly non-null `WorkflowRun`, with no reliance on
      // flow-narrowing reaching into the lambda.
      const run = resolved;
      await admissionController.admitNext().catch((err) =>
        logger("dispatch").error("admitNext after approval failed", { runId: run.id, err }));
      const after = await db.runs.getRun(run.id);
      return after?.status === "running" ? "resumed" : "queued";
    },
    sessionManager,
    // One in-process chat turn. handleChatMessage manages session resume via
    // sessionManager internally; the dispatcher uses resumeAgentSessionId only
    // to decide whether to persist a newly-minted agent session id.
    runChat: (message, messagingSessionId, sender) =>
      handleChatMessage(
        message,
        messagingSessionId,
        sender,
        sessionManager,
        { chatRunner, sessionsHomeDir: config.sessionsDir },
        { model: resolveModel(config.models, "chat"), maxTurns: 10 },
      ),
    publicUrl: config.publicUrl,
    // ONE config at the dispatch gate. The dispatcher decides for itself (it
    // has to — it replies to the human whose request it dropped, and its
    // dispatches are fire-and-forget), so the way to keep it from carrying a
    // second, operator-only view of policy is to hand it the very same
    // resolution `dispatchWorkflow` performs below. `fetchRepoLayer` memoises
    // per repo for 60 s, so the pair costs one conditional request between them.
    resolveRepoPolicy: async (workflowName, context) => {
      const { repoConfig } = await resolveRepoRunConfig(workflowName, context, { client: github });
      return repoConfig;
    },
  };

  // Wire Slack approval buttons into the SAME approval-resolution path as the
  // `/approve` slash command. The connector verifies + parses the button click
  // (on /webhooks/slack/interactions) and hands us the workflow run id; we force
  // the route to `approval-response`, reusing the whole dispatcher/resume seam.
  if (slackConnector) {
    slackConnector.onApprovalAction(async ({ decision, workflowRunId, sender, envelope }) => {
      await dispatch(envelope, {
        ...dispatchDeps,
        route: async () => ({
          action: "handler",
          handler: "approval-response",
          context: { decision, workflowRunId, sender, source: "slack" },
        }),
      });
    });
  }

  // One chat turn over HTTP — `lastlight chat` without a messaging platform.
  // Routes through the SAME dispatcher seam Slack uses (forcing the chat
  // handler), so the executions row, agent-session resume, and telemetry are
  // recorded identically and the turn shows up in the dashboard Chat tab. The
  // synthetic envelope's reply() just captures the assistant text to return.
  app.post("/api/chat", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const message = typeof body.message === "string" ? body.message : "";
    if (!message.trim()) return c.json({ error: "Missing 'message'" }, 400);
    const user = typeof body.user === "string" && body.user ? body.user : "cli";
    const threadId = typeof body.thread === "string" && body.thread ? body.thread : null;

    const session = await sessionManager.getOrCreateSession({
      platform: "cli", channelId: user, threadId, userId: user,
    });

    let reply = "";
    const envelope: EventEnvelope = {
      id: session.id,
      source: "cli",
      type: "message",
      sender: user,
      senderIsBot: false,
      body: message,
      raw: { cli: true },
      reply: async (msg: string) => { reply = msg; },
      timestamp: new Date(),
    };

    const outcome = await dispatch(envelope, {
      ...dispatchDeps,
      route: async () => ({
        action: "handler",
        handler: "chat",
        context: { sessionId: session.id, message, sender: user },
      }),
    });

    return c.json({ text: reply, thread: threadId ?? session.id, sessionId: session.id, outcome: outcome.kind });
  });

  const eventLog = logger("event");
  const handleEnvelope = async (envelope: EventEnvelope) => {
    eventLog.info("Received", {
      source: envelope.source,
      type: envelope.type,
      sender: envelope.sender,
      repo: envelope.repo,
    });
    try {
      const outcome = await dispatch(envelope, dispatchDeps);
      if (outcome.kind === "ignored") {
        eventLog.info("Ignored", { reason: outcome.reason });
      } else if (outcome.kind === "skipped") {
        eventLog.info("Skipped", { reason: outcome.reason });
      }
    } catch (err: unknown) {
      eventLog.error("Dispatch threw", { err });
    }
  };

  // Batch bursty messaging input per session BEFORE routing: a rapid Slack
  // burst is collected, sorted into send order, and collapsed into ONE
  // envelope so it's classified once and answered as a single ordered turn.
  // Gated on `type === "message"` — only messaging connectors emit that here
  // (GitHub events have richer types; the CLI dispatches directly, not via the
  // registry). Tunable settle window via CHAT_BATCH_DEBOUNCE_MS (default 700ms;
  // 0 disables).
  const messageBatcher = new MessageBatcher({
    dispatch: handleEnvelope,
    debounceMs: Number.parseInt(process.env.CHAT_BATCH_DEBOUNCE_MS || "700", 10),
  });

  registry.onEvent(async (envelope: EventEnvelope) => {
    if (envelope.type === "message") {
      messageBatcher.submit(envelope);
      return;
    }
    await handleEnvelope(envelope);
  });

  // Cron jobs — fan out from each tick into one workflow run per managed repo
  // (see dispatchCronWorkflow). The scheduler itself was constructed earlier
  // so the admin dashboard could be wired with it. Every job (health/security
  // reports + issue/PR polling) drives a GitHub-scoped workflow, so skip
  // registration entirely without a GitHub client — a chat-only instance would
  // otherwise fire periodic no-op dispatch failures.
  const webhooksEnabled = !!(config.webhookSecret && config.githubApp);
  if (github) {
    const jobs = await getJobs({ webhooksEnabled, db, handlers: cronHandlers });
    for (const job of jobs) {
      cron.register(job);
    }
    if (webhooksEnabled) {
      logger("cron").info("Webhooks enabled — skipping issue/PR polling crons");
    }
  } else {
    logger("cron").info("No GitHub client — skipping all cron jobs (chat-only mode)");
  }

  // Sandbox-workspace reaping backstop (issue #106) — a DIRECT (non-sandboxed)
  // job, registered regardless of `github` so it runs in chat-only mode too.
  // Reap-on-completion (workflows/simple.ts) handles the common case; this
  // sweeps failed/crashed leftovers and bounds the reusable per-PR cache. It
  // replaces the out-of-band host cron (scripts/cleanup-sandboxes.sh).
  // The `kubernetes` backend reclaims idle cluster PVCs (Plan 5) AND sweeps the
  // host-local artifact dirs its pods upload to (`<sandboxDir>/<taskId>`, since
  // the artifact store is host-local on every backend) — both via
  // `sweepK8sSandboxes`, which stands in for the host-dir sweep that's disabled
  // on k8s. Every other backend keeps the original host-dir sweep.
  const sweepCfg = config.cleanup.sandbox;
  if (sweepCfg.enabled) {
    cron.registerDirect({
      name: "sandbox-sweep",
      schedule: sweepCfg.sweepSchedule,
      handler: async () => {
        if (config.sandbox === "kubernetes") {
          await sweepK8sSandboxes({
            retentionHours: sweepCfg.retentionHours,
            maxIdlePVCs: sweepCfg.maxDirs,
            maxDirs: sweepCfg.maxDirs,
            stateDir: config.stateDir,
            sandboxDir: config.sandboxDir,
            trigger: "cron",
          });
          return;
        }
        sweepSandboxes({
          stateDir: config.stateDir,
          sandboxDir: config.sandboxDir,
          retentionHours: sweepCfg.retentionHours,
          maxDirs: sweepCfg.maxDirs,
        });
      },
    });
  }

  // GitHub feedback signals (issue #255) — OFF by default (`feedback.github`).
  // GitHub sends no webhook for reactions, so this is the only half of the
  // feature that has a recurring cost, and it should be switched on knowingly.
  // Two pieces: anchor discovery on each terminal run (one listing, attributed
  // while we still hold the run), and a batched GraphQL refresh on a cron
  // (100 anchors per request, one rate-limit point each).
  if (config.feedback.enabled && config.feedback.github && github) {
    const feedbackDeps = {
      db,
      github,
      botLogin: config.botLogin,
      otel: config.feedback.otel,
      windowDays: config.feedback.windowDays,
      maxAnchorsPerTick: config.feedback.maxAnchorsPerTick,
      retentionDays: config.feedback.retentionDays,
    };
    db.runs.addTerminalObserver(feedbackAnchorObserver(feedbackDeps));
    cron.registerDirect({
      name: "feedback-poll",
      schedule: config.feedback.pollSchedule,
      handler: () => pollFeedbackReactions(feedbackDeps).then(() => {}),
    });
    logger("feedback").info("GitHub reaction polling enabled", {
      schedule: config.feedback.pollSchedule,
      windowDays: config.feedback.windowDays,
      maxAnchorsPerTick: config.feedback.maxAnchorsPerTick,
    });
  }

  // Start everything
  const mainLog = logger("main");
  await registry.startAll();
  mainLog.info("All connectors started");
  mainLog.info("Cron jobs registered");

  // Open the shared HTTP listener. All routes (admin, /api/*, /health,
  // /webhooks/github, /webhooks/slack) are registered synchronously above, so
  // the port is ready the moment it opens. Always boots — chat-only, PAT, and
  // full GitHub App modes alike.
  const server = serve({ fetch: app.fetch, port: opts.port ?? config.port, hostname: opts.hostname ?? "0.0.0.0" });
  await new Promise<void>((resolveListening) => {
    if (server.listening) resolveListening();
    else server.once("listening", () => resolveListening());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (opts.port ?? config.port);
  logger("http").info("Listening", { port });

  // Chat runs in-process via pi-ai — no long-lived server to boot.

  // Boot-time recovery: any workflow_runs left in 'running' state from a
  // previous harness lifetime have already had their sandbox containers
  // killed by cleanupOrphanedSandboxes(). Mark their stale execution rows as
  // failed and re-dispatch each run so the runner can pick up after the last
  // completed phase. Skips 'paused' runs — those intentionally wait for a
  // human approval and are resumed via the dashboard / GitHub comment flow.
  resumeOrphanedWorkflows(resumeOpts).catch((err) => mainLog.error("Resume sweep failed", { err }));

  // The durable runtime's retired-version sweep, then its worker — before
  // admission starts promoting rows (boot.ts).
  if (durable) await durable.start();

  // Start the periodic admission sweeper. Also admits any queued runs that
  // were persisted before the harness restarted (e.g. a queued run survived
  // a crash; the sweeper picks it up on the first tick).
  admissionController.start();

  // Record transcript_path for sessions that predate the column (or whose
  // transcripts were restored from an archive), so the dashboard never has to
  // walk the transcript tree. Background, never awaited — see transcript-index.ts.
  indexTranscripts(db.executions, new SessionLog(config.sessionsDir), logger("sessions"))
    .catch((err) => mainLog.warn("Transcript index backfill failed", { err }));

  mainLog.info("Ready to receive events");

  // Graceful shutdown. The process entry (`src/server.ts`) calls this on
  // SIGINT/SIGTERM and then exits; the e2e harness calls it to restart.
  const close = async () => {
    mainLog.info("Shutting down");
    cron.stopAll();
    admissionController.stop();
    await durable?.stop();
    await registry.stopAll();
    // The shared HTTP server is owned here now (no longer by the webhook
    // connector's stop()), so close it explicitly.
    server.close();
    // Only clear the store if it is still ours (another server in this process
    // may have installed its own since).
    if (getInstalledBlobStore() === blobStore) installBlobStore(undefined);
    if (!telemetryShutdownStarted) {
      telemetryShutdownStarted = true;
      await shutdownTelemetry();
    }
    await db.close();
  };

  return { app, db, config, port, close };
}
