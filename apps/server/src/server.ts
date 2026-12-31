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
  getRuntimeConfig,
  effectiveGate,
  getAutonomyConfig,
  getSandboxTimeouts,
  getSandboxProfiles,
  getPiConfig,
} from "./config/config.js";
import { createBlobStore, getInstalledBlobStore, installBlobStore } from "./storage/blob-config.js";
import { moveLegacyUnitSurveyCache } from "./storage/legacy-cache-migration.js";
import { claudeCodeConfigured, warnClaudeCodeLocalOnly } from "./engine/claude-code/model-ref.js";
import { ConnectorRegistry, GitHubWebhookConnector, SlackConnector, SessionManager } from "./connectors/index.js";
import { dispatch, type DispatchDeps } from "./engine/dispatcher.js";
import { enqueueQueuedWaiter, preparePrDispatch, type PrDispatch, type PrDispatchRequest } from "./engine/pr-dispatch.js";
import { MessageBatcher } from "./engine/chat/message-batcher.js";
import { chatSystemSuffix, handleChatMessage, loadAgentContext } from "./engine/chat/chat.js";
import { ChatRunner } from "./engine/chat/chat-runner.js";
import { buildReadSkillTool, loadChatSkillCatalogue } from "./engine/chat/chat-skills.js";
import { configureGitAuth } from "./engine/github/git-auth.js";
import {
  getInstallationDirectory,
  initInstallationDirectory,
} from "./engine/github/installations.js";
import { StateDb, type TriggerActorType } from "./state/db.js";
import { redactDbUrl } from "lastlight-shared/database-url";
import { CronScheduler, type WorkflowRunner } from "./cron/scheduler.js";
import { getJobs } from "./cron/jobs.js";
import { makeCronRunner, type CronDiscoverer } from "./cron/runner.js";
import { sweepSandboxes } from "./cron/sandbox-sweep.js";
import { pruneCacheVolumes } from "./sandbox/cache-volume-prune.js";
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
import { mcpCallbackHandler } from "./admin/mcp-routes.js";
import { McpAuthStore } from "./engine/mcp-auth-store.js";
import { setArtifactRepoIdResolver } from "./engine/executors/shared.js";
import { MCP_CALLBACK_PATH, McpOAuthService } from "./engine/mcp-oauth.js";
import { getMcpTokenProvider, setMcpTokenProvider } from "./engine/mcp-token-provider.js";
import { cleanupOrphanedSandboxes } from "./sandbox/index.js";
import { sandboxBackendPreflight, type SandboxHostProbes } from "./sandbox/backend-preflight.js";
import { mountSkillBundle } from "./sandbox/k8s/skill-bundle-route.js";
import { skillBundleRegistry } from "./sandbox/k8s/skill-bundle.js";
import { mountArtifactUpload } from "./sandbox/k8s/artifact-upload-route.js";
import { artifactStore } from "./sandbox/artifact-store.js";
import { writeEgressFirewallConfigs, writeOtelCollectorConfig } from "./sandbox/egress-firewall-config.js";
import { gatewayHostsStillAllowed, operatorAllowHosts } from "./sandbox/egress-allowlist.js";
import { clearGatewayTokens, gatewayEndpoints, writeModelGatewayConfig } from "./sandbox/model-gateway.js";
import { initTelemetry, shutdownTelemetry } from "./telemetry/index.js";
import { authMiddleware, authDisabledFromEnv, tokenKeys, actorFromContext } from "./admin/auth.js";
import { artifactUrlKey } from "./admin/artifact-url.js";
import { adminPasswordProblem, openSessionEpoch, resolveAdminSecret, SecretConfigError, webhookSecretProblem } from "./admin/admin-secret.js";
import { ADMIN_API_MAX_BODY_BYTES } from "./admin/routes.js";
import { bodyLimit } from "hono/body-limit";
import { recordActivity } from "./activity.js";
import { readPackageVersion } from "./admin/version.js";
import { GitHubClient } from "./engine/github/github.js";
import {
  setInstallationRepos,
  isManagedRepo,
  isManagedAccount,
  unmanagedReposInContext,
  refreshRepoApproval,
  refreshRepoIdPins,
  overriddenYamlApprovalKeys,
  setInstallationDiscoveryError,
} from "./managed-repos.js";
import { learnRepoIdPins } from "./managed-repo-approvals.js";
import { resolveRepoRunConfig, repoConfigRunRecord } from "./workflows/repo-run-config.js";
import { resolveSandboxProfile } from "lastlight-shared/sandbox-profiles";
import { frozenPiConfigFor } from "./engine/executors/pi-turn.js";
import { resolveAutonomyMerge } from "./workflows/run-approval.js";
import { escalateFixModel, isFlakyPromoted } from "./workflows/fix-policy.js";
import { isBotOwnedBranch } from "agentic-pi/dist/bot-branches.js";
import { prScopedWorkflows } from "./engine/pr-state.js";
import {
  buildContextSnapshot,
  effectiveRunApproval,
  enrichIssueThread,
  gateIssueDispatch,
  hydrateIssueFacts,
  resolveIssueCheckout,
} from "./engine/issue-dispatch.js";
import { githubTarget, runTarget } from "./workflows/run-target.js";
import {
  REVIEW_WORKFLOW,
  installReviewCheckObserver,
  openAndBindReviewCheck,
} from "./engine/review-check.js";
import { installStageObserver } from "./engine/stage-observer.js";
import { installWebhooks } from "./notify/webhook/emitter.js";
import { configureUsageGate } from "./engine/usage-runtime.js";
import { invalidateBoard } from "./admin/board-cache.js";
import { refreshAutonomyRepos, yamlAutonomyOverridden } from "./autonomy-repos.js";
import { noteBoardRunChange } from "./admin/board-stream.js";
import { runDashboardUrl } from "./notify/model.js";
import { handleSlackReaction, registerSlackAnchor } from "./engine/feedback/slack.js";
import { feedbackAnchorObserver, pollFeedbackReactions } from "./cron/feedback-poll.js";
import { drainFeedbackExport } from "./engine/feedback/ingest.js";
import { refreshQueuedRuns } from "./workflows/boot-recovery.js";
import type { ExecutorConfig } from "lastlight-workflow-engine";
import { createAdmissionController, type AdmissionController } from "./workflows/admission.js";
import { bootDurable, type DurableBoot } from "./workflows/durable/boot.js";
import {
  builtInDurableWorkflows,
  configOptionLayer,
  registeredWorkflows,
} from "./workflows/durable/registry.js";
import type { OverlayWorkflow } from "./workflows/overlay/load.js";
import { runBootChecks, withTestWorkflows } from "./workflows/overlay/boot-checks.js";
import { checkOverlayVersions } from "./workflows/overlay/versions.js";
import { missingGraphs, overlayGraphs, staleOverlayGraphs, type DurableGraphSource, type OverlayGraphs } from "./workflows/durable/graph-catalog.js";
import { reviewLedgerContext } from "./engine/pr-decisions.js";
import { durableTaskId } from "./workflows/durable/git-access.js";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { EventEnvelope } from "./connectors/types.js";
import { JiraWebhookConnector } from "./connectors/jira/connector.js";
import { JiraClient } from "./engine/jira/client.js";
import { JiraSync, type PullRequestEvent } from "./engine/jira/sync.js";
import { logger } from "./logging/logger.js";
import { createStorageGuard } from "./state/storage-guard.js";
import { indexTranscripts } from "./admin/transcript-index.js";
import { SessionLog } from "./session-log.js";
import { triggerActorTypeFor } from "./engine/trigger-actor.js";
import { externalRunContext } from "./engine/api-run-context.js";
import { runSettingsOf } from "./workflows/run-settings.js";
import { JiraHealth } from "./engine/jira/health.js";
import { checkOwnReview } from "./workflows/handlers/own-review-check.js";

/**
 * Dispatch-context keys a caller may never supply to a run's vars. The
 * webhook's raw `_prState` (its projection is set below) and the gate's
 * `_queuedBehind` (the row's) are internal; `sandboxProfile` is the image the
 * run's sandbox starts from (issue #179) — resolved here from operator config
 * alone, so an `/api/run` context carrying one would otherwise run any image
 * whenever no profile resolved (a resolved one overwrote it; none did not).
 * `piConfig` is the workflow's pi configuration (MCP servers, extensions,
 * codemode), resolved from the operator's `pi:` block alone — a caller that
 * could set it would hand the agent any MCP server or extension.
 */
export const HARNESS_OWNED_VARS: ReadonlySet<string> = new Set([
  "_prState",
  "_queuedBehind",
  "sandboxProfile",
  "sandboxProfileWarning",
  "piConfig",
]);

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

  const webhookProblem = webhookSecretProblem({
    githubAppConfigured: Boolean(config.githubApp),
    webhookSecret: config.webhookSecret,
  });
  if (webhookProblem) fatal(webhookProblem);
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
   * TEST-ONLY: extra durable workflows (#435) to register beside the built-in
   * ports (`builtInDurableWorkflows`); one with a built-in's name replaces it.
   * The e2e harness passes its fixtures here.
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
     * Stand-in host probes for the boot's sandbox backend check (Docker daemon
     * reachable, sandbox image present, running in a container). The check
     * itself still runs and still refuses; only what it reads is replaced.
     */
    sandboxProbes?: SandboxHostProbes;
    /**
     * Called once per `dispatchWorkflow` after the PR dispatch gate decided. A
     * dropped dispatch writes nothing, so this is how a test knows it ran.
     */
    onPrDispatch?: (e: { workflowName: string; decision: "run" | "skip" }) => void;
    /** The same for the build (stage) gate: once per STAGE dispatch, after it decided. */
    onIssueGate?: (e: { decision: "dispatch" | "skip"; reason?: string }) => void;
    /**
     * Called once per connector event after `dispatch()` returns, with its
     * outcome. An event answered with silence posts nothing, so this is how a
     * test knows it was handled.
     */
    onDispatched?: (e: { source: string; type: string; kind: string; reason?: string }) => void;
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
  /**
   * Resolves once every durable run's finish work has run — the checklist's
   * final edit, the completion ping, the chat closing line. A row flips to its
   * terminal status BEFORE that work (`DurableBridge.finish`), so anything that
   * reads what a finished run posted waits on this, not on the row.
   */
  settled: () => Promise<void>;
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
  let overlayLoaded: OverlayWorkflow[] = [];
  try {
    // Every DB-free boot refusal, shared with `lastlight-workflows check` so a
    // deploy's pre-restart check refuses exactly what this boot would
    // (`workflows/overlay/boot-checks.ts`).
    ({ config, overlay: overlayLoaded } = await runBootChecks({
      durableWorkflows: opts.durableWorkflows,
      log: logger("workflows"),
    }));
  } catch (err: unknown) {
    startupLog.fatal((err as Error).message, { err });
    startupLog.fatal("Fix your config/overlay and restart.");
    process.exit(78); // EX_CONFIG — sysexits.h convention
  }
  validateConfig(config);
  // docker (the packaged backend) needs a reachable daemon and the sandbox
  // image; without them every agent phase would fail later, one by one.
  const sandboxCheck = sandboxBackendPreflight(config.sandbox, process.env, testing.sandboxProbes);
  if (!sandboxCheck.ok) {
    startupLog.fatal(sandboxCheck.error, { backend: config.sandbox });
    process.exit(78); // EX_CONFIG — sysexits.h convention
  } else if (sandboxCheck.warning) {
    startupLog.warn(sandboxCheck.warning, { backend: config.sandbox });
  }
  // The admin session-signing key and the auth mode, each resolved ONCE and
  // handed to both the admin API and `/api/*` so the two can never disagree.
  let adminSecret: string;
  try {
    adminSecret = resolveAdminSecret({ env: process.env, stateDir: config.stateDir, log: startupLog });
  } catch (err: unknown) {
    if (!(err instanceof SecretConfigError)) throw err;
    startupLog.fatal(err.message);
    startupLog.fatal("Fix your .env and restart.");
    process.exit(78); // EX_CONFIG — sysexits.h convention
  }
  const passwordProblem = adminPasswordProblem(process.env.ADMIN_PASSWORD);
  if (passwordProblem) {
    startupLog.fatal(passwordProblem);
    startupLog.fatal("Fix your .env and restart.");
    process.exit(78); // EX_CONFIG — sysexits.h convention
  }
  const loginMethods = {
    adminPassword: process.env.ADMIN_PASSWORD ?? "",
    slackOAuthClientId: process.env.SLACK_OAUTH_CLIENT_ID,
    slackOAuthClientSecret: process.env.SLACK_OAUTH_CLIENT_SECRET,
    githubOAuthClientId: process.env.GITHUB_OAUTH_CLIENT_ID,
    githubOAuthClientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET,
    githubAllowedOrg: process.env.GITHUB_ALLOWED_ORG,
    slackAllowedWorkspace: process.env.SLACK_ALLOWED_WORKSPACE,
  };
  const authDisabled = authDisabledFromEnv(process.env);
  // Everything a session token is signed and checked against, including the
  // "revoke all sessions" epoch kept beside the admin secret — one instance
  // shared by the admin API and `/api/*`.
  const adminTokenKeys = tokenKeys({
    ...loginMethods,
    authDisabled,
    secret: adminSecret,
    epoch: openSessionEpoch({ stateDir: config.stateDir, log: startupLog }),
  });
  const authMode = adminTokenKeys.mode;
  if (authMode === "disabled") {
    startupLog.warn(
      "LASTLIGHT_AUTH_DISABLED=true and no login method is configured — the admin API and /api/* are OPEN to anyone who can reach this server. Local development only.",
    );
  } else if (authMode === "refuse") {
    startupLog.warn(
      "No login method is configured (ADMIN_PASSWORD or Slack/GitHub OAuth) — the admin API and /api/* refuse every request until one is set.",
    );
  } else if (authDisabled) {
    startupLog.warn("LASTLIGHT_AUTH_DISABLED is ignored: a login method is configured, so auth stays on.");
  }
  if (claudeCodeConfigured(config.models)) warnClaudeCodeLocalOnly((m) => startupLog.warn(m));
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
  const operatorHosts = operatorAllowHosts();
  if (operatorHosts.length > 0) {
    configLog.info("Operator egress hosts added to the sandbox allowlist", {
      hosts: operatorHosts,
      source: "sandbox.egress.allowHosts",
    });
  }
  for (const { host, coveredBy } of gatewayHostsStillAllowed()) {
    configLog.warn("Gateway-only provider host stays reachable from docker sandboxes", {
      host,
      coveredBy,
      reason: `allowlist entry ${coveredBy} also matches its subdomains`,
    });
  }

  // Model gateway (docker backend): the nginx config that holds the keys of
  // `sandboxGateway` providers, mode 0600 (a key-free stub when none is
  // gated; removed on other backends). Throws on a missing key or one nginx
  // can't carry — fail the boot rather than start runs that can't
  // authenticate. No phase of an earlier process is still running, so every
  // gateway grant it left behind is deleted.
  const modelGatewayPath = await writeModelGatewayConfig(config.stateDir, process.env, config.sandbox, (msg, fields) =>
    configLog.warn(msg, fields),
  );
  clearGatewayTokens(config.stateDir);
  configLog.info("Model gateway config", {
    path: modelGatewayPath ?? "none (not the docker backend)",
    providers: gatewayEndpoints().map((e) => e.prefix),
  });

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

  // An overlay workflow edited without a version bump would replay changed
  // code under its parked runs (#435 Phase 6, decision 3): refuse the boot.
  try {
    await checkOverlayVersions(db, overlayLoaded);
  } catch (err: unknown) {
    startupLog.fatal((err as Error).message, { err });
    startupLog.fatal("Fix your config/overlay and restart.");
    await db.close();
    process.exit(78); // EX_CONFIG — sysexits.h convention
  }
  if (overlayLoaded.length) {
    logger("workflows").info("overlay workflows loaded", {
      workflows: overlayLoaded.map((w) => ({
        name: w.definition.name,
        version: w.definition.version,
        replaces: builtInDurableWorkflows.some((d) => d.name === w.definition.name),
        file: w.file,
      })),
    });
  }

  // The dashboard's repo approval state (Config → Managed repos) lives in the
  // state db and wins over the overlay's managedRepos / requireRepoApproval once
  // written. Load it before anything can route an event; a failed read here is
  // fatal on purpose (the db is unusable). Re-read every minute so a second
  // process sharing the db picks up changes; a failed re-read keeps the last copy.
  // The autonomy allow-list (board + ready-for-agent builds) follows the same
  // rule: a stored row from Config → Managed repos wins over `autonomy.repos`.
  await refreshRepoApproval(db);
  await refreshAutonomyRepos(db);
  await refreshRepoIdPins(db);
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
    // Pins of approved / Builds names to their repository ids: re-read, then
    // pin any name the grant now shows that has none yet.
    refreshRepoIdPins(db)
      .then(() => learnRepoIdPins(db))
      .catch((err: unknown) => configLog.warn("Repo id pin refresh failed; keeping the last copy", { err }));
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
      // The chat tools read only managed repos, like every other entry point.
      // Thunks over managed-repos.ts, so dashboard approvals and installation
      // webhooks apply to the next tool call without a restart.
      githubScope: {
        isManagedRepo: (fullName) => isManagedRepo(fullName),
        isManagedAccount: (account) => isManagedAccount(account),
      },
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
  // Server-mode artifacts record the GitHub repository id they were written
  // for; the unsigned public media route serves only while the name still
  // answers with that id (admin/artifact-visibility.ts).
  setArtifactRepoIdResolver(github ? async (owner, repo) => (await github.getRepoIdentity(owner, repo)).id : undefined);

  // The `last-light/review` check is a PROJECTION OF RUN STATE (09 → S2): this
  // is the one wiring that makes every terminal transition — a durable run's
  // finish, the queued-run TTL expiry, the admin cancel — conclude an open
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
  // The usage gate announces a hold through the same emitter (`autonomy.held`).
  configureUsageGate({ emitter: webhookEmitter, botName: config.botName, dashboardBase: config.publicUrl });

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
      await learnRepoIdPins(db).catch((err: unknown) =>
        githubLog.warn("Could not pin repository ids for managed repo names", { err }),
      );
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

  // Late-bound: constructed after the durable runtime (below), whose admission
  // branch it takes. dispatchWorkflow closures run long after boot, so assignment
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

    // Choke-point admin kill switch, read here at the TOP of the stack, before
    // anything below has been paid for: the repo config layer, `resolvePrState`'s GitHub reads,
    // `resolveSpecContext`'s obligation reads, and the review gate, whose
    // `carried-over` placeholder is exempt from the `attention` route limit and
    // so could post a check on behalf of a workflow that is switched off. This
    // is the cron / `/api/run` / resume half of the same fix the dispatcher
    // makes for the webhook and Slack routes.
    //
    // `success: true`: a disabled workflow is a deliberate setting, not a failure, and a cron fan-out must not paint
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

    // Every workflow is a durable run (#435, since the Phase 3 cut-over): it is
    // queued here and admission starts it. A name with no registered durable
    // definition is refused (a route or cron may still name one: overlay
    // workflow YAML fails the boot, but a `routes.*` entry can point anywhere).
    //
    // It crosses the repo config layer and the PR-scoped dispatch gate (the
    // refusal, then the run lock / dedup / escalation through
    // `preparePrDispatch`), and reads both ONCE,
    // here, into the run's frozen input (decision 20): the effective
    // models/variants as an option layer, the PR snapshot's projection and
    // checkout as vars, and the issue side of the checkout (`resolveIssueCheckout`:
    // `branch`, the synthesized pre-clone, the default base, `issueDir`) with
    // the rest of the YAML run's run-scope template names.
    // The build (stage) gate too (`gateIssueDispatch`), its result frozen into
    // the run's options and row context.
    const durableDef = durable?.definition(workflowName);
    if (!durable || !durableDef) {
      const msg =
        `dispatchWorkflow(${workflowName}): no durable workflow of that name is registered; ` +
        `workflow YAML no longer runs (an overlay workflow needs the TypeScript form)`;
      log.error(msg, { workflowName });
      return { success: false, error: msg };
    }
    {
      const { repoConfig, refusal } = await resolveRepoRunConfig(workflowName, context, { client: github });
      if (refusal) {
        const msg = `dispatchWorkflow(${workflowName}): refusing repo-disabled workflow: ${refusal}`;
        log.warn(msg, { workflowName, refusal });
        return { success: false, error: msg };
      }
      // The build (stage) gate. Its result
      // is frozen into the run: `_autonomous` / `_stage` / `_autonomyGates`
      // onto the row context (build-gate.ts reads active rows' `_autonomous`
      // for the concurrency ceiling; the stage observer reads `_stage`), and
      // the effective approval map + autonomy merge into the options layer.
      if ((await issueGateFor(context, repoStr ?? "")).decision === "skip") return { success: true };
      // The lock's span is still `prScopedWorkflows()` (the YAML's `pr_scoped`);
      // a port declares the same on its policy, pinned by its parity test.
      const prScoped = prScopedWorkflows().has(workflowName) || durableDef.policy.prScoped === true;
      const prDispatch = await prDispatchFor({
        workflowName,
        context,
        repoConfig,
        owner,
        repo,
        policy: {
          prScoped,
          prFixShaped: durableDef.policy.prFixShaped === true,
          prepopulatePrHeadRef: durableDef.policy.prepopulatePrHeadRef === true,
        },
      });
      if (prDispatch.decision === "skip") return { success: true };
      const { projection: prProjection, checkout, queuedBehind } = prDispatch;
      // An issue dispatch that carries only the number (`/api/run`, a cron,
      // Slack) reads the issue's title, body and labels here, so every trigger
      // gives the run the same `issueTitle` / `issueBody` / `issueLabels`. After
      // the gates, so a skipped dispatch costs no read; best-effort.
      await hydrateIssueFacts(github, { owner, repo, context, workflowName }, { log });
      // The run's effective config, frozen into its options (decision 20): the
      // approval map (operator ⊕ repo, then for an autonomous dispatch the
      // stage's gates and the repo's `autonomy.gates`, true or false), the gate
      // budget, and the autonomy facts the build gate stamped on the context.
      const runGate = repoConfig?.gate ?? effectiveGate();
      const autonomyMerge = resolveAutonomyMerge(context, getAutonomyConfig().stages);
      // The fix family's per-attempt policy, from the two facts the snapshot
      // projected
      // (`priorAttempts`, `flakyDeferrals`) and the run's effective `fix:`
      // block: the model escalation (`escalateFixModel`, above
      // `fix.escalateModelAfterAttempt`) and the `flaky` promotion
      // (`isFlakyPromoted`, `fix.maxFlakyDeferrals`). Frozen into the options.
      const runFix = repoConfig?.fix ?? config.fix;
      const fixShaped = durableDef.policy.prFixShaped === true;
      const priorAttempts = Array.isArray(prProjection.priorAttempts) ? prProjection.priorAttempts.length : undefined;
      const flakyDeferrals = typeof prProjection.flakyDeferrals === "number" ? prProjection.flakyDeferrals : undefined;
      const runApproval = effectiveRunApproval(repoConfig?.approval ?? config.approval, context, repoConfig?.autonomyGates);
      // The ceilings this run is held to, on its row: admission compares them
      // with the repo's current settings before it admits (or resumes) the run
      // and cancels it if they tightened (`run-settings.ts`).
      const runSettings = runSettingsOf({
        approval: runApproval,
        fix: runFix,
        dependencies: repoConfig?.dependencies ?? config.dependencies,
        review: repoConfig?.review ?? config.review,
      });
      const configLayer = configOptionLayer(workflowName, {
        models:
          escalateFixModel(workflowName, repoConfig?.models ?? config.models, priorAttempts, runFix, fixShaped) ??
          config.models,
        fix: runFix,
        flakyPromoted: isFlakyPromoted(flakyDeferrals, runFix),
        variants: repoConfig?.variants ?? config.variants,
        approval: runApproval,
        gate: runGate,
        autonomous: context._autonomous === true,
        autonomyMerge,
        review: repoConfig?.review ?? config.review,
        ...(config.exploreDefaultRepo ? { exploreDefaultRepo: config.exploreDefaultRepo } : {}),
        // Operator-only: a repo's `.lastlight/` cannot set `workflows.*`.
        workflows: config.workflows,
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
      // What the run is keyed on (`workflows/run-target.ts`): its issue or PR
      // number, or the Jira ticket it was started from (#501).
      const target = runTarget({ issueNumber, prNumber, triggerId });
      const ticket = target?.kind === "jira" ? target : undefined;
      // The workspace key (`durableTaskId`, from the definition's `policy`),
      // named in the vars the steps read and on the row the cancel route reads.
      const taskId =
        typeof context.taskId === "string"
          ? context.taskId
          : durableTaskId({ policy: durableDef.policy, workflow: workflowName, owner, repo, target, runId: id });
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
          target,
          issueTitle,
          prePopulateBranch: checkout.prePopulateBranch,
          baseBranch: checkout.baseBranch,
          prepopulateSynthBranch: durableDef.policy.prepopulateSynthBranch === true,
          config: { buildAssets: config.buildAssets, sandbox: config.sandbox },
        },
        { github, log },
      );
      // The run-scope template names (`{{branch}}`, `{{issueDir}}`, …),
      // frozen into the input so every execution renders the same values.
      const publicBase = config.publicUrl ? String(config.publicUrl).replace(/\/+$/, "") : "";
      const sandboxTimeouts = getSandboxTimeouts();
      // The run's sandbox profile (issue #179): the repo's `.lastlight/` choice,
      // else the operator's `repoProfiles` entry, else `defaultProfile`. Frozen
      // into the vars (the executor reads it there, `runSandboxProfileConfig`)
      // and recorded on the row with where it came from, so a run says which
      // image it ran in. An unknown repo choice is dropped with a warning.
      const { profile: sandboxProfile, warning: sandboxProfileWarning } = resolveSandboxProfile(
        getSandboxProfiles(),
        repoStr || undefined,
        repoConfig?.sandbox,
      );
      if (sandboxProfileWarning) log.warn(sandboxProfileWarning, { workflowName, repo: repoStr });
      // The workflow's pi configuration (codemode, MCP servers, extensions),
      // from the operator's `pi:` block: frozen into the vars so a parked run
      // keeps what it started with (the executor reads it, `runPiConfig`).
      const piConfig = frozenPiConfigFor(getPiConfig(), workflowName);
      const runScope = {
        branch: issue.branch,
        ...(issue.prePopulateBranch ? { prePopulateBranch: issue.prePopulateBranch } : {}),
        ...(issue.baseBranch ? { baseBranch: issue.baseBranch } : {}),
        issueDir: issue.issueDir,
        externalizeArtifacts: config.buildAssets === "server",
        skipAgentPublish: config.buildAssets === "server",
        ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}),
        artifactBaseUrl: publicBase ? `${publicBase}/admin/api/public/artifacts/${owner}/${repo}/${issue.issueKey}` : "",
        // How messages and skills tell people to address the bot (#639): on a
        // Jira run the bot's Jira account, as a mention the converter renders
        // (`[~accountid:…]`); the GitHub handle elsewhere, and as the fallback.
        // GitHub-only workflows (security-feedback derives the bot's login
        // from it) never run on Jira, so they always get the handle.
        botMention: (triggerId.startsWith("jira:") && (await jiraBotMention?.())) || `@${getBotName()}`,
        // Always written, last over the caller's context: a resolved profile,
        // or `undefined` — which the vars' JSON round-trip drops — so no
        // caller-supplied `sandboxProfile` can survive even if the
        // HARNESS_OWNED_VARS filter above were bypassed.
        sandboxProfile: sandboxProfile ? { name: sandboxProfile.name, image: sandboxProfile.image } : undefined,
        // Same rule: the harness's resolution, or `undefined` (dropped).
        piConfig,
        // A dependency-update bot owns the branch: `dependabot-ci-fix` drives
        // the bot instead of pushing, and its messages say so (#442).
        botOwnedBranch: isBotOwnedBranch(issue.branch),
        // The bootstrap label the guardrails prompt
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
      // `explore`): after the checkout's reads, in the YAML path's order. A
      // Jira run has none to fetch: the connector reads the ticket and its
      // latest comments for every event, and the router passes that read as
      // the run's `body`, so the ticket is already its `issueBody`.
      const combinedContext = durableDef.policy.enrichIssueThread
        ? await enrichIssueThread(github, { owner, repo, issueNumber }, { log })
        : undefined;
      const rawBody = typeof context.body === "string" ? context.body : typeof context.issueBody === "string" ? context.issueBody : "";
      const sender = typeof context.sender === "string" ? context.sender : "unknown";
      // `{{contextSnapshot}}` (`run-setup.ts`).
      const contextSnapshot = buildContextSnapshot({
        owner,
        repo,
        // As before for GitHub: the issue's number only, never a PR's.
        target: ticket ?? githubTarget(issueNumber),
        issueTitle,
        issueBody: rawBody,
        commentBody: typeof context.commentBody === "string" ? context.commentBody : undefined,
        sender,
        branch: issue.branch,
        combinedContext,
      });
      const engine = durable;
      const enqueue = () =>
        engine.enqueue({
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
              // Less the keys the harness alone sets (`HARNESS_OWNED_VARS`): a
              // caller's context (`/api/run` takes one) must never supply them.
              ...Object.fromEntries(Object.entries(context).filter(([k]) => !HARNESS_OWNED_VARS.has(k))),
              owner,
              repo,
              taskId,
              issueTitle,
              // As the YAML ctx's `issueNumber ?? prNumber ?? 0`.
              issueNumber: number ?? 0,
              // The run's trigger id: the asset store reads the run's target from
              // it (`services.ts`), and the runtime a Jira run's subject vars.
              triggerId,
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
              // The run's effective `dependencies:` block (operator ⊕ repo,
              // clamped), so `prompts/dependabot-pr-merge.md` states the policy
              // it runs under (`{{dependencies.autoMergeMaxImpact}}`, …). The
              // YAML path seeded it; the durable dispatch dropped it at the
              // cut-over and the prompt rendered the three values empty.
              // (`review` stays off the vars: build's reviewer loop emits a
              // `review` var that `prompts/pr.md` reads.)
              dependencies: repoConfig?.dependencies ?? config.dependencies,
              // pr-review with the evidence pipeline on: the review ledger's
              // template keys (`priorReviewJson` for `units`, `priorLedger`
              // for `select`), derived from the snapshot here, at dispatch
              // (#429). Vars only, never the row: the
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
            // The PR's run in flight this run waits for (#435 Phase 6, slice
            // 2f): admission holds it until the PR is free, and the queue TTL
            // never drops it.
            ...(queuedBehind ? { queuedBehind } : {}),
            // PR-scoped at dispatch: admission treats this run as its PR's
            // lock holder by this mark, not only by the current catalog, so a
            // holder whose workflow is later disabled or removed still holds.
            ...(prScoped ? { prScoped: true } : {}),
            // Started from a chat message: the bridge posts the dispatcher's
            // closing line when the run finishes (see `DurableBridge.finish`).
            ...(context._triggerType === "chat" ? { replyOnFinish: true } : {}),
            // The repo layer this run was configured from, in the persisted
            // form the YAML row records (`repoConfigRunRecord`): its tree sha
            // is what every execution restores the run's assets from.
            ...(repoConfig ? { repoConfig: repoConfigRunRecord(repoConfig) } : {}),
            runSettings,
            // The sandbox profile the run uses, and why (issue #179).
            ...(sandboxProfile ? { sandboxProfile } : {}),
            ...(sandboxProfileWarning ? { sandboxProfileWarning } : {}),
            // The snapshot on the row, as the YAML row carries it: the next
            // dispatch's run lock (`context.headSha`), per-head-SHA dedup and
            // escalation record (`context.prState`) read it back from here.
            ...prProjection,
          },
          // The `last-light/review` check, opened and bound to the row the
          // moment it exists, before admission can run (or finish) it: a
          // durable run is always created `queued`. The run store's terminal
          // observer concludes it.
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
      try {
        if (queuedBehind) {
          // A waiter behind the PR's run in flight: the same-kind dedupe and
          // the row's creation are one step per PR (`enqueueQueuedWaiter`), so
          // two racing same-kind events cannot both queue.
          const queued = await enqueueQueuedWaiter(
            {
              db,
              workflowName,
              triggerId,
              headSha: typeof prProjection.headSha === "string" ? prProjection.headSha : undefined,
            },
            enqueue,
          );
          if (!queued.enqueued) {
            log.info("Dropped a duplicate queued waiter", {
              workflowName,
              triggerId,
              duplicateOf: queued.duplicateOf.id,
            });
            return { success: true };
          }
        } else {
          await enqueue();
        }
      } catch (err) {
        log.warn("durable enqueue refused", { workflowName, err });
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
      // The activity log's one workflow seam (issue #206), now that the row
      // exists. Not for a cron fan-out or the system: those dispatch once per
      // repo and are recorded once, at their cause (`cron.fire`).
      if (runActor.triggerActorType !== "cron" && runActor.triggerActorType !== "system") {
        await recordActivity(db, {
          actorLogin: runActor.triggeredBy ?? null,
          actorType: runActor.triggerActorType,
          action: "workflow.trigger",
          targetType: "workflow_run",
          targetId: id,
          detail: { workflow: workflowName, ...(repoStr ? { repo: repoStr } : {}) },
        }).catch((err: unknown) => log.warn("could not record the workflow.trigger activity", { runId: id, err }));
      }
      await onRunStart?.(id);
      return { success: true, queued: true };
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
  // MCP OAuth (the operator's `pi.mcp.servers.<name>.oauth`): the harness signs
  // in, stores and refreshes tokens; a turn gets only a current access token.
  // The token provider is installed only when a server uses OAuth; the service
  // itself always exists, so Config → Connections lists every server. The
  // callback is PUBLIC — the authorization server sends a browser with no
  // admin session back here — and is checked against the sign-in's `state`.
  const mcpOAuth = new McpOAuthService({
    store: McpAuthStore.inStateDir(config.stateDir),
    servers: () => getPiConfig().mcp.servers,
    ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}),
  });
  if (mcpOAuth.hasOAuthServers()) setMcpTokenProvider(mcpOAuth.tokenProvider);
  app.get(MCP_CALLBACK_PATH, mcpCallbackHandler(db, mcpOAuth));
  mountSkillBundle(app, skillBundleRegistry);
  mountArtifactUpload(app, artifactStore);

  // GitHub webhook connector (optional — requires both webhook secret and GitHub
  // App). It registers /webhooks/github onto the shared app; it no longer owns
  // the HTTP listener.
  let githubConnector: GitHubWebhookConnector | null = null;
  // Built with the Jira client below; the GitHub connector's PR hook reads it per event.
  let jiraSync: JiraSync | null = null;
  if (config.webhookSecret && config.githubApp) {
    githubConnector = new GitHubWebhookConnector({
      port: config.port,
      webhookSecret: config.webhookSecret,
      botLogin: config.botLogin,
      app,
      // A signed delivery names who holds a login now: a dashboard user row of
      // another GitHub id stops answering to it (its name and avatar are not
      // shown for this sender's runs and activity).
      onSender: (login, githubId) => {
        db.users.detachLogin(login, githubId).catch((err: unknown) => {
          logger("github").warn("Could not detach a stale login from a user row", { err });
        });
      },
      // `envelope.reply` for a GitHub event: the router's and dispatcher's own
      // short replies (the maintainer gate, a hold, approval confirmations),
      // posted as a comment on the issue or PR (#534). A failed post is logged,
      // as Jira's and Slack's are, so a reply never fails the dispatch.
      replyFn: github
        ? async (owner, repo, issueNumber, body) => {
            try {
              await github.postComment(owner, repo, issueNumber, body);
            } catch (err) {
              logger("github").warn("Failed to post a reply comment", { repo: `${owner}/${repo}`, issueNumber, err });
            }
          }
        : undefined,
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
      // The harness-wide review guard: a review by the bot's account that the
      // harness did not post (`review-record.ts`) is dismissed, whichever
      // phase's token submitted it.
      onOwnReview: (review) => {
        if (!github) return;
        void checkOwnReview({ github, store: db }, review).catch((err: unknown) =>
          logger("review-guard").error("The own-review check failed", { repo: `${review.owner}/${review.repo}`, prNumber: review.prNumber, err }),
        );
      },
      // Read when a PR event arrives: the Jira client is built further down.
      onPullRequestLifecycle: (event) => jiraSync?.onPullRequest(event as PullRequestEvent),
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
        // Events and clicks are admitted only from this workspace (or the
        // bot's own), so a Slack Connect user of another org is not "everyone".
        allowedWorkspace: process.env.SLACK_ALLOWED_WORKSPACE,
        deliveryChannel: config.slack.deliveryChannel,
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
  /** The bot's Jira account as a mention (`[~accountid:…]`); undefined when it can't be looked up. */
  let jiraBotMention: (() => Promise<string | undefined>) | null = null;
  let jiraHealth: JiraHealth | null = null;
  if (config.jira) {
    // Rejected signatures and a rejected runtime token, counted for the admin
    // dashboard and logged at most every 15 minutes (plan §11).
    jiraHealth = new JiraHealth();
    const health = jiraHealth;
    jiraClient = new JiraClient(config.jira, { onAuthError: () => health.tokenRejected() });
    const client = jiraClient;
    jiraBotMention = async () => {
      const id = await client.selfAccountId();
      return id ? `[~accountid:${id}]` : undefined;
    };
    // A build's ticket follows it: its statuses and links (#501 plan §8).
    jiraSync = new JiraSync({
      client: jiraClient,
      site: new URL(config.jira.siteUrl).host,
      transitions: config.jira.transitions,
      db,
      botLogin: config.botLogin,
      ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}),
    });
    registry.register(
      new JiraWebhookConnector({
        jira: config.jira,
        client: jiraClient,
        botName: config.botName,
        honoApp: app,
        health,
      }),
    );
  }

  // Host-side cron handlers — what a `crons/<name>.yaml` may name in `handler:`.
  // Built here rather than imported as a constant because every handler needs
  // collaborators that only exist once the server has booted.
  //
  // The digest is registered only when there is BOTH a GitHub client to read
  // repos through and a Slack connector to post with. Missing either, the
  // handler is absent and `getJobs` drops `crons/repo-digest.yaml` with a warning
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
              ? {
                  repoChannels: config.slack.repoChannels,
                  deliveryChannel: config.slack.deliveryChannel,
                  allowedRepoChannels: config.slack.allowedRepoChannels,
                }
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
  // Add a discoverer + a `crons/<name>.yaml` with the matching `discover:` key to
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
        botLogins: config.dependencies.botLogins,
      }),
    "red-dependency-prs": (repos, gh, opts) =>
      discoverRedDependencyPrs(repos, gh, {
        ...opts,
        botName: config.botName,
        botLogins: config.dependencies.botLogins,
      }),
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
    // The autonomy backstop sweep (`crons/pick-up-ready-issues.yaml`): find the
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

  // The deployment's executor config: what every durable run's agent and
  // commands execute with (`bootDurable`).
  const executorConfig: ExecutorConfig = {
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
  };

  // The durable-workflow runtime (#435), the only engine since the cut-over.
  // Built before the admission controller, which takes its `durable` branch;
  // see boot.ts for the order the rest of boot keeps.
  durable = bootDurable({
        db,
        ...(jiraSync ? { ticketSync: jiraSync } : {}),
        config: config.durable,
        executorConfig,
        blobs: blobStore,
        definitions: withTestWorkflows(registeredWorkflows(), opts.durableWorkflows),
        // `feedbackEnabled` as the YAML dispatch's: `ctx.notify` posts on the
        // dispatch rules, so a Slack answer registers its feedback anchor
        // (#255). The bridge's own notices use the resume rules: none.
        transport: { github, slackConnector, db, sessionManager, jiraClient, feedbackEnabled: config.feedback.enabled },
        publicUrl: config.publicUrl,
        artifactUrlKey: artifactUrlKey(adminSecret),
      });
  // A registered workflow with no committed graph still runs; the dashboard
  // shows an empty state for it. Say so once at boot rather than crash. An
  // overlay workflow's graph is not committed but extracted on deploy
  // (`lastlight workflow graph`, run by `server update`); without a current one
  // the dashboard shows its step list, which is fine, so that is debug only.
  const overlayNames = new Set(overlayLoaded.map((w) => w.definition.name));
  for (const missing of missingGraphs(durable.runtime.definitions().filter((d) => !overlayNames.has(d.name)))) {
    logger("durable").warn("registered workflow has no committed graph", {
      workflow: missing.name,
      version: missing.version,
      hint: "run `pnpm --filter lastlight-core graphs` and commit workflow-graphs/",
    });
  }
  const overlayGraphSource = config.overlayDir && overlayLoaded.length ? overlayGraphs(config.overlayDir, overlayLoaded) : undefined;
  for (const stale of overlayGraphSource ? staleOverlayGraphs(overlayGraphSource) : []) {
    logger("durable").debug("overlay workflow has no graph matching its source; the dashboard shows its step list", {
      workflow: stale.name,
      version: stale.version,
      hint: "`lastlight server update` extracts it, or run `lastlight workflow graph` in the overlay",
    });
  }

  // `admissionController` was declared (let) above dispatchWorkflow so the
  // closure can reference it; it is built here, after the durable runtime it
  // hands admitted runs to.
  admissionController = createAdmissionController({
    db,
    // The queued notice's edit/remove and the expiry message: a Slack run's
    // goes to its thread (recorded into its conversation), a Jira run's to its
    // ticket.
    transports: { github, slackConnector, sessionManager, jiraClient },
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
      mcpOAuth,
      jiraHealth: jiraHealth ?? undefined,
      ...(durable ? { durable: durable.responder } : {}),
      ...(durable ? { durableGraphs: durableGraphSource(durable, overlayGraphSource) } : {}),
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
      adminPassword: loginMethods.adminPassword,
      adminSecret,
      tokenKeys: adminTokenKeys,
      slackBotToken: config.slack?.botToken,
      authDisabled,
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
      // Retry a FAILED or CANCELLED durable run (#435) as a NEW run from the
      // same frozen input (`DurableBridge.retry`): its engine run is keyed on
      // the row id and an ended one cannot be reopened. The route has already
      // refused a run that predates the durable engine.
      retryWorkflow: async (workflowRun, sender) => {
        if (workflowRun.status !== "failed" && workflowRun.status !== "cancelled") {
          adminLog.warn("Cannot retry: not in a retryable status", {
            runId: workflowRun.id,
            status: workflowRun.status,
          });
          return;
        }
        if (workflowRun.engine == null) {
          adminLog.warn("Cannot retry: no workflow engine owns the row", { runId: workflowRun.id });
          return;
        }
        const retryRunId = await durable!.retry(workflowRun, sender);
        if (!retryRunId) adminLog.warn("Cannot retry: the run has no stored durable input", { runId: workflowRun.id });
        return retryRunId ?? undefined;
      },
    });
    adminLog.info("Dashboard mounted at /admin");
  }

  // `/api/*` always carries the middleware: the boot-resolved mode decides
  // whether it checks a token (on), refuses (no login method), or is open
  // (the explicit LASTLIGHT_AUTH_DISABLED opt-out).
  const apiLog = logger("api");
  app.use("/api/*", authMiddleware(adminTokenKeys));
  app.use("/api/*", bodyLimit({ maxSize: ADMIN_API_MAX_BODY_BYTES, onError: (c) => c.json({ error: "request body too large" }, 413) }));
  apiLog.info("API endpoints gated", { authMode });

  // API endpoint for CLI triggers
  app.post("/api/run", async (c) => {
    const body = await c.req.json<{ workflow?: unknown; skill?: unknown; context?: unknown }>();
    // Accept either `skill` (legacy) or `workflow` (preferred). They map 1:1
    // for the four agent skills (issue-triage, pr-review, repo-health,
    // issue-comment) which are now backed by single-phase YAML workflows.
    const workflowName = (body.workflow ?? body.skill) as string | undefined;
    // Only the keys an external caller may set (`API_RUN_CONTEXT_KEYS`): the
    // harness's own markers (`_prState`, `_autonomyGates`, `taskId`, …) never
    // come from here.
    const { context, dropped } = externalRunContext(body.context ?? {});
    if (dropped.length > 0) apiLog.warn("Ignored /api/run context keys", { workflowName, keys: dropped });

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
    // A `triggerId` is not an external key, so the Slack exemption
    // `dispatchWorkflow` has never applies here: a repo is required.
    if (typeof context.repo !== "string") {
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

    return c.json({ accepted: true, executionId, workflow: workflowName, ...(dropped.length > 0 ? { ignoredContextKeys: dropped } : {}) }, 202);
  });

  // API endpoint for build cycle triggers (issue URL)
  app.post("/api/build", async (c) => {
    // The CLI's `lastlight build` body. Not validated beyond the presence
    // check below, as before Hono 5 typed a parsed body `unknown`.
    const body = await c.req.json<{
      owner?: string;
      repo?: string;
      issueNumber?: number;
      issueTitle?: string;
      issueBody?: string;
      issueLabels?: string[];
      sender?: string;
    }>();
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
    const body = (await c.req.json().catch(() => ({}))) as { message?: unknown; user?: unknown; thread?: unknown };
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
      testing.onDispatched?.({
        source: envelope.source,
        type: envelope.type,
        kind: outcome.kind,
        ...("reason" in outcome ? { reason: outcome.reason } : {}),
      });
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
  // The retired YAML runner reaped an ephemeral run's workspace on success;
  // durable runs do not, so this sweep is what removes finished workspaces,
  // failed/crashed leftovers, and bounds the reusable per-PR cache. It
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
        // The docker backend's per-owner package and per-repo toolchain cache
        // volumes: removed once unused for 30 days.
        if (config.sandbox === "docker") pruneCacheVolumes({ stateDir: config.stateDir });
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

  // Boot recovery. First, rows no engine owns that a crash left open (a PR
  // escalation record, or a run from before the durable engine) are failed.
  // Then every queued
  // run gets a fresh enqueue clock, so the admission TTL sweep does not drop a
  // run that was queued when the server died. A running durable run is
  // re-claimed by the engine's worker and healed by the bridge's reconciler; a
  // paused one waits for its approval.
  await durable.closeEngineLessRuns().catch((err: unknown) => mainLog.error("Closing engine-less rows failed", { err }));
  await refreshQueuedRuns(db).catch((err: unknown) => mainLog.error("Refreshing queued runs failed", { err }));

  // The durable runtime's retired-version sweep, then its worker — before
  // admission starts promoting rows (boot.ts).
  await durable.start();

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
    if (getMcpTokenProvider() === mcpOAuth.tokenProvider) setMcpTokenProvider(undefined);
    setArtifactRepoIdResolver(undefined);
    if (!telemetryShutdownStarted) {
      telemetryShutdownStarted = true;
      await shutdownTelemetry();
    }
    await db.close();
  };

  return { app, db, config, port, close, settled: async () => durable?.bridge.settled() };
}

/**
 * The admin API's view of the durable runtime (#435 Phase 3, slice 3): the
 * registry, a run's engine status and steps, and each workflow's options as
 * the operator config resolves them today (no repo layer, no trigger context:
 * what a plain dispatch would freeze).
 */
function durableGraphSource(durable: DurableBoot, overlay?: OverlayGraphs): DurableGraphSource {
  return {
    engine: durable.responder.engine,
    ...(overlay ? { overlayGraphs: overlay } : {}),
    definitions: () => durable.runtime.definitions(),
    run: async (durableRunId) => {
      const snap = await durable.engine.snapshot(durableRunId);
      if (!snap) return undefined;
      return {
        status: snap.status,
        ...(snap.version ? { version: snap.version } : {}),
        ...(snap.error ? { error: snap.error } : {}),
        attempts: await durable.engine.listSteps(durableRunId),
      };
    },
    options: (name) => {
      const def = durable.definition(name);
      if (!def) return undefined;
      const config = getRuntimeConfig();
      if (!config) return undefined;
      const layer = configOptionLayer(name, {
        models: config.models,
        variants: config.variants,
        approval: effectiveRunApproval(config.approval, {}),
        gate: effectiveGate(),
        fix: config.fix,
        review: config.review,
        workflows: config.workflows,
      });
      return def.options.parse(layer ?? {});
    },
  };
}
