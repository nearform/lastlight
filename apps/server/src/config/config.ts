import { readFileSync, existsSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { parse as parseYaml } from "yaml";
import {
  normalizeAllowlistHost,
  parseOperatorAllowHosts,
  resetOperatorAllowHosts,
  resetClaudeCodeHosts,
  resetPiMcpHosts,
  setClaudeCodeHosts,
  setOperatorAllowHosts,
  setPiMcpHosts,
  CLAUDE_CODE_API_HOST,
} from "../sandbox/egress-allowlist.js";
import { withDefaultSandboxGateway } from "../sandbox/model-gateway.js";
import { HOLD_LABEL } from "../cron/dependabot-discovery.js";
import { parseEgressOpenResolverUrl, setEgressOpenResolverUrl } from "../sandbox/egress-firewall-config.js";
import { resolveConfigLayers } from "./config-resolve.js";
import {
  DEFAULT_REPO_CONFIG_ALLOW_KEYS,
  type RepoConfigPolicy,
} from "lastlight-shared/repo-config-schema";
import {
  isPgDriver,
  isPostgresUrl,
  redactDbUrl,
  PG_DRIVERS,
  type PgDriver,
} from "lastlight-shared/database-url";
import {
  OAUTH_PROVIDERS,
  defaultProviderEnvKey,
  providerByPrefix,
  providerOverridesFromEnv,
  type ProviderOverride,
  type ProviderOverrides,
} from "lastlight-shared/providers";
import { parseClaudeCodeConfig, type ClaudeCodeConfig } from "../engine/claude-code/model-ref.js";
import { installProviderOverrides } from "./provider-registry.js";
import { registerSecretsFromEnv } from "../security/secret-redaction.js";
import { normalizeDurableConfig, type DurableConfig } from "../storage/blob-config.js";
import { S3_CREDENTIAL_ENV } from "../storage/s3-blob-store.js";
import { HOST_READABLE_WORKSPACE } from "../workflows/handlers/host-repo-dir.js";
import type { SandboxBackend, BuildAssetsLocation, OtelConfig } from "lastlight-workflow-engine";
import { logger } from "../logging/logger.js";
import { jiraWebhookSecretProblem } from "../admin/admin-secret.js";
import {
  emptySandboxProfiles,
  parseSandboxProfiles,
  type SandboxProfilesConfig,
} from "lastlight-shared/sandbox-profiles";
import { defaultPiConfig, parsePiConfig, piEnvVarNames, type PiConfig, type PiConfigFiles } from "lastlight-shared/pi-config";
import { assertPiSupported, piMcpEgressHosts, readPiOverlayFiles, stdioServersGivenSecrets, unlistedPiServers, unsetPiEnvVars } from "./pi-overlay.js";
import type { UsageGateConfig } from "../engine/usage-gate.js";
import {
  assertWebhookSecrets,
  displayWebhookUrl,
  normalizeWebhooks,
  type WebhookEndpointConfig,
} from "../notify/webhook/types.js";

const log = logger("config");

/**
 * Load .env file into process.env (simple, no dependency).
 * Does not overwrite existing env vars.
 *
 * `LASTLIGHT_SKIP_DOTENV=1` turns it off. The test suite sets it (vitest.config.ts):
 * the file is resolved against the cwd, so a contributor's own `apps/server/.env`
 * leaked into every `loadConfig()` a test ran — and, since the values land in the
 * worker's shared `process.env`, into every test after it (issue #388).
 */
export function loadDotEnv(path: string): void {
  if (process.env.LASTLIGHT_SKIP_DOTENV === "1") return;
  if (!existsSync(path)) return;
  for (const [key, value] of Object.entries(parseDotEnv(readFileSync(path, "utf-8")))) {
    if (!(key in process.env)) process.env[key] = value;
  }
}

/** How the Slack connector receives events. */
export type SlackMode = "webhook" | "socket";

export interface SlackConfig {
  botToken: string;
  /**
   * `webhook` — HTTP Events API (default, reliable at-least-once delivery,
   * needs `signingSecret` + the shared HTTP server). `socket` — Socket Mode
   * (dev fallback, needs `appToken`, at-most-once so it can drop messages).
   */
  mode: SlackMode;
  /** Socket Mode app-level token (xapp-…). Required only when mode === "socket". */
  appToken?: string;
  /** Events API signing secret. Required only when mode === "webhook". */
  signingSecret?: string;
  allowedUsers: string[];
  /**
   * The LAST-RESORT channel for anything the harness sends that isn't a reply
   * to a thread — today, a repo digest whose repo named no channel of its own.
   * From `SLACK_DELIVERY_CHANNEL` (or the `SLACK_HOME_CHANNEL` alias).
   */
  deliveryChannel?: string;
  /**
   * Operator-side per-repo channel routing: `"owner/repo"` → channel id. Sits
   * between a repo's own `notifications.slack.channel` and `deliveryChannel`.
   * From the overlay's `slack.repoChannels` — a map is impractical in env, and
   * this is deployment config rather than a secret.
   */
  repoChannels: Record<string, string>;
  /**
   * The channels a repo's own `.lastlight` `notifications.slack.channel` may
   * name, keyed by `"owner/repo"`, `"owner"` or `"*"`. A repo channel that is
   * neither listed here nor the repo's `repoChannels` entry is ignored with a
   * warning. From the overlay's `slack.allowedRepoChannels`.
   */
  allowedRepoChannels: Record<string, string[]>;
}

/** A Jira project's mapping to a GitHub repo, with optional per-component overrides. */
export interface JiraProjectMapping {
  /** Project default repo, `owner/repo`. */
  repo: string;
  /** Optional component-name → `owner/repo` overrides, resolved before the default. */
  components?: Record<string, string>;
}

/**
 * The live Jira connector config (issue #501). Credentials + the site come from
 * env (secret); behaviour comes from the YAML `jira:` block. Present only when
 * enabled with the secrets set — otherwise the feature is inert.
 */
export interface JiraConfig {
  /** `JIRA_SITE_URL`, e.g. `https://acme.atlassian.net` (no trailing slash). */
  siteUrl: string;
  /**
   * `JIRA_CLOUD_ID` — only a SCOPED token needs it (gateway base); a classic
   * token leaves it unset and uses `siteUrl`. Supplied from config, not resolved
   * at boot (`tenantInfo` 404s on some sites; `accessible-resources` is OAuth-only).
   */
  cloudId?: string;
  /** `JIRA_EMAIL` / `JIRA_API_TOKEN` — basic auth for the bot account. */
  email: string;
  apiToken: string;
  /** `JIRA_WEBHOOK_SECRET` — HMAC secret the inbound webhook is signed with. */
  webhookSecret: string;
  /** Jira label that opts a ticket in. */
  triggerLabel: string;
  /** Jira accountIds allowed to trigger / comment / approve. EMPTY = nobody. */
  allowedAccountIds: string[];
  projects: Record<string, JiraProjectMapping>;
  transitions: { started?: string; prOpened?: string; merged?: string };
  /**
   * The webhook `lastlight jira webhook sync` manages — the one at `url` (its
   * identity). `name` is only used on create. Both set, or neither.
   */
  webhook: { url: string | null; name: string | null };
}

/** The weekly Slack repo digest. Operator-only — see {@link RuntimeConfig.digest}. */
export interface DigestConfig {
  /** How far back a digest looks, in days. */
  windowDays: number;
  /** Spend one cheap model call on a plain-English summary of the week. */
  narrative: boolean;
  /** Cap on the escalation list. */
  maxItems: number;
  /** Cap on each of the week's content lists (merged PRs, issues opened/closed). */
  listItems: number;
  /** How many items' text the summariser is shown. Clamped — it sizes a prompt. */
  detailItems: number;
}

export interface ModelConfig {
  default: string;
  [taskType: string]: string;
}

export interface VariantConfig {
  default?: string;
  [taskType: string]: string | undefined;
}

// SandboxBackend / BuildAssetsLocation / OtelConfig moved into the workflow
// engine's own vocabulary (`workflow-engine/core/types.ts`) so ExecutorConfig
// (which lives there now) has no back-edge to the config layer. Imported for
// in-file use and re-exported so every existing `../config/config.js` import
// keeps resolving unchanged.
export type { SandboxBackend, BuildAssetsLocation, OtelConfig } from "lastlight-workflow-engine";

// DisabledConfig moved into `lastlight-shared` (the workflow loader — which
// lives there now — needs it, and shared must never depend back on core;
// locked decision 11). Imported for in-file use and re-exported so every
// existing `../config/config.js` importer keeps resolving unchanged.
import type { DisabledConfig } from "lastlight-shared/config-types";
export type { DisabledConfig } from "lastlight-shared/config-types";

// The `fix:` / `dependencies:` / `review:` policy blocks (issues #251/#252).
// They live in `lastlight-shared` for the same reason as the two above PLUS one
// more: they are repo-settable, so the repo-layer sanitizer — which the CLI also
// compiles — has to name their shape and their shipped defaults. Imported for
// in-file use and re-exported so `../config/config.js` stays the one import
// surface for the runtime config shape.
import {
  DEFAULT_DEPENDENCY_BOT_LOGINS,
  DIAGNOSIS_CLASSES,
  coerceProbeMode,
  coerceReviewRiskRules,
  defaultDependenciesConfig,
  defaultFixConfig,
  defaultNotificationsConfig,
  defaultReviewPolicy,
  isDependencyImpact,
  isDiagnosisClass,
  isReviewTrigger,
  type DependenciesConfig,
  type FixConfig,
  type GateConfig,
  type NotificationsConfig,
  type ReviewConfig,
  type ReviewPolicy,
  type SandboxTimeoutsConfig,
} from "lastlight-shared/config-types";
import { parseDotEnv } from "./dotenv.js";
export type {
  DependenciesConfig,
  DependencyImpact,
  FixConfig,
  GateConfig,
  NotificationsConfig,
  ProbeMode,
  ReviewConfig,
  ReviewPolicy,
  ReviewTrigger,
  SandboxTimeoutsConfig,
} from "lastlight-shared/config-types";
export {
  defaultDependenciesConfig,
  defaultFixConfig,
  defaultNotificationsConfig,
  defaultReviewPolicy,
} from "lastlight-shared/config-types";

export interface PublicConfigBundle {
  default: Record<string, unknown>;
  overlay: Record<string, unknown> | null;
  merged: Record<string, unknown>;
  /**
   * Provenance tree mirroring `merged`: object nodes stay nested, each leaf is
   * the layer that supplied the effective value ("default" | "overlay" | "env").
   * The Default/Overlay/Merged dashboard view is derived from this rather than
   * hand-maintained (issue #99).
   */
  sources: Record<string, unknown>;
}

export interface LastLightConfig {
  port: number;
  webhookSecret: string;
  /**
   * The GitHub App slug (no `[bot]` suffix) — e.g. `last-light` or
   * `nearform-lastlight`. Single source of truth for the bot's identity:
   * derives the incoming `@mention` handle (router), `botLogin`
   * (`${botName}[bot]`, self-comment/self-review filter), and the git commit
   * author. Overridable via overlay `config.yaml` `botName` or the
   * `GITHUB_APP_BOT_NAME` env var; defaults to `last-light`.
   */
  botName: string;
  botLogin: string;
  dbPath: string;
  /**
   * State DB URL, libsql-style (`file:/app/data/lastlight.db`, `:memory:`) or
   * `postgres://…` for the production Postgres runtime. Absent → the caller
   * falls back to {@link dbPath}, which `StateDb.open()` resolves and
   * `file:`-prefixes itself.
   *
   * `driver` and `poolMax` apply to the `postgres://` form only. A credentialed
   * URL belongs in `DATABASE_URL` (the gitignored `secrets/.env`), NEVER in the
   * overlay `config.yaml` — that file is version-controlled and pushed to a
   * GitHub remote, and redaction happens at render time, which cannot un-commit
   * anything.
   */
  database: { url?: string; driver?: PgDriver; poolMax?: number };
  /** The durable-workflow `BlobStore` and retention (`src/storage/blob-config.ts`). */
  durable: DurableConfig;
  overlayDir?: string;
  builtInRoot: string;
  stateDir: string;
  sandboxDir: string;
  sessionsDir: string;
  model: string;
  models: ModelConfig;
  /**
   * Per-provider endpoint overrides (issue #373) — how a deployment points the
   * model calls at its own LLM gateway instead of the vendor. Normalized from
   * the `providers:` block; the RESOLVED registry (defaults + these) lives in
   * `src/config/provider-registry.ts` and is what every call site reads.
   */
  providers: ProviderOverrides;
  variants: VariantConfig;
  maxTurns: number;
  sandbox: SandboxBackend;
  /**
   * The `kubernetes` backend's own config block (namespace/image/PVC/security
   * context), normalized from `sandbox.kubernetes` in the YAML config. Kept as
   * a separate field rather than reshaping `sandbox` above, which many call
   * sites read as the plain backend string. `undefined` when the block is
   * absent from config — {@link resolveKubernetesConfig} applies env
   * overrides and defaults on top.
   */
  kubernetes?: Partial<KubernetesConfig>;
  /** Where build handoff docs live: "repo" (committed) | "server" (externalized). */
  buildAssets: BuildAssetsLocation;
  /** Filesystem root for server-mode build assets (default $STATE_DIR/build-assets). */
  buildAssetsDir: string;
  /** Session settings for roles on the `claude-code/` runtime (`claudeCode:` block). */
  claudeCode: ClaudeCodeConfig;
  /**
   * Core-version pin the overlay declares (`deploy.version` in config.yaml, or
   * the `LASTLIGHT_CORE_VERSION` env override). A git tag/ref (e.g. `v0.10.6`)
   * that `lastlight server update|setup` checks core out at; `null` means track
   * `main`. Read raw from the overlay by `readCorePin()` — this field mirrors it
   * for the dashboard `/config` view. See src/config/core-pin.ts.
   */
  deploy: { version: string | null };
  managedRepos: string[];
  /**
   * When true, a repo gets work only once approved (overlay `managedRepos`, or
   * the dashboard's stored approval list) — a repo newly granted to the App
   * waits in the gap. False (default) keeps "empty list ⇒ follow the App".
   * See src/managed-repos.ts.
   */
  requireRepoApproval: boolean;
  disabled: DisabledConfig;
  /**
   * Which crons participate, per layer (issue #180). Normalized here from the
   * `crons:` block; the legacy `disabled.crons` list is unioned into
   * {@link CronsConfig.disable} so both spellings mean the same thing. Read by
   * `src/cron/jobs.ts` (global on/off) and `src/cron/repo-crons.ts` (per-repo
   * fan-out). Always present — an empty pair is the "everything runs" default.
   */
  crons: CronsConfig;
  otel: OtelConfig;
  publicConfig: PublicConfigBundle;
  githubApp?: {
    appId: string;
    privateKeyPath: string;
    /**
     * LEGACY seed only. Installations are discovered from the App JWT and
     * resolved per repo OWNER (`engine/github/installations.ts`), because an App
     * installed on several accounts has one id per account and a token minted
     * against the wrong one is rejected. Kept because an existing deployment
     * still sets `GITHUB_APP_INSTALLATION_ID`: it is the last-resort answer when
     * the JWT lookup itself fails, so such a deployment degrades to exactly its
     * old single-installation behaviour rather than to none.
     */
    installationId?: string;
    /**
     * TEST-ONLY: the GitHub REST base URL every App-authenticated client talks
     * to. Never read from env or config files — only `startServer`'s
     * `testing.githubApiBaseUrl` sets it (the e2e harness's fake GitHub). Unset
     * → `api.github.com`.
     */
    baseUrl?: string;
  };
  /**
   * Fallback GitHub auth: a raw Personal Access Token, used ONLY when no GitHub
   * App is configured. Enables read-only GitHub in chat + CLI-driven read-only
   * workflows without the full App + webhook setup. Secret / env-only — never
   * surfaced by the public-config endpoint. A PAT is static (no per-run
   * downscoping), so a read-only fine-grained PAT is the safe default.
   */
  githubToken?: string;
  slack?: SlackConfig;
  /** Jira connector (issue #501) — present only when enabled with `JIRA_*` set. */
  jira?: JiraConfig;
  approval?: Record<string, boolean>;
  bootstrapLabel: string;
  /**
   * The HOLD label (`hold.label`, env `LASTLIGHT_HOLD_LABEL`) — a maintainer
   * applies it to an issue or PR to stop Last Light acting on that subject at
   * all. Read at the dispatch gate (`resolveDispatchDisposition`) and in the
   * router's issue path; see {@link HOLD_LABEL} for the packaged default and
   * why it is a live precondition rather than a stored record.
   *
   * Operator-only on purpose: it is not in `repoConfig.allowKeys`, because the
   * label is the affordance a repo's own maintainers already have — a repo that
   * could RENAME it could also rename it to something nobody applies.
   */
  holdLabel: string;
  exploreDefaultRepo?: string;
  publicUrl?: string;
  /**
   * `review.postsCheck`, flattened. Predates the `review:` block below and is
   * still what `src/server.ts` hands the dispatcher; kept as the same value read
   * two ways rather than a second source of truth.
   */
  reviewPostsCheck: boolean;
  /**
   * When `pr-review` runs, plus the draft/label rules (Phase 7 of the
   * dependency-PR-resilience plan). Repo-settable and add-only where it matters
   * — see `packages/shared/src/repo-config-schema.ts`.
   */
  review: ReviewConfig;
  /**
   * The label-driven autonomy pipeline — the OPERATOR's `autonomy:` block.
   * Operator-only on purpose (it is spend, exactly like `review.analysis`), so
   * unlike `review` there is no repo layer folded in anywhere: what is here is
   * what the dispatch gate enforces.
   */
  autonomy: AutonomyConfig;
  /**
   * The build/test gate budget (issue #385) — see {@link GateConfig}. The
   * OPERATOR's block; a run's effective, repo-clamped value is composed by
   * `effectiveGate` (below), at dispatch.
   */
  gate: GateConfig;
  /** The sandbox's default wall-clock budgets (issue #385), from `sandbox:`. */
  sandboxTimeouts: SandboxTimeoutsConfig;
  /**
   * `sandbox.modelGateway` (env `LASTLIGHT_MODEL_GATEWAY`, default true): on
   * docker, route every provider whose key is set through the model gateway.
   * `false` is the opt-out; boot warns about every key it leaves in reach of
   * the sandbox. Optional so a hand-built config (tests) needs none.
   */
  sandboxModelGateway?: boolean;
  /**
   * `sandbox.egress` — operator-only additions to the strict egress allowlist.
   * `allowHosts` is validated and normalised at load and installed into
   * `src/sandbox/egress-allowlist.ts`, which every backend reads.
   */
  sandboxEgress: {
    allowHosts: string[];
    /** DoH endpoint the docker open firewall resolves client SNIs through
     *  (`sandbox.egress.openResolverUrl` / `LASTLIGHT_EGRESS_DOH_URL`). */
    openResolverUrl: string;
  };
  /**
   * `sandbox.profiles` / `defaultProfile` / `repoProfiles` (issue #179): the
   * named sandbox images a run is resolved onto at dispatch
   * (`resolveSandboxProfile`). Optional so a hand-built config (tests) needs
   * none; `loadConfig` always sets it.
   */
  sandboxProfiles?: SandboxProfilesConfig;
  /**
   * The operator's `pi:` block (`lastlight-shared/pi-config`), laid over the
   * overlay's `pi/settings.json` and `pi/mcp.json`: `trustProject`, codemode,
   * tool search, pi settings, MCP servers, extensions and the per-workflow
   * overrides. Resolved per workflow and frozen at dispatch (`piConfig`).
   * Optional so a hand-built config (tests) needs none; `loadConfig` always
   * sets it.
   */
  pi?: PiConfig;
  /**
   * The overlay's pi extensions: name → absolute host path
   * (`<overlay>/pi/extensions/<name>.ts`, or the `<name>/` directory holding
   * `index.ts`). Staged into the workspace per turn.
   */
  piExtensionFiles?: Record<string, string>;
  /**
   * Retry/escalation budgets for the PR_FIX_SHAPED workflows (issue #251) and
   * the major-bump auto-merge policy (issue #252). Both blocks resolve through
   * all four layers (default → overlay → env → repo) and are clamped so a repo
   * can only ever be more conservative than the operator.
   */
  fix: FixConfig;
  dependencies: DependenciesConfig;
  /**
   * Rate limits on `answer` runs started by a newly-opened issue (anyone who
   * can open an issue can start one): runs per issue author per repo, and per
   * repo, in the last hour. 0 turns a limit off.
   */
  answerLimits: AnswerLimitsConfig;
  /**
   * The same caps on `issue-triage` runs anyone can start (an issue opened or
   * reopened, a reporter's re-triage comment). 0 turns a limit off.
   */
  triageLimits: AnswerLimitsConfig;
  /**
   * The same caps on `pr-review` runs of FORK pull requests (anyone who can
   * fork a public repo can open one and push to it): runs per PR author per
   * repo, and per repo, in the last hour. Same-repo PRs and explicit requests
   * are not counted. 0 turns a limit off.
   */
  reviewLimits: AnswerLimitsConfig;
  concurrency: { maxWorkflows: number; maxQueueWaitMs: number };
  /**
   * Sandbox-workspace reaping (issue #106). The harness owns cleanup of the
   * on-disk clones under `$STATE_DIR/sandboxes/<taskId>/`: `reapOnCompletion`
   * removes an ephemeral run's workspace on terminal success; the TTL sweep
   * (`enabled`, `sweepSchedule`) is the backstop for failed/crashed leftovers
   * and bounds the reusable per-PR cache via age (`retentionHours`) + an LRU
   * dir cap (`maxDirs`). Replaces the out-of-band host cron.
   */
  cleanup: { sandbox: SandboxCleanupConfig };
  /**
   * Reaction-derived eval signals (issue #255) — a 👍/👎 on something the bot
   * wrote, scored against the run that wrote it.
   *
   * Operator-only, deliberately: it governs API spend and telemetry export, and
   * a target repo has no business tuning either. It is absent from
   * `repoConfig.allowKeys`, and the repo-layer sanitizer drops unknown keys
   * anyway — so no clamp is needed for it to stay ours.
   */
  feedback: FeedbackConfig;
  /**
   * The weekly Slack repo digest (`crons/repo-digest.yaml`). Operator-only:
   * a repo chooses WHERE its digest goes (`notifications.slack.channel`), never
   * how far back it looks or whether it spends a model call.
   */
  digest: DigestConfig;
  /**
   * GitHub team-based per-repo dashboard visibility (issue #169). Operator-only
   * for the same reason as `feedback`: it governs API spend and who sees what,
   * neither of which a target repo has any business tuning.
   */
  teamVisibility: TeamVisibilityConfig;
  /**
   * Operator bounds on the per-repository config layer (issue #180) — what a
   * managed repo's committed `.lastlight/lastlight.yml` is allowed to override
   * for runs against that repo. Always normalized (never undefined) and inert
   * by default: it only starts mattering once a repo commits `.lastlight/`.
   */
  repoConfig: RepoConfigPolicy;
  /**
   * Outgoing webhook endpoints (`webhooks:`), operator-only: a top-level key,
   * not under `notifications`, because a repo's `.lastlight/` may set
   * `notifications`. Empty by default. See spec/03-integrations.md.
   */
  webhooks: WebhookEndpointConfig[];
  /**
   * Per-workflow options (`workflows.<name>:`, #435 Phase 6 decision 11),
   * operator-only. Each block is validated at boot against that workflow's
   * `options` schema (`validateWorkflowOptionBlocks`) and laid over its
   * `configLayer` at dispatch (`configOptionLayer`), so it is frozen into the
   * run's options like every other config. Empty by default.
   */
  workflows: Record<string, Record<string, unknown>>;
}

/**
 * Which crons a config layer opts in / out of (issue #180). Valid in
 * `config/default.yaml`, in an overlay's `config.yaml`, and in a managed repo's
 * `.lastlight/lastlight.yml` — the SAME block at every layer, read with a
 * layer-specific meaning:
 *
 *   operator (default + overlay)  disable → the cron is off globally
 *                                 enable  → a no-op re-affirmation of the default
 *   repo (`.lastlight/`)          disable → this repo drops out of that cron's fan-out
 *                                 enable  → this repo opts IN even when it's off globally
 *
 * A name listed in BOTH wins as `disable` at every layer — a cron that doesn't
 * run is always the safe reading of a contradictory config.
 *
 * "Off globally" now means "off by default", not "structurally removed": the
 * tick is still registered so a repo's opt-in can be resolved at fan-out time
 * (see `src/cron/jobs.ts`). An operator who wants a kill switch repos can NOT
 * override drops `crons` from `repoConfig.allowKeys` instead.
 */
export interface CronsConfig {
  /** Cron names turned ON at this layer. */
  enable: string[];
  /**
   * Cron names turned OFF at this layer. The legacy `disabled.crons` list is
   * unioned in here by the normaliser, so existing deployments keep working
   * unchanged and both spellings are read from one place.
   */
  disable: string[];
}

/**
 * The per-repo config layer's bounds, re-exported from `lastlight-shared` so
 * `src/config/config.js` stays the single import surface for the runtime config
 * shape — but with exactly ONE definition, in the leaf package. The CLI
 * validates a `.lastlight/` offline against the same type and constant and may
 * never gain an edge to core, so shared is the only place both can reach; a
 * structural copy here would be free to drift from the bounds actually enforced
 * at resolve time. {@link DEFAULT_REPO_CONFIG_ALLOW_KEYS} must also stay in step
 * with `repoConfig.allowKeys` in `config/default.yaml` (pinned by
 * `tests/config/repo-config-shared.test.ts`).
 */
export type { RepoConfigPolicy } from "lastlight-shared/repo-config-schema";
export { DEFAULT_REPO_CONFIG_ALLOW_KEYS } from "lastlight-shared/repo-config-schema";

/** The `kubernetes` sandbox backend's own config surface — namespace, image,
 *  and the PVC/security-context knobs later Plan-2 tasks wire into the
 *  adapter. Resolved by {@link resolveKubernetesConfig}, never read directly
 *  off `LastLightConfig` (kept off the `sandbox` field, which many call sites
 *  read as the plain `SandboxBackend` string). */
export interface KubernetesConfig {
  namespace: string;
  image: string;
  storageClassName: string;
  workspaceSize: string;
  runAsUser: number;
  /** Base URL the sandbox's skills initContainer fetches the bundle from
   *  (the harness Service, cross-namespace). */
  harnessEndpoint: string;
  /** The harness Pod's namespace — the `toEndpoints` egress selector. */
  harnessNamespace: string;
  /** The harness Pod's Cilium selector labels — the `toEndpoints` egress rule. */
  harnessPodLabels: Record<string, string>;
  /**
   * Image for the port-remap forwarder sidecar (`docs/plans/sandbox-services`).
   * OPERATOR config, not repo config — it is never subject to
   * `repoConfig.allowedImages`, because a repo does not choose it.
   */
  forwarderImage: string;
  /** Agent-container requests and limits (Kubernetes quantities). Init
   *  containers and service sidecars get the same limits. */
  resources: KubernetesResources;
}

/** A sandbox pod's resource requests and limits, as Kubernetes quantity
 *  strings. `limits.cpu` is optional: like the docker backend, no CPU cap by
 *  default. */
export interface KubernetesResources {
  requests: { cpu: string; memory: string; ephemeralStorage: string };
  limits: { cpu?: string; memory: string; ephemeralStorage: string };
}

export interface SandboxCleanupConfig {
  /** Master switch for the in-harness TTL/LRU sweep. */
  enabled: boolean;
  /** Reap an ephemeral run's workspace on terminal success. */
  reapOnCompletion: boolean;
  /** Cron schedule for the backstop sweep (default hourly). */
  sweepSchedule: string;
  /** Sweep removes non-live dirs older than this many hours. */
  retentionHours: number;
  /** LRU cap on dir count — bounds the reusable per-PR cache. */
  maxDirs: number;
}

/**
 * Feedback signals (issue #255).
 *
 * The two switches are separate because the two surfaces cost different things.
 * **Slack is free and live** — `reaction_added` is a real event, so `enabled`
 * turns on a webhook handler and nothing else. **GitHub has to be polled**:
 * GitHub delivers no webhook for reactions at all, so `github` opts into a cron
 * that batches reaction reads over the GraphQL API. That one is off by default
 * — an operator should switch it on knowingly and watch the numbers, even
 * though the bound below makes them small.
 *
 * The spend is a property of the DATA, not the schedule: we poll *anchors*
 * (individual bot comments a run produced), never issues, each anchor retires
 * after `windowDays`, and `maxAnchorsPerTick / 100` is the exact number of
 * GraphQL requests a tick can issue — each costing one rate-limit point.
 */
export interface FeedbackConfig {
  /** Master switch. Off means no anchors are registered and no signals recorded. */
  enabled: boolean;
  /** Opt into the GitHub reaction poller. Slack is unaffected by this. */
  github: boolean;
  /** Cron schedule for the GitHub poller. Ignored when `github` is false. */
  pollSchedule: string;
  /** How long after posting an anchor stays pollable. Reactions arrive in hours. */
  windowDays: number;
  /** Hard per-tick bound. 100 anchors = one GraphQL request = one rate-limit point. */
  maxAnchorsPerTick: number;
  /** Anchors are pruned past this; the signals themselves are kept forever. */
  retentionDays: number;
  /** Export each signal as an OTel span + metric (no-op when telemetry is off). */
  otel: boolean;
}

/**
 * GitHub team-based per-repo visibility in the admin dashboard (issue #169).
 *
 * **UI declutter, not access control.** Every list endpoint keeps returning
 * global data; this only tells the dashboard which repos to show a given person
 * by default. That is what makes the whole design safe to bound so aggressively
 * — every budget below, when blown, simply shows more than strictly necessary.
 *
 * **Off by default**, because it needs the GitHub App's org `Members: read`
 * permission, which existing installations have not consented to. Turning it on
 * without that consent is harmless (resolution errors → everyone sees
 * everything, as today) but pointless, so it must be asked for.
 */
export interface TeamVisibilityConfig {
  /** Master switch. Off ⇒ `/me/repos` always returns the fail-open sentinel. */
  enabled: boolean;
  /** How long a resolved (or failed) answer is reused before re-resolving. */
  ttlMinutes: number;
  /**
   * Cap on teams considered per login. Somebody in more teams than this fails
   * open rather than costing a page-per-team walk on every cache miss.
   */
  maxTeamsPerUser: number;
  /**
   * Cap on 100-repo pages fetched per team. A team granted more repos than this
   * is marked truncated, and its members fail open — a partial repo list would
   * HIDE repos they can really see, which is worse than not filtering.
   */
  maxPagesPerTeam: number;
  /** Absolute ceiling on GraphQL requests one resolution may issue. */
  maxRequestsPerResolve: number;
}

/**
 * One stage of the autonomy pipeline: the labels that start it, mark it
 * running, and record how it ended, plus the workflow and the gates it runs
 * behind. The shipped set has exactly one stage (`build`).
 */
export interface AutonomyStageConfig {
  /** The label a human (or the triage agent) applies to START the stage. */
  enter: string;
  /**
   * What the label becomes AT DISPATCH, before the run starts — which is what
   * stops a backstop sweep, or a re-delivered webhook, picking the same issue
   * up a second time.
   */
  running: string;
  on_success: string;
  on_failure: string;
  /** The workflow this stage dispatches (`build`). */
  workflow: string;
  /**
   * HITL approval gates for the stage's (autonomous) runs, laid over the run's
   * effective approval map: `true` turns a gate on, `false` turns it off, even
   * one the operator's `approval:` block asked for — so an operator can keep
   * plan approval on a human's `@bot build` and lift it for the pipeline. A
   * repo's `autonomy.gates` is applied after these. See `composeRunApproval`.
   * The names are the gates the `build` workflow declares.
   */
  gates: Record<string, boolean>;
  /**
   * What happens to the PR the stage opens. `none` parks it for a human;
   * `auto` enables GitHub auto-merge (CI and branch protection still gate it);
   * `auto-low-impact` is NOT IMPLEMENTED — there is no impact signal for a
   * feature PR today, so it is recorded and behaves as `none`.
   */
  on_merge: "none" | "auto" | "auto-low-impact";
}

/**
 * The pipeline's spend/concurrency bounds, enforced at the DISPATCH GATE —
 * before a run starts, never mid-flight — with every refusal recorded.
 */
export interface AutonomyBudgetConfig {
  maxConcurrentBuilds: number;
  maxBuildsPerRepoPerDay: number;
  /** Deployment-wide model spend per UTC day; `null` = no dollar cap. */
  dailyUsd: number | null;
  /** One repo's share of it; `null` = no dollar cap. */
  repoDailyUsd: number | null;
  /** Subscription usage windows as a dispatch input; `source: null` = off. */
  usage: UsageGateConfig;
}

/**
 * The `autonomy:` block. Ships INERT: `repos: []` means no issue label routes
 * anywhere, so a deployment that says nothing behaves exactly as it did before
 * the block existed.
 */
export interface AutonomyConfig {
  /** Exact `owner/repo` names — no globs; see {@link isAutonomousRepo}. */
  repos: string[];
  stages: Record<string, AutonomyStageConfig>;
  budget: AutonomyBudgetConfig;
}

let currentConfig: LastLightConfig | undefined;
let currentPublicConfig: PublicConfigBundle | undefined;

export function setRuntimeConfig(config: LastLightConfig): void {
  currentConfig = config;
  currentPublicConfig = config.publicConfig;
}

export function getRuntimeConfig(): LastLightConfig | undefined {
  return currentConfig;
}

export function resetRuntimeConfigForTests(): void {
  currentConfig = undefined;
  currentPublicConfig = undefined;
  autonomyReposOverride = null;
  resetOperatorAllowHosts();
  resetPiMcpHosts();
  resetClaudeCodeHosts();
}

export function getPublicConfig(): PublicConfigBundle {
  if (!currentPublicConfig) {
    loadConfig();
  }
  return currentPublicConfig!;
}

/**
 * The configured bot slug (no `[bot]` suffix), e.g. `last-light` or
 * `nearform-lastlight`. Returns the `last-light` default when config isn't
 * loaded yet (unit tests). Drives the router's `@mention` handle plus the
 * derived `botLogin` and git commit author.
 */
export function getBotName(): string {
  return currentConfig?.botName || "last-light";
}

/**
 * The bot's GitHub login, the author on its comments and reviews:
 * `<botName>[bot]`, or the `BOT_LOGIN` override. For code that reads the
 * runtime config rather than being handed `config.botLogin`.
 */
export function getBotLogin(): string {
  return currentConfig?.botLogin || `${getBotName()}[bot]`;
}

/**
 * The OPERATOR's `review:` block, with the packaged defaults when config isn't
 * loaded yet (unit tests).
 *
 * The router uses it for exactly one thing — dropping a `pr.labeled` whose
 * label is not `review.requestLabel` — because that is a hard ROUTER-level
 * ignore, not a mode decision: a label nobody configured is not an event about
 * us at all, and resolving a whole `PrState` to discover that would make
 * routine labelling cost a handful of GitHub calls per label per PR. Every
 * actual trigger-mode decision stays in `resolveReviewTrigger`, at the dispatch
 * gate, where the repo layer has been folded in.
 */
export function getReviewConfig(): ReviewConfig {
  return currentConfig?.review || defaultReviewConfig();
}

/**
 * The OPERATOR's `autonomy:` block, with the packaged defaults when config
 * isn't loaded yet.
 *
 * The router calls this on EVERY `issue.labeled` event, for the same reason it
 * calls {@link getReviewConfig} on a `pr.labeled`: deciding whether the label
 * is a pipeline stage at all is a hard ROUTER-level ignore, not a mode
 * decision. A label nobody configured is not an event about us, and resolving
 * an issue's state to discover that would make routine labelling cost GitHub
 * calls per label per issue. So this must never throw and must answer before
 * boot — the shipped answer (`repos: []`) ignores everything, which is the
 * direction a failure here has to fail.
 */
export function getAutonomyConfig(): AutonomyConfig {
  return currentConfig?.autonomy || defaultAutonomyConfig();
}

/**
 * The workflow a stage dispatches: the stage's own `workflow`, else `build`.
 *
 * One function, because the router, the board and the build dispatch gate
 * must agree on it — the gate counts runs of this workflow, so a disagreement
 * is a budget that counts the wrong runs. (The `routes.github.issue_labeled`
 * fallback it once read is retired with `routes:`, #435 Phase 6.)
 */
export function stageWorkflow(stage: AutonomyStageConfig): string {
  return stage.workflow || "build";
}

/**
 * Is `repo` ("owner/name") on the autonomy allow-list ({@link getAutonomyRepos}:
 * the dashboard's stored list, else YAML `autonomy.repos`)?
 *
 * One entry names one repo by design — no globs, no org prefixes. Enabling an
 * org by pattern is how a repo nobody reviewed acquires an agent, and a budget,
 * the moment somebody creates it; listing a repo has to be a decision per
 * repository. The name compares case-insensitively, as GitHub treats it (and
 * as `sameRepo` does for the managed list), so a YAML entry spelled `Acme/Widget`
 * builds the repo GitHub reports as `acme/widget`, and the dashboard's Builds
 * toggle shows what the gate does.
 */
export function isAutonomousRepo(repo: string): boolean {
  const lower = repo.toLowerCase();
  return getAutonomyRepos().some((r) => r.toLowerCase() === lower);
}

/**
 * The dashboard's stored autonomy list (Config → Managed repos), set by
 * `autonomy-repos.ts`; null = none stored, so YAML `autonomy.repos` applies.
 */
let autonomyReposOverride: string[] | null = null;

/** Set (or clear, with null) the stored autonomy list. Only `autonomy-repos.ts` calls this. */
export function setAutonomyReposOverride(repos: string[] | null): void {
  autonomyReposOverride = repos ? [...repos] : null;
}

/** The autonomy allow-list in effect: the stored list, else YAML `autonomy.repos`. A copy. */
export function getAutonomyRepos(): string[] {
  return [...(autonomyReposOverride ?? getAutonomyConfig().repos)];
}

// ── Packaged defaults, derived from config/default.yaml (issue #385) ─────────
//
// Every timeout default lives in `config/default.yaml` and NOWHERE else. The
// "never throw, always answer" pre-boot paths (unit tests, the evals harness,
// `operatorFix()`-style fallbacks) used to answer from TS literals that
// duplicated the file; they now answer from the file itself, normalised by the
// exact loader boot uses — so the packaged value and the booted value cannot
// drift, and removing a key from the file fails both paths with the same error.

let packagedFileConfigCache: NormalizedFileConfig | undefined;

/** `config/default.yaml` alone (no overlay, no env), normalised. Memoised. */
function packagedFileConfig(): NormalizedFileConfig {
  packagedFileConfigCache ??= normalizeFileConfig(readYamlFile(defaultConfigPath(), true)!);
  return packagedFileConfigCache;
}

/** The packaged `review:` block — complete, durations included — from `config/default.yaml`. */
export function defaultReviewConfig(): ReviewConfig {
  return structuredClone(packagedFileConfig().review);
}

/**
 * The packaged `autonomy:` block, from `config/default.yaml`. `structuredClone`
 * because the block is nested (stages, gates) and the cache is shared — a
 * caller that mutated a gate map would be editing every later reader's copy.
 */
export function defaultAutonomyConfig(): AutonomyConfig {
  return structuredClone(packagedFileConfig().autonomy);
}

let resolvingPackagedAutonomy = false;

/**
 * The packaged `autonomy:` values, used as the fallback when an overlay wrote
 * garbage where a stage map or a budget number should be.
 *
 * Re-entrancy guard: this is reached WHILE `config/default.yaml` is itself
 * being normalised the first time, when there is no packaged block to fall back
 * to yet. On that path it answers with the inert, fail-closed shape — no repos,
 * no stages, zero budget — rather than recursing forever. The shipped file is
 * well-formed, so every value in it normalises without a fallback and the guard
 * branch is never the answer anyone sees.
 */
function packagedAutonomy(): AutonomyConfig {
  if (resolvingPackagedAutonomy) {
    return {
      repos: [],
      stages: {},
      budget: {
        maxConcurrentBuilds: 0,
        maxBuildsPerRepoPerDay: 0,
        dailyUsd: 0,
        repoDailyUsd: 0,
        usage: { ...USAGE_DEFAULTS, windows: [...USAGE_DEFAULTS.windows] },
      },
    };
  }
  resolvingPackagedAutonomy = true;
  try {
    return packagedFileConfig().autonomy;
  } finally {
    resolvingPackagedAutonomy = false;
  }
}

/** The three legal `on_merge` values; anything else is coerced to `none`. */
function isAutonomyMerge(raw: unknown): raw is AutonomyStageConfig["on_merge"] {
  return raw === "none" || raw === "auto" || raw === "auto-low-impact";
}

/** A trimmed string, or `""` when the value is not a usable string at all. */
function autonomyLabel(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * The boolean leaves of a flat map, dropping everything else. A gate is an
 * approval decision, so a `"yes"` that is not literally `true`/`false` is not a
 * decision — it is dropped, and the run keeps whatever the workflow declared.
 */
function booleanMap(raw: unknown): Record<string, boolean> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === "boolean") out[k] = v;
  return out;
}

/**
 * The stage map. Lenient like every normaliser here — a non-object falls back
 * to the packaged stages rather than throwing, because the router reads this on
 * every `issue.labeled` event.
 *
 * A stage whose `enter` label is missing or empty is DROPPED: it can never
 * fire, and keeping it would leave a stage visible in the `/config` view that
 * is unreachable in fact, which is a silent trap.
 */
function normalizeAutonomyStages(raw: unknown): Record<string, AutonomyStageConfig> {
  if (!isPlainObject(raw)) return packagedAutonomy().stages;
  const out: Record<string, AutonomyStageConfig> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!isPlainObject(value)) continue;
    const enter = autonomyLabel(value.enter);
    if (!enter) continue;
    out[name] = {
      enter,
      running: autonomyLabel(value.running),
      on_success: autonomyLabel(value.on_success),
      on_failure: autonomyLabel(value.on_failure),
      workflow: autonomyLabel(value.workflow),
      gates: booleanMap(value.gates),
      // Coerced, not rejected: `none` is the only value that costs nothing, so
      // a typo parks the PR for a human instead of silently enabling a merge.
      on_merge: isAutonomyMerge(value.on_merge) ? value.on_merge : "none",
    };
  }
  return out;
}

/** `review.analysis.siteTop`: an integer 1–8, else the packaged default. */
function siteTopOrDefault(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 8 ? raw : fallback;
}

/**
 * The budget bounds. Every leaf is `nonNegativeNumber` + the packaged value:
 * `0` is a real setting ("refuse everything"), while a negative or non-numeric
 * value is not a budget at all and falls back rather than being clamped into
 * one somebody could mistake for their own.
 */
function normalizeAutonomyBudget(raw: unknown): AutonomyBudgetConfig {
  const b = isPlainObject(raw) ? raw : {};
  const packaged = () => packagedAutonomy().budget;
  return {
    maxConcurrentBuilds: nonNegativeNumber(b.maxConcurrentBuilds) ?? packaged().maxConcurrentBuilds,
    maxBuildsPerRepoPerDay: nonNegativeNumber(b.maxBuildsPerRepoPerDay) ?? packaged().maxBuildsPerRepoPerDay,
    // An explicit `null` is a choice ("no dollar cap", e.g. a flat-rate
    // subscription paced by `usage` instead); a negative or non-number is not
    // a budget and falls back, as above.
    dailyUsd: b.dailyUsd === null ? null : (nonNegativeNumber(b.dailyUsd) ?? packaged().dailyUsd),
    repoDailyUsd: b.repoDailyUsd === null ? null : (nonNegativeNumber(b.repoDailyUsd) ?? packaged().repoDailyUsd),
    usage: normalizeUsageGate(b.usage),
  };
}

/** The usage gate's packaged values: off until a source is configured. */
const USAGE_DEFAULTS: UsageGateConfig = {
  source: null,
  maxPercent: 80,
  windows: ["five_hour", "weekly"],
  staleAfterSeconds: 600,
  onUnavailable: "allow",
  enabled: true,
};

/**
 * `autonomy.budget.usage`. Lenient like the rest of the block: a malformed
 * leaf falls back to its default and never throws. A malformed `source` leaves
 * the gate off (and says so), since there is nothing it could read.
 */
function normalizeUsageGate(raw: unknown): UsageGateConfig {
  const u = isPlainObject(raw) ? raw : {};
  let source: UsageGateConfig["source"] = null;
  if (u.source !== undefined && u.source !== null) {
    const s = u.source;
    if (isPlainObject(s) && typeof s.file === "string" && s.file.trim()) {
      source = { file: s.file.trim() };
    } else if (
      isPlainObject(s) &&
      Array.isArray(s.command) &&
      s.command.length > 0 &&
      s.command.every((a) => typeof a === "string" && a.length > 0)
    ) {
      source = { command: [...(s.command as string[])] };
    } else {
      log.warn("autonomy.budget.usage.source must be { file: <path> } or { command: [argv...] }; usage gate off");
    }
  }
  const maxPercent =
    typeof u.maxPercent === "number" && Number.isFinite(u.maxPercent) && u.maxPercent >= 1 && u.maxPercent <= 100
      ? u.maxPercent
      : USAGE_DEFAULTS.maxPercent;
  const listed = nonEmptyStringList(u.windows);
  // An empty list would make the gate silently never hold; fall back instead.
  const windows = listed && listed.length > 0 ? listed : [...USAGE_DEFAULTS.windows];
  const staleAfterSeconds =
    typeof u.staleAfterSeconds === "number" && Number.isFinite(u.staleAfterSeconds) && u.staleAfterSeconds > 0
      ? u.staleAfterSeconds
      : USAGE_DEFAULTS.staleAfterSeconds;
  const onUnavailable = u.onUnavailable === "hold" ? "hold" : "allow";
  const enabled = u.enabled !== false;
  return { source, maxPercent, windows, staleAfterSeconds, onUnavailable, enabled };
}

/** The packaged `gate:` block, from `config/default.yaml`. */
export function defaultGateConfig(): GateConfig {
  return { ...packagedFileConfig().gate };
}

/** The packaged sandbox timeouts, from `config/default.yaml`. */
export function defaultSandboxTimeouts(): SandboxTimeoutsConfig {
  return { ...packagedFileConfig().sandboxTimeouts };
}

/** The operator's sandbox profiles (issue #179) — boot config, else none. */
export function getSandboxProfiles(): SandboxProfilesConfig {
  return getRuntimeConfig()?.sandboxProfiles ?? emptySandboxProfiles();
}

/** The operator's `pi:` block; the shipped default (nothing trusted, nothing configured) when unset. */
export function getPiConfig(): PiConfig {
  return getRuntimeConfig()?.pi ?? defaultPiConfig();
}

/** The host path of the overlay's pi extension `name`, or undefined when the overlay ships none by that name. */
export function getPiExtensionFile(name: string): string | undefined {
  return getRuntimeConfig()?.piExtensionFiles?.[name];
}

/** The operator's `gate:` block — boot config, else the packaged one. */
export function getGateConfig(): GateConfig {
  return currentConfig?.gate ?? defaultGateConfig();
}

/**
 * A run's EFFECTIVE gate block: the repo layer's `gate:` leaves (already
 * sanitised, see `sanitizeGate` in lastlight-shared) over the operator's, with
 * `timeoutSeconds` clamped — again, as a belt — to the operator's
 * `maxTimeoutSeconds`. `maxTimeoutSeconds` / `phaseTimeoutSeconds` are
 * operator-only and always the operator's. No repo layer ⇒ the operator block.
 */
export function effectiveGate(repoGate?: Partial<GateConfig>, operator: GateConfig = getGateConfig()): GateConfig {
  const requested = repoGate?.timeoutSeconds ?? operator.timeoutSeconds;
  // Rounded UP to whole seconds here, once, because every consumer needs an
  // integer: the `guardrails_gate` bash template renders `{{gate.timeoutSeconds}}`
  // straight into `timeout N` behind a digits-only guard, and a fractional value
  // (`900.5`, which config load accepts) would otherwise read as "not set".
  // Same round-up rule as `resolveTemplatedNumber` and the `--gate-timeout` flag.
  return {
    timeoutSeconds: Math.ceil(Math.min(requested, operator.maxTimeoutSeconds)),
    maxTimeoutSeconds: Math.ceil(operator.maxTimeoutSeconds),
    phaseTimeoutSeconds: Math.ceil(operator.phaseTimeoutSeconds),
  };
}

/** The operator's sandbox timeouts — boot config, else the packaged ones. */
export function getSandboxTimeouts(): SandboxTimeoutsConfig {
  return currentConfig?.sandboxTimeouts ?? defaultSandboxTimeouts();
}

/**
 * A complete {@link ReviewConfig} from a duration-free {@link ReviewPolicy}
 * (what the repo-layer merge yields) plus the operator's durations — all of
 * which are operator-only, so the operator's block is their only source.
 */
export function withReviewDurations(policy: ReviewPolicy, operator: ReviewConfig): ReviewConfig {
  return {
    ...policy,
    triage: { ...policy.triage, timeoutSeconds: operator.triage.timeoutSeconds },
    analysis: {
      ...policy.analysis,
      prepareTimeoutSeconds: operator.analysis.prepareTimeoutSeconds,
      coverageTimeoutSeconds: operator.analysis.coverageTimeoutSeconds,
      factsTimeoutSeconds: operator.analysis.factsTimeoutSeconds,
      seedTimeoutSeconds: operator.analysis.seedTimeoutSeconds,
      reconcileTimeoutSeconds: operator.analysis.reconcileTimeoutSeconds,
      falsifyTimeoutSeconds: operator.analysis.falsifyTimeoutSeconds,
      surveyUnitsTimeoutSeconds: operator.analysis.surveyUnitsTimeoutSeconds,
    },
  };
}

/**
 * The deprecated `fix.gateTimeoutSeconds` alias (issue #385), applied to ONE
 * layer in place before the merge. An overlay that still sets it and does not
 * set `gate.timeoutSeconds` has it mapped across (so provenance attributes the
 * value to the overlay); either way the old key is removed from the layer and
 * the operator is told once.
 */
function applyDeprecatedGateAlias(layer: Record<string, unknown> | null, label: string): void {
  if (!layer || !isPlainObject(layer.fix) || !("gateTimeoutSeconds" in layer.fix)) return;
  const fixNode = layer.fix;
  const legacy = fixNode.gateTimeoutSeconds;
  delete fixNode.gateTimeoutSeconds;
  const gateNode = isPlainObject(layer.gate) ? layer.gate : undefined;
  if (gateNode && gateNode.timeoutSeconds !== undefined) {
    log.warn("fix.gateTimeoutSeconds is deprecated and ignored — gate.timeoutSeconds is also set", {
      layer: label,
      ignored: legacy,
      gateTimeoutSeconds: gateNode.timeoutSeconds,
    });
    return;
  }
  layer.gate = { ...(gateNode ?? {}), timeoutSeconds: legacy };
  log.warn("fix.gateTimeoutSeconds is deprecated — mapped to gate.timeoutSeconds; rename it", {
    layer: label,
    gateTimeoutSeconds: legacy,
  });
}

/**
 * `durable.enabled`, the switch the durable runtime sat behind until the
 * cut-over (#435 Phase 3). It is now the only engine, so the key means
 * nothing; an overlay that still sets it is told once and loads. Dropped per
 * layer, before the merge, like the aliases above.
 */
/**
 * `routes:` is retired (#435 Phase 6): each workflow declares the events and
 * requests it reacts to in its own `on:`. Refused rather than ignored, because
 * an overlay that remapped an event would otherwise boot and quietly send it
 * to the built-in workflow instead.
 */
function refuseRetiredRoutes(layer: Record<string, unknown> | null, overlayDir: string | undefined): void {
  if (!layer || !("routes" in layer)) return;
  const path = overlayDir ? join(overlayDir, "config.yaml") : "config.yaml";
  throw new Error(
    "config.yaml: `routes:` is no longer supported (#435 Phase 6). Each workflow declares the events and requests " +
      "it reacts to in its own `on:` triggers. To send an event to a different workflow, fork the workflow that " +
      "should handle it (`lastlight fork <workflow>`) and edit its `on:`. " +
      `Remove \`routes:\` from ${path}.`,
  );
}

function dropRetiredDurableSwitch(layer: Record<string, unknown> | null, label: string): void {
  const durable = layer && isPlainObject(layer.durable) ? layer.durable : undefined;
  if (!durable || !("enabled" in durable)) return;
  const was = durable.enabled;
  delete durable.enabled;
  log.warn("durable.enabled is retired and ignored: the durable workflow engine is the only engine; remove the key", {
    layer: label,
    was,
  });
}

/**
 * `review.analysis.surveyConcurrency`, the old name of `siteConcurrency`
 * (it bounded the agent survey fan-out, removed with it), applied to ONE layer
 * in place before the merge — as {@link applyDeprecatedGateAlias} does, and for
 * the same reason: `default.yaml` carries the new name, so an alias resolved
 * after the merge would always lose to the packaged value.
 */
function applySiteConcurrencyAlias(layer: Record<string, unknown> | null, label: string): void {
  const review = layer && isPlainObject(layer.review) ? layer.review : undefined;
  const analysis = review && isPlainObject(review.analysis) ? review.analysis : undefined;
  if (!analysis || !("surveyConcurrency" in analysis)) return;
  const legacy = analysis.surveyConcurrency;
  delete analysis.surveyConcurrency;
  if (analysis.siteConcurrency !== undefined) return;
  analysis.siteConcurrency = legacy;
  log.warn("review.analysis.surveyConcurrency is deprecated — mapped to siteConcurrency; rename it", {
    layer: label,
    siteConcurrency: legacy,
  });
}

/**
 * The configured HOLD label, with the packaged default when config isn't loaded
 * yet (unit tests) — see {@link LastLightConfig.holdLabel} and {@link HOLD_LABEL}.
 *
 * Read in exactly two places, both of which are choke points rather than
 * policies: `resolveDispatchDisposition` (every PR-scoped route) and the
 * router's subject-level ignore (every other workflow, PRs and issues alike).
 * Nothing else may branch on it — a hold that some routes honour and others do
 * not is worse than no hold at all.
 */
/**
 * The OPERATOR's `dependencies.botLogins` — the PR authors whose PRs count as
 * dependency-update PRs — with the shipped list when config isn't loaded yet.
 * Operator-only: a repo's `.lastlight/` layer cannot set it, so this is the
 * whole answer for every repo.
 */
/** `answerLimits` (see {@link LastLightConfig.answerLimits}). */
export interface AnswerLimitsConfig {
  perAuthorPerHour: number;
  perRepoPerHour: number;
}

export const DEFAULT_ANSWER_LIMITS: AnswerLimitsConfig = { perAuthorPerHour: 3, perRepoPerHour: 20 };

export function getAnswerLimits(): AnswerLimitsConfig {
  return currentConfig?.answerLimits ?? DEFAULT_ANSWER_LIMITS;
}

export const DEFAULT_TRIAGE_LIMITS: AnswerLimitsConfig = { perAuthorPerHour: 5, perRepoPerHour: 30 };

/** `triageLimits` (see {@link LastLightConfig.triageLimits}). */
export function getTriageLimits(): AnswerLimitsConfig {
  return currentConfig?.triageLimits ?? DEFAULT_TRIAGE_LIMITS;
}

export const DEFAULT_REVIEW_LIMITS: AnswerLimitsConfig = { perAuthorPerHour: 10, perRepoPerHour: 60 };

/** `reviewLimits` (see {@link LastLightConfig.reviewLimits}). */
export function getReviewLimits(): AnswerLimitsConfig {
  return currentConfig?.reviewLimits ?? DEFAULT_REVIEW_LIMITS;
}

export function getDependencyBotLogins(): readonly string[] {
  return currentConfig?.dependencies?.botLogins ?? DEFAULT_DEPENDENCY_BOT_LOGINS;
}

export function getHoldLabel(): string {
  return currentConfig?.holdLabel || HOLD_LABEL;
}

const DEFAULT_MODEL = "anthropic/claude-sonnet-5-5";

function defaultConfigPath(): string {
  const cwdPath = resolve("config/default.yaml");
  if (existsSync(cwdPath)) return cwdPath;
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "../../config/default.yaml");
}

function readYamlFile(path: string, required: boolean): Record<string, unknown> | null {
  if (!existsSync(path)) {
    if (required) throw new Error(`Config file not found: ${path}`);
    return null;
  }
  try {
    const parsed = parseYaml(readFileSync(path, "utf-8"));
    if (!isPlainObject(parsed)) throw new Error("top-level config must be a mapping");
    return parsed as Record<string, unknown>;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid config file ${path}: ${msg}`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clonePublic(obj: Record<string, unknown> | null): Record<string, unknown> | null {
  return obj ? JSON.parse(JSON.stringify(obj)) as Record<string, unknown> : null;
}

/**
 * Keys whose name looks secret-bearing. Real secrets are env-only and never
 * read from YAML, so the public config bundle should never legitimately
 * contain these — but an operator could paste one into config.yaml by mistake.
 * Redact defensively so the dashboard /config view can't echo it back.
 *
 * SINGLE SOURCE — do not copy this rule. It guards every surface that echoes
 * YAML back to the dashboard: the global bundle here, and the admin routes'
 * `GET /config` + `GET /repos/:owner/:repo/config` (the latter echoes a repo's
 * UNTRUSTED, pre-validation `.lastlight/lastlight.yml`, so it is the one place a
 * pasted credential could round-trip out). A second copy that fell behind this
 * one would be a leak, not a style problem, so both are exported and imported
 * rather than mirrored by hand.
 */
export const SENSITIVE_KEY_RE =
  /secret|token|password|passwd|credential|private[-_]?key|signing[-_]?key|api[-_]?key|key[-_]?path|\bpem\b/i;
/**
 * A WHOLE key that names a count of tokens (`maxTokens`, `max_tokens`,
 * `maxOutputTokens`, `contextTokens`). `SENSITIVE_KEY_RE` matches it for the
 * `token` in it, but its value is a number the operator tunes and needs to read
 * back, so `redactPublic` shows it — when, and only when, the value IS a finite
 * number. Anchored at both ends, so `adminToken` or `maxTokensSecret` never
 * qualifies, and the value check keeps a credential pasted under a count key
 * (repo YAML is redacted before validation) masked.
 */
export const TOKEN_COUNT_KEY_RE =
  /^(?:max|min|max[-_]?output|output|input|context|reasoning|thinking)[-_]?tokens$/i;
// `url` deliberately does NOT match — `database.url` is masked by VALUE below
// instead, so `file:/app/data/lastlight.db` stays legible in the provenance
// view while `postgres://user:pass@host/db` does not. A key rule could not
// tell those apart without also blanking `publicUrl`, `avatarUrl` and friends.

/**
 * `autonomy.budget.usage.source` reduced to its kind (`"file"` / `"command"`):
 * a path or an argv may name a credential, and `GET /usage` shows only the kind.
 */
function withUsageSourceKind(autonomy: Record<string, unknown>): Record<string, unknown> {
  const budget = autonomy.budget;
  if (!isPlainObject(budget) || !isPlainObject(budget.usage) || !isPlainObject(budget.usage.source)) return autonomy;
  const source = budget.usage.source;
  const kind = "command" in source ? "command" : "file" in source ? "file" : "[redacted]";
  return { ...autonomy, budget: { ...budget, usage: { ...budget.usage, source: kind } } };
}

/**
 * `pi.mcp.servers.*` with every `env` / `headers` value and `oauth.clientSecret`
 * masked. They should hold `${VAR}` references, but a pasted literal token
 * would otherwise show: `Authorization` / `DOCS_KEY` are not names
 * {@link SENSITIVE_KEY_RE} can be relied on to catch.
 */
function withPiMcpSecretsMasked(pi: Record<string, unknown>): Record<string, unknown> {
  const mcp = pi.mcp;
  if (!isPlainObject(mcp) || !isPlainObject(mcp.servers)) return pi;
  const maskAll = (m: unknown) =>
    isPlainObject(m) ? Object.fromEntries(Object.keys(m).map((k) => [k, "[redacted]"])) : m;
  const servers: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(mcp.servers)) {
    if (!isPlainObject(server)) {
      servers[name] = server;
      continue;
    }
    const out: Record<string, unknown> = { ...server };
    if ("env" in out) out.env = maskAll(out.env);
    if ("headers" in out) out.headers = maskAll(out.headers);
    if (isPlainObject(out.oauth) && "clientSecret" in out.oauth) out.oauth = { ...out.oauth, clientSecret: "[redacted]" };
    servers[name] = out;
  }
  return { ...pi, mcp: { ...mcp, servers } };
}

/**
 * Recursively redact secret-looking keys from a public (non-secret) config tree.
 * Exported alongside {@link SENSITIVE_KEY_RE} for the admin routes — same rule,
 * same walk, one definition.
 *
 * Two rules, and the second is why this is not purely key-driven: **any string
 * that is a `postgres://` URL is masked wherever it appears**. Credentials live
 * in its userinfo, the config slot holding it is called `url`, and a leaf-value
 * rule cannot be defeated by someone nesting or renaming the slot later.
 */
export function redactPublic<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactPublic(v)) as unknown as T;
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const tokenCount = TOKEN_COUNT_KEY_RE.test(k) && typeof v === "number" && Number.isFinite(v);
      if (k === "webhooks" && Array.isArray(v)) {
        // An endpoint URL may carry a token in its query string; show it without.
        out[k] = v.map((e) =>
          isPlainObject(e) && typeof e.url === "string" ? redactPublic({ ...e, url: displayWebhookUrl(e.url) }) : redactPublic(e),
        );
        continue;
      }
      if (k === "autonomy" && isPlainObject(v)) {
        out[k] = redactPublic(withUsageSourceKind(v));
        continue;
      }
      if (k === "pi" && isPlainObject(v)) {
        out[k] = redactPublic(withPiMcpSecretsMasked(v));
        continue;
      }
      out[k] = SENSITIVE_KEY_RE.test(k) && !tokenCount ? "[redacted]" : redactPublic(v);
    }
    return out as unknown as T;
  }
  if (typeof value === "string" && isPostgresUrl(value)) return redactDbUrl(value) as unknown as T;
  return value;
}

export interface LoadConfigOptions {
  /**
   * `false` = validate the config without the deployment's secrets (the
   * overlay's PR CI: `lastlight-workflows check --no-secrets`). A secret the
   * config itself requires (e.g. `JIRA_*` once `jira.enabled`) is then
   * stood in by a placeholder instead of failing the load; every structural
   * check still runs. Only `secretEnv` inside `loadConfig` reads it,
   * so it can never loosen anything else. Default `true` (boot, deploy).
   */
  requireSecrets?: boolean;
}

/**
 * Load configuration from config/default.yaml, optional LASTLIGHT_OVERLAY_DIR/config.yaml,
 * then legacy environment variables. Secrets remain env-only.
 */
export function loadConfig(opts: LoadConfigOptions = {}): LastLightConfig {
  loadDotEnv(resolve(".env"));
  // THE seam for a secret the config requires: the env value, or (only when
  // secrets are not required) a placeholder that satisfies presence checks.
  const secretEnv = (name: string): string | undefined =>
    process.env[name] ?? (opts.requireSecrets === false ? `<${name}: not checked without secrets>` : undefined);

  const builtInConfigPath = defaultConfigPath();
  const builtInRoot = resolve(dirname(builtInConfigPath), "..");
  const defaultRaw = readYamlFile(builtInConfigPath, true)!;
  const overlayDirRaw = process.env.LASTLIGHT_OVERLAY_DIR?.trim();
  const overlayDir = overlayDirRaw ? resolve(overlayDirRaw) : undefined;
  let overlayRaw: Record<string, unknown> | null = null;
  if (overlayDir) {
    if (!existsSync(overlayDir) || !statSync(overlayDir).isDirectory()) {
      throw new Error(
        `LASTLIGHT_OVERLAY_DIR overlay directory does not exist or is not a directory: ${overlayDir}. ` +
          `Create or clone your deployment overlay there (e.g. the instance/ folder), or unset LASTLIGHT_OVERLAY_DIR.`,
      );
    }
    // Fast-exit on an unpopulated overlay. The common docker footgun is a bind
    // mount auto-creating an empty instance/ when the operator forgot to clone
    // or populate it — better to fail loudly at startup than silently boot a
    // no-op instance with no managed repos and no secrets.
    const OVERLAY_MARKERS = ["config.yaml", "secrets", "workflows", "skills", "agent-context"];
    if (!OVERLAY_MARKERS.some((m) => existsSync(join(overlayDir, m)))) {
      throw new Error(
        `LASTLIGHT_OVERLAY_DIR is set to ${overlayDir} but the overlay is empty — ` +
          `expected at least one of: ${OVERLAY_MARKERS.join(", ")}. ` +
          `Clone or create your deployment overlay (instance/), or unset LASTLIGHT_OVERLAY_DIR.`,
      );
    }
    overlayRaw = readYamlFile(join(overlayDir, "config.yaml"), false);
  }
  // The overlay's `pi/` files (operator-only; never a repo asset layer): the
  // bases `pi.settings` / `pi.mcp.servers` are laid over, and the extensions
  // `pi.extensions` may name.
  const piOverlay = readPiOverlayFiles(overlayDir);
  refuseRetiredRoutes(overlayRaw, overlayDir);
  applyDeprecatedGateAlias(overlayRaw, "overlay");
  applySiteConcurrencyAlias(overlayRaw, "overlay");
  dropRetiredDurableSwitch(overlayRaw, "overlay");

  // Build the env layer once: a partial config tree in the same shape as the
  // YAML layers. This is the single place that maps env vars onto config paths
  // (LASTLIGHT_MODELS → models.*, legacy OPENCODE_* aliases, …). Once built,
  // one uniform precedence pass (env > overlay > default) produces the merged
  // tree and its provenance — no field re-parses an env var after the merge.
  const envLayer = buildEnvConfigLayer(process.env);
  const { value: mergedRaw, sources: mergedSources } = resolveConfigLayers({
    default: defaultRaw,
    overlay: overlayRaw,
    env: envLayer,
  });
  const fileCfg = normalizeFileConfig(mergedRaw, piOverlay.files);
  assertReviewAnalysisSupported(fileCfg.review.analysis.enabled, fileCfg.sandbox.backend);

  const stateDir = resolve(stringEnv("STATE_DIR", "./data"));
  const models = fileCfg.models;
  const model = models.default;

  // Resolve the provider registry ONCE, here, and install it process-wide
  // (issue #373). Everything downstream — the cheap `llm.ts` helper, the sandbox
  // egress allowlist, the env keys forwarded into the sandbox — reads the
  // resolved registry rather than the shipped constants, so a deployment can
  // point any provider at its own gateway. Throws on a malformed override:
  // booting anyway would quietly send the traffic to the vendor instead.
  //
  // On docker the model gateway is the default for every provider whose key is
  // set (`withDefaultSandboxGateway`): no provider key enters a sandbox's
  // environment unless the operator opts out, which is warned about below.
  const gatewayDefault = withDefaultSandboxGateway(fileCfg.providers, {
    backend: fileCfg.sandbox.backend,
    env: process.env,
    enabled: fileCfg.sandbox.modelGateway,
  });
  const registry = installProviderOverrides(gatewayDefault.overrides, {
    allowInsecure: parseBool(process.env.LASTLIGHT_ALLOW_INSECURE_PROVIDER_URLS),
  });
  if (gatewayDefault.direct.length > 0 && opts.requireSecrets !== false) {
    log.warn(
      "Provider keys outside the model gateway: on docker each is handed to the agent process of every turn on that " +
        "provider, where it is readable by the model's shell and anything it runs",
      {
        providers: gatewayDefault.direct,
        modelGateway: fileCfg.sandbox.modelGateway,
        fix: fileCfg.sandbox.modelGateway
          ? "remove `sandboxGateway: false` from these providers, or move them to an https endpoint in a dialect the gateway forwards"
          : "remove `sandbox.modelGateway: false` (LASTLIGHT_MODEL_GATEWAY)",
      },
    );
  }
  // Every model credential this deployment holds is masked in logs and
  // transcripts from boot, not only once a run first uses it.
  registerSecretsFromEnv(process.env, [
    ...registry.envKeys,
    ...OAUTH_PROVIDERS.flatMap((p) => (p.sandboxEnvVar ? [p.sandboxEnvVar] : [])),
    "TAVILY_API_KEY",
    "BRAVE_SEARCH_API_KEY",
    "EXA_API_KEY",
    // The S3 BlobStore's credentials (env-only by design; see s3-blob-store.ts).
    ...Object.values(S3_CREDENTIAL_ENV),
  ]);
  // Operator-added egress hosts (`sandbox.egress.allowHosts`), installed once
  // here like the provider registry above, so `defaultAllowlist()` — and with
  // it every sandbox backend — includes them.
  setOperatorAllowHosts(fileCfg.sandboxEgress.allowHosts);
  // The open firewall's DoH resolver, installed the same way: both guard
  // writers (the harness at boot, compose's egress-init) render it from here.
  setEgressOpenResolverUrl(fileCfg.sandboxEgress.openResolverUrl);
  // The MCP servers' hosts join the allowlist the same way — globally, since
  // the docker firewall is generated at boot — and every `${VAR}` they
  // reference is masked from boot, like a provider key.
  setPiMcpHosts(piMcpEgressHosts(fileCfg.pi, fileCfg.sandbox.backend));
  // The claude-code runtime calls the Anthropic API directly with its own
  // token, so that host stays on the strict list when the runtime is set up,
  // even with the anthropic provider behind the gateway.
  setClaudeCodeHosts(process.env[fileCfg.claudeCode.tokenEnv] ? [CLAUDE_CODE_API_HOST] : []);
  registerSecretsFromEnv(process.env, piEnvVarNames(fileCfg.pi));
  const unsetPiVars = unsetPiEnvVars(fileCfg.pi, process.env);
  if (unsetPiVars.length > 0 && opts.requireSecrets !== false) {
    log.warn("pi.mcp references env vars that are not set; the servers using them will fail to connect", {
      vars: unsetPiVars,
    });
  }
  const unlisted = unlistedPiServers(fileCfg.pi);
  if (unlisted.length > 0) {
    log.warn(
      "pi.mcp servers that no workflow lists reach no agent turn: MCP servers are opt-in per workflow " +
        "(pi.workflows.<name>.mcp.servers)",
      { servers: unlisted },
    );
  }
  const stdioWithSecrets = stdioServersGivenSecrets(fileCfg.pi, fileCfg.sandbox.backend);
  if (stdioWithSecrets.length > 0) {
    log.warn(
      "pi.mcp stdio servers are given secrets the agent can read: a stdio server runs in the sandbox as the agent's own user, " +
        "so its env is readable by the model's shell. Prefer an http server (header token or OAuth) for a credential that matters.",
      { servers: stdioWithSecrets, backend: fileCfg.sandbox.backend },
    );
  }
  const variants = fileCfg.variants;
  const sandbox = fileCfg.sandbox.backend;
  assertSandboxGatewaySupported(fileCfg.providers, sandbox);
  const maxTurns = fileCfg.sandbox.maxTurns;
  const buildAssets = fileCfg.buildAssets;
  const buildAssetsDir = resolve(
    stringEnv("BUILD_ASSETS_DIR", join(stateDir, "build-assets")),
  );

  // Two documented exceptions to plain key-by-key precedence, preserved for
  // backward compatibility (and kept out of the generic env layer so the file
  // layers survive):
  //  - approval: APPROVAL_GATES replaces the file map wholesale (not a merge).
  //  - otel.collectorHosts: env hosts are unioned with file hosts (not replaced),
  //    so an OTEL endpoint env var adds to, rather than drops, overlay hosts.
  const approval = process.env.APPROVAL_GATES !== undefined
    ? parseApprovalGates()
    : fileCfg.approval;
  const envCollectorHosts = [
    ...parseCollectorHosts(process.env.LASTLIGHT_OTEL_COLLECTOR_HOSTS, "LASTLIGHT_OTEL_COLLECTOR_HOSTS"),
    ...parseOtelCollectorHostsFromEnv(process.env),
  ];
  const otel: OtelConfig = {
    ...fileCfg.otel,
    collectorHosts: Array.from(new Set([...fileCfg.otel.collectorHosts, ...envCollectorHosts])),
  };

  // Derive the merged public surface from the single resolution, folding the
  // two exceptions above back in so it reflects effective values. The
  // provenance tree is patched to attribute env-driven exceptions to env.
  const mergedPublic: Record<string, unknown> = { ...mergedRaw, approval, otel };
  if (process.env.APPROVAL_GATES !== undefined) {
    (mergedSources as Record<string, unknown>).approval = "env";
  }
  if (envCollectorHosts.length) {
    const otelSources = isPlainObject(mergedSources.otel)
      ? (mergedSources.otel as Record<string, unknown>)
      : ((mergedSources as Record<string, unknown>).otel = {});
    otelSources.collectorHosts = "env";
  }

  const githubApp = process.env.GITHUB_APP_ID
    ? {
        appId: process.env.GITHUB_APP_ID,
        privateKeyPath: requireEnv("GITHUB_APP_PRIVATE_KEY_PATH"),
        // Optional — see the type. Discovery is the real mechanism.
        installationId: process.env.GITHUB_APP_INSTALLATION_ID || undefined,
      }
    : undefined;

  // PAT fallback: only when no App is configured. App always wins.
  const githubToken = !githubApp && process.env.GITHUB_TOKEN
    ? process.env.GITHUB_TOKEN
    : undefined;

  const slack = process.env.SLACK_BOT_TOKEN
    ? ((): SlackConfig => {
        // Mode resolution: an explicit SLACK_MODE always wins. Otherwise
        // auto-detect — prefer webhook (the reliable path) the moment a signing
        // secret is configured, else fall back to socket. This keeps a plain
        // SLACK_APP_TOKEN deployment on Socket Mode until the operator opts into
        // webhooks by adding SLACK_SIGNING_SECRET, so simply shipping this code
        // never breaks an existing Socket-Mode instance.
        const explicit = (process.env.SLACK_MODE || "").trim().toLowerCase();
        const mode: SlackMode =
          explicit === "socket" ? "socket"
          : explicit === "webhook" ? "webhook"
          : process.env.SLACK_SIGNING_SECRET ? "webhook" : "socket";
        if (mode === "webhook" && !process.env.SLACK_SIGNING_SECRET) {
          throw new Error("SLACK_MODE=webhook requires SLACK_SIGNING_SECRET");
        }
        if (mode === "socket" && !process.env.SLACK_APP_TOKEN) {
          throw new Error("SLACK_MODE=socket requires SLACK_APP_TOKEN (or set SLACK_SIGNING_SECRET to use webhook mode)");
        }
        return {
          botToken: process.env.SLACK_BOT_TOKEN!,
          mode,
          appToken: process.env.SLACK_APP_TOKEN || undefined,
          signingSecret: process.env.SLACK_SIGNING_SECRET || undefined,
          allowedUsers: (process.env.SLACK_ALLOWED_USERS || "").split(",").filter(Boolean),
          deliveryChannel: process.env.SLACK_DELIVERY_CHANNEL || process.env.SLACK_HOME_CHANNEL || undefined,
          // The one Slack key that is NOT a credential, so it comes from the
          // layered YAML rather than env — see `SlackConfig.repoChannels`.
          repoChannels: fileCfg.slack.repoChannels,
          allowedRepoChannels: fileCfg.slack.allowedRepoChannels,
        };
      })()
    : undefined;

  // Jira connector (issue #501). Built only when the YAML opts in; then the
  // credentials are required, so a missing one fails the boot (the secret-combo
  // fail-hard rule) rather than starting a connector that cannot authenticate.
  const jira = fileCfg.jira.enabled
    ? ((): JiraConfig => {
        const siteUrl = secretEnv("JIRA_SITE_URL")?.trim();
        const email = secretEnv("JIRA_EMAIL")?.trim();
        const apiToken = secretEnv("JIRA_API_TOKEN");
        const webhookSecret = secretEnv("JIRA_WEBHOOK_SECRET");
        if (!siteUrl) throw new Error("jira.enabled requires JIRA_SITE_URL");
        if (!email || !apiToken) {
          throw new Error("jira.enabled requires JIRA_EMAIL and JIRA_API_TOKEN");
        }
        // Checked trimmed but used as given: an all-whitespace secret is a mistake,
        // and `sync` would set it on the webhook. A placeholder or short value is
        // refused like the other shared secrets: it authenticates nothing.
        // (Without secrets — the overlay's CI check — the value is a stub, so only
        // its presence is checked.)
        const secretProblem =
          opts.requireSecrets === false
            ? webhookSecret?.trim() ? null : "jira.enabled requires JIRA_WEBHOOK_SECRET"
            : jiraWebhookSecretProblem(webhookSecret);
        if (secretProblem) throw new Error(secretProblem);
        // A label it can never match fails here, not silently at every delivery
        // (#501 phase 6): Jira labels can't contain whitespace, and a label
        // wrapped in brackets reads the same as Automation's displayed list of
        // one (`[lastlight]`), so it couldn't be told apart.
        const triggerLabel = fileCfg.jira.triggerLabel;
        if (/\s/.test(triggerLabel)) {
          throw new Error(`jira.triggerLabel "${triggerLabel}" contains whitespace, which a Jira label can't — pick a single word, e.g. lastlight`);
        }
        if (/^\[.*\]$/s.test(triggerLabel)) {
          throw new Error(`jira.triggerLabel "${triggerLabel}" is wrapped in brackets, which Jira Automation can't tell apart from a list of labels — drop the brackets`);
        }
        // A url needs a name (what sync creates it as) — fail here rather than at
        // the first sync. No url at all is fine: no managed webhook.
        const { url: webhookUrl, name: webhookName } = fileCfg.jira.webhook;
        if (webhookUrl) {
          if (!webhookName) {
            throw new Error("jira.webhook.url is set, so jira.webhook.name is required too");
          }
          let parsed: URL;
          try {
            parsed = new URL(webhookUrl);
          } catch {
            throw new Error(`jira.webhook.url is not a valid URL: ${webhookUrl}`);
          }
          if (parsed.protocol !== "https:") {
            throw new Error(`jira.webhook.url must be https: ${webhookUrl}`);
          }
          // The server routes strictly, so `…/jira/` 404s every delivery — and
          // sync treats config as the truth, so status would read "in sync".
          if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
            throw new Error(`jira.webhook.url must not end with "/": ${webhookUrl}`);
          }
        }
        return {
          siteUrl: siteUrl.replace(/\/+$/, ""),
          // Optional — only a scoped token needs the gateway base. A classic
          // token leaves this unset and uses `siteUrl` directly.
          cloudId: process.env.JIRA_CLOUD_ID?.trim() || undefined,
          email,
          apiToken,
          webhookSecret: webhookSecret!,
          triggerLabel: fileCfg.jira.triggerLabel,
          allowedAccountIds: fileCfg.jira.allowedAccountIds,
          projects: fileCfg.jira.projects,
          transitions: fileCfg.jira.transitions,
          webhook: fileCfg.jira.webhook,
        };
      })()
    : undefined;

  const config: LastLightConfig = {
    port: parseInt(process.env.WEBHOOK_PORT || process.env.PORT || "8644", 10),
    webhookSecret: process.env.WEBHOOK_SECRET || "",
    botName: fileCfg.botName,
    botLogin: process.env.BOT_LOGIN || `${fileCfg.botName}[bot]`,
    stateDir,
    sandboxDir: join(stateDir, "sandboxes"),
    sessionsDir: resolve(process.env.LASTLIGHT_SESSIONS_DIR || join(stateDir, "agent-sessions")),
    dbPath: process.env.DB_PATH || join(stateDir, "lastlight.db"),
    database: { ...fileCfg.database },
    durable: fileCfg.durable,
    builtInRoot,
    overlayDir,
    model,
    models,
    providers: fileCfg.providers,
    variants,
    maxTurns,
    sandbox,
    kubernetes: fileCfg.kubernetes,
    buildAssets,
    buildAssetsDir,
    claudeCode: fileCfg.claudeCode,
    deploy: fileCfg.deploy,
    managedRepos: fileCfg.managedRepos,
    requireRepoApproval: fileCfg.requireRepoApproval,
    disabled: fileCfg.disabled,
    crons: fileCfg.crons,
    otel,
    publicConfig: {
      default: redactPublic(clonePublic(defaultRaw)!),
      overlay: redactPublic(clonePublic(overlayRaw)),
      merged: redactPublic(clonePublic(mergedPublic)!),
      sources: redactPublic(clonePublic(mergedSources)!),
    },
    githubApp,
    githubToken,
    slack,
    jira,
    approval,
    bootstrapLabel: fileCfg.bootstrapLabel,
    holdLabel: fileCfg.holdLabel,
    exploreDefaultRepo: fileCfg.exploreDefaultRepo,
    publicUrl: resolvePublicUrl(),
    reviewPostsCheck: fileCfg.review.postsCheck,
    review: fileCfg.review,
    autonomy: fileCfg.autonomy,
    gate: fileCfg.gate,
    sandboxTimeouts: fileCfg.sandboxTimeouts,
    sandboxEgress: fileCfg.sandboxEgress,
    sandboxModelGateway: fileCfg.sandbox.modelGateway,
    sandboxProfiles: fileCfg.sandboxProfiles,
    pi: fileCfg.pi,
    piExtensionFiles: piOverlay.extensionFiles,
    fix: fileCfg.fix,
    dependencies: fileCfg.dependencies,
    answerLimits: fileCfg.answerLimits,
    triageLimits: fileCfg.triageLimits,
    reviewLimits: fileCfg.reviewLimits,
    concurrency: fileCfg.concurrency,
    cleanup: fileCfg.cleanup,
    feedback: fileCfg.feedback,
    digest: fileCfg.digest,
    teamVisibility: fileCfg.teamVisibility,
    repoConfig: fileCfg.repoConfig,
    webhooks: fileCfg.webhooks,
    workflows: fileCfg.workflows,
  };
  assertWebhookSecrets(config.webhooks, process.env);
  setRuntimeConfig(config);
  return config;
}

function stringEnv(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.length > 0 ? v : fallback;
}

type NormalizedFileConfig = ReturnType<typeof normalizeFileConfig>;

function normalizeFileConfig(raw: Record<string, unknown>, piFiles: PiConfigFiles = {}): {
  managedRepos: string[];
  requireRepoApproval: boolean;
  botName: string;
  disabled: DisabledConfig;
  crons: CronsConfig;
  models: ModelConfig;
  providers: ProviderOverrides;
  variants: VariantConfig;
  sandbox: { backend: SandboxBackend; maxTurns: number; modelGateway: boolean };
  kubernetes?: Partial<KubernetesConfig>;
  buildAssets: BuildAssetsLocation;
  claudeCode: ClaudeCodeConfig;
  database: { url?: string; driver?: PgDriver; poolMax?: number };
  durable: DurableConfig;
  deploy: { version: string | null };
  approval: Record<string, boolean>;
  bootstrapLabel: string;
  holdLabel: string;
  exploreDefaultRepo?: string;
  review: ReviewConfig;
  autonomy: AutonomyConfig;
  gate: GateConfig;
  sandboxTimeouts: SandboxTimeoutsConfig;
  sandboxEgress: {
    allowHosts: string[];
    /** DoH endpoint the docker open firewall resolves client SNIs through
     *  (`sandbox.egress.openResolverUrl` / `LASTLIGHT_EGRESS_DOH_URL`). */
    openResolverUrl: string;
  };
  sandboxProfiles: SandboxProfilesConfig;
  pi: PiConfig;
  fix: FixConfig;
  dependencies: DependenciesConfig;
  answerLimits: AnswerLimitsConfig;
  triageLimits: AnswerLimitsConfig;
  reviewLimits: AnswerLimitsConfig;
  otel: OtelConfig;
  concurrency: { maxWorkflows: number; maxQueueWaitMs: number };
  cleanup: { sandbox: SandboxCleanupConfig };
  feedback: FeedbackConfig;
  digest: DigestConfig;
  /**
   * The non-secret half of the Slack config. Everything else about Slack is a
   * credential and stays env-only; this map is deployment routing, and a map is
   * impractical to express in an env var.
   */
  slack: { repoChannels: Record<string, string>; allowedRepoChannels: Record<string, string[]> };
  /** The non-secret half of the Jira config (issue #501); the `JIRA_*` secrets are env-only. */
  jira: {
    enabled: boolean;
    triggerLabel: string;
    allowedAccountIds: string[];
    projects: Record<string, JiraProjectMapping>;
    transitions: { started?: string; prOpened?: string; merged?: string };
    webhook: { url: string | null; name: string | null };
  };
  teamVisibility: TeamVisibilityConfig;
  repoConfig: RepoConfigPolicy;
  webhooks: WebhookEndpointConfig[];
  workflows: Record<string, Record<string, unknown>>;
} {
  const managedRepos = stringArray(raw.managedRepos, "managedRepos");
  const requireRepoApproval = optionalBoolean(raw.requireRepoApproval, "requireRepoApproval") ?? false;
  const botName = typeof raw.botName === "string" && raw.botName.trim() ? raw.botName.trim() : "last-light";
  const disabledRaw = isPlainObject(raw.disabled) ? raw.disabled : {};
  const modelsRaw = isPlainObject(raw.models) ? raw.models : {};
  const variantsRaw = isPlainObject(raw.variants) ? raw.variants : {};
  const sandboxRaw = isPlainObject(raw.sandbox) ? raw.sandbox : {};
  const kubernetesRaw = isPlainObject(sandboxRaw.kubernetes) ? sandboxRaw.kubernetes : undefined;
  const buildAssetsRaw = isPlainObject(raw.buildAssets) ? raw.buildAssets : {};
  const databaseRaw = isPlainObject(raw.database) ? raw.database : {};
  const deployRaw = isPlainObject(raw.deploy) ? raw.deploy : {};
  const bootstrapRaw = isPlainObject(raw.bootstrap) ? raw.bootstrap : {};
  const holdRaw = isPlainObject(raw.hold) ? raw.hold : {};
  const exploreRaw = isPlainObject(raw.explore) ? raw.explore : {};
  const reviewRaw = isPlainObject(raw.review) ? raw.review : {};
  const analysisRaw = isPlainObject(reviewRaw.analysis) ? reviewRaw.analysis : {};
  warnRemovedAnalysisKeys(analysisRaw);
  const triageRaw = isPlainObject(reviewRaw.triage) ? reviewRaw.triage : {};
  const riskRaw = isPlainObject(reviewRaw.risk) ? reviewRaw.risk : {};
  const autonomyRaw = isPlainObject(raw.autonomy) ? raw.autonomy : {};
  const fixRaw = isPlainObject(raw.fix) ? raw.fix : {};
  const gateRaw = isPlainObject(raw.gate) ? raw.gate : {};
  const dependenciesRaw = isPlainObject(raw.dependencies) ? raw.dependencies : {};
  const approvalRaw = isPlainObject(raw.approval) ? raw.approval : {};
  const otelRaw = isPlainObject(raw.otel) ? raw.otel : {};
  const cronsRaw = isPlainObject(raw.crons) ? raw.crons : {};
  const concurrencyRaw = isPlainObject(raw.concurrency) ? raw.concurrency : {};
  const feedbackRaw = isPlainObject(raw.feedback) ? raw.feedback : {};
  const cleanupRaw = isPlainObject(raw.cleanup) ? raw.cleanup : {};
  const sandboxCleanupRaw = isPlainObject(cleanupRaw.sandbox) ? cleanupRaw.sandbox : {};
  const repoConfigRaw = isPlainObject(raw.repoConfig) ? raw.repoConfig : {};

  const models: ModelConfig = { default: typeof modelsRaw.default === "string" ? modelsRaw.default : DEFAULT_MODEL };
  for (const [k, v] of Object.entries(modelsRaw)) if (typeof v === "string") models[k] = v;
  const providers = normalizeProviderOverrides(raw.providers);
  const variants: VariantConfig = {};
  for (const [k, v] of Object.entries(variantsRaw)) if (typeof v === "string") variants[k] = v;
  const approval: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(approvalRaw)) approval[k] = v === true;

  const backend = sandboxBackend(sandboxRaw.backend, "sandbox.backend");
  const maxTurns = typeof sandboxRaw.maxTurns === "number" ? sandboxRaw.maxTurns : 200;
  const modelGateway = sandboxRaw.modelGateway ?? true;
  if (typeof modelGateway !== "boolean") {
    throw new Error(`Invalid config: sandbox.modelGateway must be true or false (got ${JSON.stringify(modelGateway)}).`);
  }
  // ── Timeouts (issue #385): required, no fallback. Strict where the policy
  // leaves above are lenient, on purpose: a timeout with a silent fallback is
  // exactly how `1800` ended up buried in three backends with no config key.
  const sandboxTimeouts: SandboxTimeoutsConfig = {
    agentTimeoutSeconds: requiredSeconds(sandboxRaw.agentTimeoutSeconds, "sandbox.agentTimeoutSeconds"),
    commandTimeoutSeconds: requiredSeconds(sandboxRaw.commandTimeoutSeconds, "sandbox.commandTimeoutSeconds"),
    untilBashTimeoutSeconds: requiredSeconds(sandboxRaw.untilBashTimeoutSeconds, "sandbox.untilBashTimeoutSeconds"),
  };
  const sandboxEgressRaw = sandboxRaw.egress;
  if (sandboxEgressRaw !== undefined && sandboxEgressRaw !== null && !isPlainObject(sandboxEgressRaw)) {
    throw new Error(`Invalid config: sandbox.egress must be a mapping (got ${JSON.stringify(sandboxEgressRaw)}).`);
  }
  const sandboxEgress = {
    allowHosts: parseOperatorAllowHosts(isPlainObject(sandboxEgressRaw) ? sandboxEgressRaw.allowHosts : undefined),
    openResolverUrl: parseEgressOpenResolverUrl(
      isPlainObject(sandboxEgressRaw) ? sandboxEgressRaw.openResolverUrl : undefined,
    ),
  };
  const sandboxProfiles = parseSandboxProfiles(sandboxRaw);
  assertSandboxProfilesSupported(sandboxProfiles, backend);
  // A `${VAR}` may not name a model credential: the built-ins are known to
  // the parse; a custom provider's key (or a moved built-in's) only here.
  const pi = parsePiConfig(raw.pi, piFiles, { reservedEnvVars: providerEnvKeys(providers) });
  assertPiSupported(pi, backend);
  const gate: GateConfig = {
    timeoutSeconds: requiredSeconds(gateRaw.timeoutSeconds, "gate.timeoutSeconds"),
    maxTimeoutSeconds: requiredSeconds(gateRaw.maxTimeoutSeconds, "gate.maxTimeoutSeconds"),
    phaseTimeoutSeconds: requiredSeconds(gateRaw.phaseTimeoutSeconds, "gate.phaseTimeoutSeconds"),
  };
  if (!(gate.timeoutSeconds <= gate.maxTimeoutSeconds)) {
    throw new Error(
      `Invalid config: gate.timeoutSeconds (${gate.timeoutSeconds}) must not exceed ` +
        `gate.maxTimeoutSeconds (${gate.maxTimeoutSeconds})`,
    );
  }
  if (!(gate.maxTimeoutSeconds < gate.phaseTimeoutSeconds)) {
    throw new Error(
      `Invalid config: gate.phaseTimeoutSeconds (${gate.phaseTimeoutSeconds}) must exceed ` +
        `gate.maxTimeoutSeconds (${gate.maxTimeoutSeconds}) — a phase that runs a gate needs room for ` +
        `the longest gate a repo may ask for plus install and reporting`,
    );
  }
  const kubernetes = kubernetesRaw ? normalizeKubernetesFileConfig(kubernetesRaw) : undefined;
  const buildAssets = buildAssetsLocation(buildAssetsRaw.location, "buildAssets.location");
  // yaml `url: null`, `url: ""` and an absent key all land on undefined — the
  // caller then falls back to dbPath.
  const databaseUrl =
    typeof databaseRaw.url === "string" && databaseRaw.url.trim() ? databaseRaw.url.trim() : undefined;
  // Postgres-only knobs. `driver` unset means "auto-detect from the URL host"
  // (`resolvePgDriver`), which is the answer for every ordinary deployment —
  // it exists for the two cases the host cannot express: Neon behind a custom
  // domain, and node-postgres forced against Neon's TCP endpoint.
  const databaseDriver = isPgDriver(databaseRaw.driver) ? databaseRaw.driver : undefined;
  const databasePoolMax =
    typeof databaseRaw.poolMax === "number" && databaseRaw.poolMax > 0
      ? Math.floor(databaseRaw.poolMax)
      : undefined;
  const deployVersion =typeof deployRaw.version === "string" && deployRaw.version.trim() ? deployRaw.version.trim() : null;
  const bootstrapLabel = typeof bootstrapRaw.label === "string" ? bootstrapRaw.label : "lastlight:bootstrap";
  // Lenient like every other leaf here, and with one extra rule: an EMPTY
  // string falls back to the packaged default rather than disabling the hold.
  // `labels.includes("")` is never true, so an operator who wrote `hold.label:
  // ""` would silently get a bot that can no longer be told to stay off
  // anything — a failure mode with no symptom until it matters.
  const holdLabel =
    typeof holdRaw.label === "string" && holdRaw.label.trim() ? holdRaw.label.trim() : HOLD_LABEL;
  const exploreDefaultRepo = typeof exploreRaw.defaultRepo === "string" ? exploreRaw.defaultRepo : undefined;
  // ── The fix / dependencies / review policy blocks (issues #251, #252) ──────
  //
  // Lenient, like `crons` and `repoConfig.allowKeys` above and for the same
  // reason: the SAME blocks are also read out of an untrusted repo layer, so a
  // malformed leaf must degrade to the documented default rather than take the
  // harness down at boot — and the two paths must not disagree about shape. The
  // shipped defaults come from `lastlight-shared` so `config/default.yaml`,
  // this normaliser and the repo-layer clamps can't drift apart.
  const fixDefaults = defaultFixConfig();
  // `fixRaw.gateTimeoutSeconds` is deliberately not read: the deprecated alias
  // is mapped to `gate.timeoutSeconds` per layer before the merge.
  const fix: FixConfig = {
    // Whole numbers, matching the repo-layer clamp in `repo-config-schema.ts`
    // (`positiveInt`). They used to accept any positive number here while the
    // clamp required an integer, so an operator writing `maxAttempts: 2.5` got
    // the REPO layer silently falling back to the shipped default while the
    // operator layer kept 2.5 — two layers disagreeing about the same leaf
    // (#256).
    maxAttempts: positiveInt(fixRaw.maxAttempts, "fix.maxAttempts") ?? fixDefaults.maxAttempts,
    localIterations:
      positiveInt(fixRaw.localIterations, "fix.localIterations") ?? fixDefaults.localIterations,
    // 0 is meaningful here ("escalate the model from the first retry"), so this
    // one accepts zero where the budgets above require a positive number.
    escalateModelAfterAttempt:
      nonNegativeNumber(fixRaw.escalateModelAfterAttempt) ?? fixDefaults.escalateModelAfterAttempt,
    // An explicit `null` is the documented "no ceiling" value, distinct from an
    // absent/typo'd key which falls back to the shipped ceiling.
    maxCostUsd:
      fixRaw.maxCostUsd === null ? null : nonNegativeNumber(fixRaw.maxCostUsd) ?? fixDefaults.maxCostUsd,
    maxFlakyDeferrals:
      positiveInt(fixRaw.maxFlakyDeferrals, "fix.maxFlakyDeferrals") ?? fixDefaults.maxFlakyDeferrals,
    retryableClasses: diagnosisClassList(fixRaw.retryableClasses) ?? fixDefaults.retryableClasses,
  };

  const dependenciesDefaults = defaultDependenciesConfig();
  const dependencies: DependenciesConfig = {
    autoMergeMaxImpact: isDependencyImpact(dependenciesRaw.autoMergeMaxImpact)
      ? dependenciesRaw.autoMergeMaxImpact
      : dependenciesDefaults.autoMergeMaxImpact,
    requireSettledChecks:
      typeof dependenciesRaw.requireSettledChecks === "boolean"
        ? dependenciesRaw.requireSettledChecks
        : dependenciesDefaults.requireSettledChecks,
    minSettledChecks: nonNegativeNumber(dependenciesRaw.minSettledChecks) ?? dependenciesDefaults.minSettledChecks,
    auditComment:
      typeof dependenciesRaw.auditComment === "boolean"
        ? dependenciesRaw.auditComment
        : dependenciesDefaults.auditComment,
    // An explicit `[]` stays empty: no PR author qualifies, so the dependency
    // routes act on nothing. Absent / not a list → the shipped bot logins.
    botLogins: nonEmptyStringList(dependenciesRaw.botLogins) ?? dependenciesDefaults.botLogins,
  };

  const reviewDefaults = defaultReviewPolicy();
  const review: ReviewConfig = {
    // Historically `review.postsCheck` defaulted OFF for anything that wasn't
    // literally `true`; keep that exact reading.
    postsCheck: reviewRaw.postsCheck === true,
    // Ships ON (today's behaviour), so only a literal `false` turns it off.
    placeholderCheck: reviewRaw.placeholderCheck !== false,
    sweepPendingGraceMinutes:
      typeof reviewRaw.sweepPendingGraceMinutes === "number" &&
      Number.isFinite(reviewRaw.sweepPendingGraceMinutes) &&
      reviewRaw.sweepPendingGraceMinutes >= 0
        ? reviewRaw.sweepPendingGraceMinutes
        : reviewDefaults.sweepPendingGraceMinutes,
    trigger: isReviewTrigger(reviewRaw.trigger) ? reviewRaw.trigger : reviewDefaults.trigger,
    requestLabel:
      typeof reviewRaw.requestLabel === "string" && reviewRaw.requestLabel.trim()
        ? reviewRaw.requestLabel.trim()
        : null,
    skipDraft: typeof reviewRaw.skipDraft === "boolean" ? reviewRaw.skipDraft : reviewDefaults.skipDraft,
    // An explicit `[]` is meaningful — it turns the generated-only re-review
    // gate OFF — so only a non-array falls back to the packaged list.
    generatedPaths: Array.isArray(reviewRaw.generatedPaths)
      ? reviewRaw.generatedPaths.filter((p): p is string => typeof p === "string" && !!p.trim()).map((p) => p.trim())
      : reviewDefaults.generatedPaths,
    // The unchanged-diff gate (issue #378). `!== false` rather than `=== true`
    // because this one ships ON: a typo must leave the shipped suppression in
    // place, and the gate's own failure direction is already conservative —
    // every degraded fingerprint read dispatches a full review.
    skipUnchangedDiff: reviewRaw.skipUnchangedDiff !== false,
    // The depth-triage phase. `enabled` reads `!== false` for the same reason:
    // it ships on, and its worst case is one cheap pass plus today's review.
    triage: {
      enabled: triageRaw.enabled !== false,
      timeoutSeconds: requiredSeconds(triageRaw.timeoutSeconds, "review.triage.timeoutSeconds"),
    },
    // The evidence pipeline. `enabled` reads exactly like `postsCheck` above —
    // anything that is not literally `true` is OFF — because locked decision 8
    // makes "off" the byte-for-byte-today path, and a truthy-ish string in an
    // overlay must not switch a deployment onto an unmeasured pipeline.
    analysis: {
      enabled: analysisRaw.enabled === true,
      maxSpecObligations:
        nonNegativeNumber(analysisRaw.maxSpecObligations) ?? reviewDefaults.analysis.maxSpecObligations,
      maxObligations: nonNegativeNumber(analysisRaw.maxObligations) ?? reviewDefaults.analysis.maxObligations,
      // The control arm. Anything that is not literally `"minimal"` is `full`,
      // in the same direction every switch in this block fails: a typo leaves
      // the deployment on the shipped block rather than silently running an
      // experiment arm. `lastlight-facts seed` refuses an unrecognised value
      // outright, so a misspelling is loud at the CLI door and inert here.
      obligationContract:
        analysisRaw.obligationContract === "minimal"
          ? "minimal"
          : reviewDefaults.analysis.obligationContract,
      // The D2 minting arms. A plain string, passed through: the CLI is the
      // loud gate (`lastlight-facts seed --mint` exits 2 on any unknown
      // token), so validating here would only add a second, quieter copy of
      // the same rule. A non-string falls back to the default (""), which is
      // the baseline arm — the direction every switch in this block fails.
      mint: typeof analysisRaw.mint === "string" ? analysisRaw.mint.trim() : reviewDefaults.analysis.mint,
      // A CEILING the run clamps again per backend, so an overlay that asks for
      // six on gondolin still gets one — the operator's ask is not the
      // effective value and the run logs when the host overrides it.
      // `surveyConcurrency`, its old name, is mapped onto it per layer
      // (`applySiteConcurrencyAlias`).
      siteConcurrency: nonNegativeNumber(analysisRaw.siteConcurrency) ?? reviewDefaults.analysis.siteConcurrency,
      // `sites --plan --top` refuses anything outside 1–8 (the fan-out's
      // static branches), so a bad value falls back here instead of failing
      // every review's plan.
      siteTop: siteTopOrDefault(analysisRaw.siteTop, reviewDefaults.analysis.siteTop),
      // No backend clamp, unlike `siteConcurrency`: unit calls are in-process
      // HTTP requests, not sandboxes, so this bounds rate-limit pressure only.
      // Zero would stall the phase, so it floors at one.
      surveyUnitConcurrency: Math.max(
        1,
        nonNegativeNumber(analysisRaw.surveyUnitConcurrency) ?? reviewDefaults.analysis.surveyUnitConcurrency,
      ),
      // WP4. `probes` is TRI-STATE (`off` | `static` | `full`) and the other
      // three still read `=== true`, for the same reason `enabled` does: each
      // buys the operator's compute, and two of them — `full` (which installs a
      // PR author's dependencies) and `probeLifecycleScripts` (which runs that
      // author's postinstall) — are decisions a truthy-ish string in an overlay
      // must never make by accident. `coerceProbeMode` keeps exactly that
      // spirit: only the literal `"full"` installs, a bare `true` lands on
      // `"static"` (so no existing deployment gains an install by upgrading),
      // and every other value — including `"true"` and `"yes"` — is `"off"`.
      probes: coerceProbeMode(analysisRaw.probes),
      probeLifecycleScripts: analysisRaw.probeLifecycleScripts === true,
      probeTypecheck: analysisRaw.probeTypecheck === true,
      probeCoverage: analysisRaw.probeCoverage === true,
      prepareTimeoutSeconds: requiredSeconds(
        analysisRaw.prepareTimeoutSeconds,
        "review.analysis.prepareTimeoutSeconds",
      ),
      coverageTimeoutSeconds: requiredSeconds(
        analysisRaw.coverageTimeoutSeconds,
        "review.analysis.coverageTimeoutSeconds",
      ),
      factsTimeoutSeconds: requiredSeconds(analysisRaw.factsTimeoutSeconds, "review.analysis.factsTimeoutSeconds"),
      seedTimeoutSeconds: requiredSeconds(analysisRaw.seedTimeoutSeconds, "review.analysis.seedTimeoutSeconds"),
      reconcileTimeoutSeconds: requiredSeconds(
        analysisRaw.reconcileTimeoutSeconds,
        "review.analysis.reconcileTimeoutSeconds",
      ),
      falsifyTimeoutSeconds: requiredSeconds(
        analysisRaw.falsifyTimeoutSeconds,
        "review.analysis.falsifyTimeoutSeconds",
      ),
      surveyUnitsTimeoutSeconds: requiredSeconds(
        analysisRaw.surveyUnitsTimeoutSeconds,
        "review.analysis.surveyUnitsTimeoutSeconds",
      ),
      probeRounds: nonNegativeNumber(analysisRaw.probeRounds) ?? reviewDefaults.analysis.probeRounds,
      // Nullable like `maxBodyComments`: an explicit `null` is "no cap", distinct
      // from an absent key, which takes the shipped default.
      maxProbes:
        analysisRaw.maxProbes === null
          ? null
          : nonNegativeNumber(analysisRaw.maxProbes) ?? reviewDefaults.analysis.maxProbes,
      // WP6b, the attention boundary. `maxInlineComments` allows 0 — a
      // deployment that wants every finding in the review body is a coherent
      // choice — so `nonNegativeNumber` is right and `|| default` would not be.
      maxInlineComments:
        nonNegativeNumber(analysisRaw.maxInlineComments) ?? reviewDefaults.analysis.maxInlineComments,
      // The body-side budget. Nullable exactly like `fix.maxCostUsd` above: an
      // explicit `null` is the documented "unlimited body overflow" value (the
      // legacy funnel), distinct from an absent/typo'd key, which falls back
      // to the shipped `0` — no overflow, everything that would have gone to
      // the body recorded `internal` (reason `body-budget`) instead. `0` is
      // meaningful, so `nonNegativeNumber` + `??`, never `||`.
      maxBodyComments:
        analysisRaw.maxBodyComments === null
          ? null
          : nonNegativeNumber(analysisRaw.maxBodyComments) ?? reviewDefaults.analysis.maxBodyComments,
    },
    // Issue #429. Invalid rules are dropped rather than failing the load: a
    // bad tier costs a ranking nuance, never the review.
    risk: { rules: coerceReviewRiskRules(riskRaw.rules) },
  };

  // The autonomy pipeline (issue: the software factory). Lenient like every
  // block above and then some: `getAutonomyConfig()` is on the router's
  // `issue.labeled` path, so this shape must always exist and must never throw,
  // whatever an overlay wrote. Every fallback direction is the inert one.
  const autonomy: AutonomyConfig = {
    // Exact `owner/repo` strings. A non-string entry is DROPPED rather than
    // stringified — what it would become can never match a repo, and it would
    // sit in the `/config` view looking like an enabled repository. A non-array
    // value degrades to the packaged `[]`, which enables nothing.
    repos: Array.isArray(autonomyRaw.repos)
      ? autonomyRaw.repos.filter((r): r is string => typeof r === "string" && !!r.trim()).map((r) => r.trim())
      : [],
    stages: normalizeAutonomyStages(autonomyRaw.stages),
    budget: normalizeAutonomyBudget(autonomyRaw.budget),
  };

  const answerLimitsRaw = isPlainObject(raw.answerLimits) ? raw.answerLimits : {};
  const answerLimits: AnswerLimitsConfig = {
    perAuthorPerHour: nonNegativeNumber(answerLimitsRaw.perAuthorPerHour) ?? DEFAULT_ANSWER_LIMITS.perAuthorPerHour,
    perRepoPerHour: nonNegativeNumber(answerLimitsRaw.perRepoPerHour) ?? DEFAULT_ANSWER_LIMITS.perRepoPerHour,
  };
  const triageLimitsRaw = isPlainObject(raw.triageLimits) ? raw.triageLimits : {};
  const triageLimits: AnswerLimitsConfig = {
    perAuthorPerHour: nonNegativeNumber(triageLimitsRaw.perAuthorPerHour) ?? DEFAULT_TRIAGE_LIMITS.perAuthorPerHour,
    perRepoPerHour: nonNegativeNumber(triageLimitsRaw.perRepoPerHour) ?? DEFAULT_TRIAGE_LIMITS.perRepoPerHour,
  };
  const reviewLimitsRaw = isPlainObject(raw.reviewLimits) ? raw.reviewLimits : {};
  const reviewLimits: AnswerLimitsConfig = {
    perAuthorPerHour: nonNegativeNumber(reviewLimitsRaw.perAuthorPerHour) ?? DEFAULT_REVIEW_LIMITS.perAuthorPerHour,
    perRepoPerHour: nonNegativeNumber(reviewLimitsRaw.perRepoPerHour) ?? DEFAULT_REVIEW_LIMITS.perRepoPerHour,
  };

  const maxWorkflows =
    typeof concurrencyRaw.maxWorkflows === "number" && concurrencyRaw.maxWorkflows > 0
      ? concurrencyRaw.maxWorkflows
      : 4;
  const maxQueueWaitMs =
    typeof concurrencyRaw.maxQueueWaitMs === "number" && concurrencyRaw.maxQueueWaitMs > 0
      ? concurrencyRaw.maxQueueWaitMs
      : 3_600_000;

  const sandboxCleanup: SandboxCleanupConfig = {
    enabled: sandboxCleanupRaw.enabled !== false,
    reapOnCompletion: sandboxCleanupRaw.reapOnCompletion !== false,
    sweepSchedule:
      typeof sandboxCleanupRaw.sweepSchedule === "string" && sandboxCleanupRaw.sweepSchedule.trim()
        ? sandboxCleanupRaw.sweepSchedule.trim()
        : "0 * * * *",
    retentionHours:
      typeof sandboxCleanupRaw.retentionHours === "number" && sandboxCleanupRaw.retentionHours > 0
        ? sandboxCleanupRaw.retentionHours
        : 12,
    maxDirs:
      typeof sandboxCleanupRaw.maxDirs === "number" && sandboxCleanupRaw.maxDirs > 0
        ? sandboxCleanupRaw.maxDirs
        : 40,
  };

  // Feedback signals (issue #255). Lenient, like every block above: a mistyped
  // key degrades to the shipped default rather than failing boot. `github`
  // defaults to FALSE — the poller is the only part with a recurring cost, so
  // it must be asked for, while `enabled` (Slack, event-driven, free) is on.
  const feedback: FeedbackConfig = {
    enabled: feedbackRaw.enabled !== false,
    github: feedbackRaw.github === true,
    pollSchedule:
      typeof feedbackRaw.pollSchedule === "string" && feedbackRaw.pollSchedule.trim()
        ? feedbackRaw.pollSchedule.trim()
        : "*/30 * * * *",
    windowDays:
      typeof feedbackRaw.windowDays === "number" && feedbackRaw.windowDays > 0
        ? feedbackRaw.windowDays
        : 14,
    maxAnchorsPerTick:
      typeof feedbackRaw.maxAnchorsPerTick === "number" && feedbackRaw.maxAnchorsPerTick > 0
        ? feedbackRaw.maxAnchorsPerTick
        : 500,
    retentionDays:
      typeof feedbackRaw.retentionDays === "number" && feedbackRaw.retentionDays > 0
        ? feedbackRaw.retentionDays
        : 90,
    otel: feedbackRaw.otel !== false,
  };

  // The weekly repo digest. Lenient like every block above. There is no
  // `enabled` flag on purpose: the digest is gated on a CHANNEL resolving for a
  // repo, so a deployment that configured no channel already gets nothing, and
  // a second switch would just be a way to have the cron on and the feature off.
  // `crons.disable: [repo-digest]` is the off switch.
  // Operator channel routing, `"owner/repo"` → channel id. Silently drops a
  // malformed entry rather than failing boot, like every block here: a typo'd
  // repo key costs that repo its digest, which the admin `/config` view shows.
  const slackRaw = isPlainObject(raw.slack) ? raw.slack : {};
  const repoChannelsRaw = isPlainObject(slackRaw.repoChannels) ? slackRaw.repoChannels : {};
  const slackRepoChannels: Record<string, string> = {};
  for (const [repo, channel] of Object.entries(repoChannelsRaw)) {
    if (typeof channel === "string" && channel.trim()) slackRepoChannels[repo.trim()] = channel.trim();
  }
  // The channels a repo's own `.lastlight` may route to: key ("owner/repo",
  // "owner" or "*") -> channel ids. Lenient the same way; an entry that is not
  // a list of strings is dropped, which only narrows what repos may choose.
  const allowedRepoChannelsRaw = isPlainObject(slackRaw.allowedRepoChannels) ? slackRaw.allowedRepoChannels : {};
  const slackAllowedRepoChannels: Record<string, string[]> = Object.create(null);
  for (const [key, list] of Object.entries(allowedRepoChannelsRaw)) {
    if (!Array.isArray(list) || !key.trim()) continue;
    const channels = list.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map((c) => c.trim());
    if (channels.length) slackAllowedRepoChannels[key.trim()] = channels;
  }

  // The non-secret half of the Jira config (issue #501). Lenient like every
  // block here: a malformed entry is dropped, never a boot failure.
  const jiraRaw = isPlainObject(raw.jira) ? raw.jira : {};
  const jiraTriggerLabel =
    typeof jiraRaw.triggerLabel === "string" && jiraRaw.triggerLabel.trim()
      ? jiraRaw.triggerLabel.trim()
      : "lastlight";
  const jiraAllowedAccountIds: string[] = Array.isArray(jiraRaw.allowedAccountIds)
    ? jiraRaw.allowedAccountIds
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim())
    : [];
  // projects: "PROJ" -> { repo: "owner/repo", components?: { Name: "owner/repo" } }.
  // An entry with no string `repo` is dropped (there's nothing to route to).
  const jiraProjectsRaw = isPlainObject(jiraRaw.projects) ? jiraRaw.projects : {};
  const jiraProjects: Record<string, JiraProjectMapping> = {};
  for (const [key, val] of Object.entries(jiraProjectsRaw)) {
    if (!isPlainObject(val)) continue;
    const repo = typeof val.repo === "string" && val.repo.trim() ? val.repo.trim() : undefined;
    if (!repo) continue;
    const componentsRaw = isPlainObject(val.components) ? val.components : {};
    const components: Record<string, string> = {};
    for (const [comp, r] of Object.entries(componentsRaw)) {
      if (typeof r === "string" && r.trim()) components[comp.trim()] = r.trim();
    }
    jiraProjects[key.trim()] = Object.keys(components).length ? { repo, components } : { repo };
  }
  const jiraTransitionsRaw = isPlainObject(jiraRaw.transitions) ? jiraRaw.transitions : {};
  const jiraTransitions: { started?: string; prOpened?: string; merged?: string } = {};
  for (const k of ["started", "prOpened", "merged"] as const) {
    const v = jiraTransitionsRaw[k];
    if (typeof v === "string" && v.trim()) jiraTransitions[k] = v.trim();
  }
  const jiraWebhookRaw = isPlainObject(jiraRaw.webhook) ? jiraRaw.webhook : {};
  const jiraWebhook = {
    url:
      typeof jiraWebhookRaw.url === "string" && jiraWebhookRaw.url.trim()
        ? jiraWebhookRaw.url.trim()
        : null,
    name:
      typeof jiraWebhookRaw.name === "string" && jiraWebhookRaw.name.trim()
        ? jiraWebhookRaw.name.trim()
        : null,
  };
  // `autoSync` shipped inert in #517 and was removed (it would need a stored
  // admin credential); warn if an overlay still sets it.
  if (jiraWebhookRaw.autoSync !== undefined) {
    log.warn("jira.webhook.autoSync is not yet implemented and is ignored", {
      detail:
        "reconcile the webhook with `lastlight jira webhook sync` instead — remove the key from your overlay",
    });
  }

  const digestRaw = isPlainObject(raw.digest) ? raw.digest : {};
  const digest: DigestConfig = {
    windowDays: positiveNumber(digestRaw.windowDays) ?? 7,
    narrative: digestRaw.narrative !== false,
    maxItems: positiveNumber(digestRaw.maxItems) ?? 5,
    listItems: Math.min(positiveNumber(digestRaw.listItems) ?? 8, 25),
    // Clamped, unlike the others: this one sizes a MODEL PROMPT, and a single
    // pull-request body can run to 11 KB. An overlay typo of 500 would be a
    // several-hundred-kilobyte request per repo per week.
    detailItems: Math.min(positiveNumber(digestRaw.detailItems) ?? 25, 60),
  };

  // Team-based dashboard visibility (issue #169). Lenient like every block
  // above. `enabled` defaults to FALSE: it needs the App's org `Members: read`
  // permission, so it must be asked for after that re-consent. The budgets are
  // the scaling contract — they bound what ONE cache miss can cost in an org
  // with thousands of repos and hundreds of teams, and blowing any of them
  // fails open rather than showing a partial list.
  const teamVisibilityRaw = isPlainObject(raw.teamVisibility) ? raw.teamVisibility : {};
  const teamVisibility: TeamVisibilityConfig = {
    enabled: teamVisibilityRaw.enabled === true,
    ttlMinutes: positiveNumber(teamVisibilityRaw.ttlMinutes) ?? 60,
    maxTeamsPerUser: positiveNumber(teamVisibilityRaw.maxTeamsPerUser) ?? 50,
    maxPagesPerTeam: positiveNumber(teamVisibilityRaw.maxPagesPerTeam) ?? 20,
    maxRequestsPerResolve: positiveNumber(teamVisibilityRaw.maxRequestsPerResolve) ?? 60,
  };

  // Cron participation (issue #180). Lenient like the blocks above — a
  // mistyped `crons.disable` degrades to "nothing listed" rather than taking
  // the harness down at boot, because the same block is also read out of an
  // untrusted repo layer and the two paths must not disagree about shape.
  //
  // The legacy `disabled.crons` list is UNIONED into `crons.disable` rather
  // than replaced by it: existing deployments (and the asset loader, which
  // still drops a `disabled.crons` cron at load time) are unaffected, and
  // downstream code only has to read one list. `crons.enable` at the operator
  // layer is accepted and kept for provenance/symmetry with the repo layer,
  // but changes nothing — a cron is on unless something disables it.
  const disabledCrons = optionalStringArray(disabledRaw.crons, "disabled.crons");
  const crons: CronsConfig = {
    enable: nonEmptyStringList(cronsRaw.enable) ?? [],
    disable: uniqueNames([...(nonEmptyStringList(cronsRaw.disable) ?? []), ...disabledCrons]),
  };

  // Per-repo config bounds (issue #180). Defaults are deliberately inert: an
  // upgrading deployment that says nothing gets exactly the shipped allow-list
  // and no behaviour change until a repo commits `.lastlight/`. A malformed
  // `allowKeys` / `allowedModels` falls back to the default rather than
  // throwing — this block bounds an untrusted layer, so failing closed on a
  // typo would be worse than the documented default.
  const repoConfig: RepoConfigPolicy = {
    enabled: repoConfigRaw.enabled !== false,
    allowKeys: nonEmptyStringList(repoConfigRaw.allowKeys) ?? [...DEFAULT_REPO_CONFIG_ALLOW_KEYS],
    allowedModels: nonEmptyStringList(repoConfigRaw.allowedModels) ?? null,
    allowAssets: repoConfigRaw.allowAssets !== false,
    // Deny-all default, the INVERSE of allowedModels above. The shipped `[]`, an absent
    // key and a malformed value all collapse to ONE representation — null — so no
    // consumer has to treat "empty list" and "not set" as different states. Both mean
    // "permit nothing" to `ImageAllowlist`; a typo must never widen the grant, because
    // a service image is arbitrary code pulled onto this host.
    allowedImages: emptyToNull(nonEmptyStringList(repoConfigRaw.allowedImages)),
    maxServices: positiveInt(repoConfigRaw.maxServices, "repoConfig.maxServices") ?? 2,
  };

  return {
    managedRepos,
    requireRepoApproval,
    botName,
    disabled: {
      workflows: optionalStringArray(disabledRaw.workflows, "disabled.workflows"),
      crons: disabledCrons,
      prompts: optionalStringArray(disabledRaw.prompts, "disabled.prompts"),
      skills: optionalStringArray(disabledRaw.skills, "disabled.skills"),
      agentContext: optionalStringArray(disabledRaw.agentContext, "disabled.agentContext"),
    },
    crons,
    models,
    providers,
    variants,
    sandbox: { backend, maxTurns, modelGateway },
    kubernetes,
    buildAssets,
    claudeCode: parseClaudeCodeConfig(raw.claudeCode),
    database: { url: databaseUrl, driver: databaseDriver, poolMax: databasePoolMax },
    durable: normalizeDurableConfig(raw.durable),
    deploy: { version: deployVersion },
    approval,
    bootstrapLabel,
    holdLabel,
    exploreDefaultRepo,
    review,
    autonomy,
    gate,
    sandboxTimeouts,
    sandboxEgress,
    sandboxProfiles,
    pi,
    fix,
    dependencies,
    answerLimits,
    triageLimits,
    reviewLimits,
    otel: normalizeOtelFileConfig(otelRaw),
    concurrency: { maxWorkflows, maxQueueWaitMs },
    cleanup: { sandbox: sandboxCleanup },
    feedback,
    digest,
    slack: { repoChannels: slackRepoChannels, allowedRepoChannels: slackAllowedRepoChannels },
    jira: {
      enabled: jiraRaw.enabled === true,
      triggerLabel: jiraTriggerLabel,
      allowedAccountIds: jiraAllowedAccountIds,
      projects: jiraProjects,
      transitions: jiraTransitions,
      webhook: jiraWebhook,
    },
    teamVisibility,
    repoConfig,
    webhooks: normalizeWebhooks(raw.webhooks),
    workflows: normalizeWorkflowBlocks(raw.workflows),
  };
}

/**
 * `workflows:` — one mapping of options per workflow name. Only the shape is
 * checked here; the keys and values are checked against each workflow's own
 * `options` schema once the workflows are registered
 * (`validateWorkflowOptionBlocks`, at boot).
 */
function normalizeWorkflowBlocks(raw: unknown): Record<string, Record<string, unknown>> {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw new Error("config: `workflows` must be a mapping of workflow name → options");
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, block] of Object.entries(raw)) {
    if (block === null || block === undefined) continue;
    if (!isPlainObject(block)) throw new Error(`config: \`workflows.${name}\` must be a mapping of that workflow's options`);
    out[name] = block;
  }
  return out;
}

/**
 * The trimmed non-empty strings of an array value, or `undefined` when the
 * value isn't an array at all (absent / null / scalar) — so the caller can
 * apply its own default. An explicitly empty array stays empty rather than
 * falling back, so `allowKeys: []` means "a repo may set nothing".
 *
 * Deliberately lenient (unlike {@link stringArray}, which throws): this backs
 * config blocks whose job is to BOUND untrusted input, where a typo should
 * degrade to the documented default rather than take the harness down at boot.
 */
function nonEmptyStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
}

/**
 * `fix.retryableClasses`, validated against the closed {@link DIAGNOSIS_CLASSES}
 * enum: unknown members are DROPPED with a warning rather than kept or fatal.
 *
 * Dropping is the only correct direction — a class we do not recognise cannot
 * be retried — but doing it silently is what made this worth fixing. A typo
 * (`reproducable`) leaves a list that looks configured and behaves as if every
 * diagnosis were terminal: the second dispatch escalates `not-retryable`, the
 * PR gets `requires-human`, and nothing anywhere names the cause (#256).
 *
 * An explicitly EMPTY result is legal and stays empty (retries off for every
 * class), but says so once — it is a big behaviour change to reach by accident.
 * An absent/scalar key returns `undefined` so the caller applies the default.
 */
function diagnosisClassList(raw: unknown): string[] | undefined {
  const names = nonEmptyStringList(raw);
  if (names === undefined) return undefined;
  const unknown = names.filter((n) => !isDiagnosisClass(n));
  if (unknown.length) {
    log.warn("Ignoring unrecognised diagnosis classes in fix.retryableClasses", {
      unknown,
      allowed: DIAGNOSIS_CLASSES,
    });
  }
  const kept = names.filter(isDiagnosisClass);
  if (!kept.length) {
    log.warn(
      "fix.retryableClasses is empty — every diagnosis will escalate " +
        "not-retryable on the second dispatch, and no PR will be retried",
    );
  }
  return kept;
}

/**
 * A finite number > 0, or `undefined` so the caller can apply its own default.
 * Lenient sibling of {@link nonEmptyStringList} for the numeric policy leaves.
 */
function positiveNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

/**
 * A REQUIRED timeout, in seconds: a finite number > 0, or a thrown error naming
 * the key (issue #385). `config/default.yaml` is the single source of every
 * timeout, so "missing" here means the packaged file lost the key or an overlay
 * nulled it — both of which must stop the boot, not resolve to a number buried
 * in code.
 */
function requiredSeconds(raw: unknown, path: string): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  const got = raw === undefined || raw === null ? "the key is missing" : `got ${JSON.stringify(raw)}`;
  throw new Error(
    `Invalid config: ${path} must be a positive number of seconds (${got}). ` +
      `Every timeout is set in config/default.yaml and overridable in the overlay — there is no code default.`,
  );
}

/** As {@link positiveNumber}, but 0 is a legal value rather than a fallback trigger. */
function nonNegativeNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

/**
 * Keys this config once honoured under `review.analysis` and now IGNORES, each
 * with why.
 *
 * Overlay repos and eval overlays may still pin them, so they are ACCEPTED AND
 * IGNORED rather than rejected: this loader reads only the keys it knows, so an
 * unknown leaf was already inert. The warning is so an operator who pinned one
 * learns it stopped meaning anything, instead of believing it is in force.
 */
const REMOVED_ANALYSIS_KEYS: Record<string, string> = {
  // Confidence gates on the attention boundary, removed 2026-09-21 after
  // `finding.confidence` measured AUROC 0.228 [0.171, 0.299] over 516 findings.
  internalFloor: "the attention boundary no longer gates on finding.confidence (AUROC 0.228)",
  thresholds: "the attention boundary no longer gates on finding.confidence (AUROC 0.228)",
  // Units + sites became the only analysis path
  // (docs/plans/pr-review-units-sites.md).
  surveyEngine: "the unit survey is the only survey engine",
  reviewEngine: "the sites engine is the only review engine",
  independentReview: "the sites engine writes findings.json; `review` runs only with the pipeline off or on a light re-review",
  adjudicate: "the adjudicator was removed; the sites engine selects the review",
  jevModel: "jev-classify was removed with the adjudicator",
  admit: "dossier admission was removed with the adjudicator",
  jevTimeoutSeconds: "jev-classify was removed with the adjudicator",
  surveyPasses: "the agent survey fan-out was removed",
};

function warnRemovedAnalysisKeys(analysisRaw: Record<string, unknown>): void {
  const present = Object.keys(REMOVED_ANALYSIS_KEYS).filter((k) => analysisRaw[k] !== undefined);
  if (present.length === 0) return;
  log.warn("review.analysis keys were removed and are ignored", {
    keys: present,
    detail: `${present.map((k) => `${k}: ${REMOVED_ANALYSIS_KEYS[k]}`).join("; ")} — remove these keys from your overlay`,
  });
}

/**
 * A whole number >= 0, or `undefined` so the caller can apply its own default —
 * the same predicate the repo-layer clamp applies (`positiveInt` in
 * `packages/shared/src/repo-config-schema.ts`).
 *
 * Unlike its lenient siblings above this one WARNS on rejection, because the
 * two paths are not symmetric: a repo's bad leaf is reported back through a
 * structured `RepoConfigWarning` the dashboard and CLI render, while an
 * operator's is only ever seen if we say something. `fix.maxAttempts: 2.5`
 * silently becoming the shipped default is the failure this closes (#256).
 */
/** Collapse "absent" and "empty list" to one value, so callers test one state not two. */
function emptyToNull(list: string[] | undefined): string[] | null {
  return list && list.length > 0 ? list : null;
}

function positiveInt(raw: unknown, path: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw;
  log.warn("Ignoring invalid config value — must be a whole number >= 0; falling back to default", {
    path,
    value: raw,
  });
  return undefined;
}

/** De-duplicate a name list, preserving first-seen order (used for unioned lists). */
function uniqueNames(names: string[]): string[] {
  return [...new Set(names)];
}

/**
 * Guard the `sandbox.kubernetes` YAML block field-by-field, keeping only the
 * present, correctly-typed fields — never fills in defaults (that's
 * {@link resolveKubernetesConfig}'s job, so env can still override a value
 * this block leaves unset).
 */
function normalizeKubernetesFileConfig(raw: Record<string, unknown>): Partial<KubernetesConfig> {
  const out: Partial<KubernetesConfig> = {};
  if (typeof raw.namespace === "string" && raw.namespace.trim()) out.namespace = raw.namespace.trim();
  if (typeof raw.image === "string" && raw.image.trim()) out.image = raw.image.trim();
  if (typeof raw.storageClassName === "string" && raw.storageClassName.trim()) {
    out.storageClassName = raw.storageClassName.trim();
  }
  if (typeof raw.workspaceSize === "string" && raw.workspaceSize.trim()) out.workspaceSize = raw.workspaceSize.trim();
  if (typeof raw.runAsUser === "number" && Number.isFinite(raw.runAsUser)) out.runAsUser = raw.runAsUser;
  if (typeof raw.harnessEndpoint === "string" && raw.harnessEndpoint.trim()) {
    out.harnessEndpoint = raw.harnessEndpoint.trim();
  }
  if (typeof raw.harnessNamespace === "string" && raw.harnessNamespace.trim()) {
    out.harnessNamespace = raw.harnessNamespace.trim();
  }
  if (isPlainObject(raw.harnessPodLabels)) {
    out.harnessPodLabels = stringRecord(raw.harnessPodLabels, "kubernetes.harnessPodLabels");
  }
  if (raw.resources !== undefined) out.resources = normalizeKubernetesResources(raw.resources);
  return out;
}

/** `sandbox.kubernetes.resources`: each present quantity validated at load;
 *  absent ones fall through to env/defaults in {@link resolveKubernetesConfig}. */
function normalizeKubernetesResources(raw: unknown): KubernetesResources {
  const base = "sandbox.kubernetes.resources";
  if (!isPlainObject(raw)) throw new Error(`Invalid config: ${base} must be a mapping`);
  const section = (name: "requests" | "limits"): Record<string, string> => {
    const v = raw[name];
    if (v === undefined) return {};
    if (!isPlainObject(v)) throw new Error(`Invalid config: ${base}.${name} must be a mapping`);
    const out: Record<string, string> = {};
    for (const [key, q] of Object.entries(v)) {
      if (key !== "cpu" && key !== "memory" && key !== "ephemeralStorage") {
        throw new Error(`Invalid config: ${base}.${name}.${key} is not one of cpu, memory, ephemeralStorage`);
      }
      const text = typeof q === "number" ? String(q) : q;
      if (typeof text !== "string") throw new Error(`Invalid config: ${base}.${name}.${key} must be a quantity`);
      parseK8sQuantity(text, `${base}.${name}.${key}`);
      out[key] = text.trim();
    }
    return out;
  };
  // Partial at this stage: the resolver fills the gaps.
  return { requests: section("requests"), limits: section("limits") } as unknown as KubernetesResources;
}

function stringRecord(raw: Record<string, unknown>, path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string" || !v) throw new Error(`${path}.${k} must be a non-empty string`);
    out[k] = v;
  }
  return out;
}

function stringArray(raw: unknown, path: string): string[] {
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string" || !v)) {
    throw new Error(`${path} must be an array of non-empty strings`);
  }
  return raw as string[];
}

function optionalBoolean(raw: unknown, path: string): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "boolean") throw new Error(`${path} must be true or false`);
  return raw;
}

function optionalStringArray(raw: unknown, path: string): string[] {
  if (raw === undefined || raw === null) return [];
  return stringArray(raw, path);
}

/**
 * `review.analysis` needs a workspace the HARNESS can read and write: the
 * in-process `survey-units` phase reads `units.json` from the host checkout and
 * writes one response per unit back into it for the sandboxed `units-ingest`.
 * A backend with no host checkout ({@link HOST_READABLE_WORKSPACE}, i.e.
 * `kubernetes`) would survey nothing on every review, so the combination is
 * refused at startup, naming both keys — a boot error an operator sees once
 * beats a degraded review on every run. (The repo layer cannot reach this:
 * `review.analysis` is operator-only.)
 */
export function assertReviewAnalysisSupported(enabled: boolean, backend: SandboxBackend): void {
  if (!enabled || HOST_READABLE_WORKSPACE[backend]) return;
  throw new Error(
    `review.analysis.enabled is not supported on the ${backend} sandbox backend — the survey-units ` +
      "phase reads and writes the workspace from the harness, and this backend has no host checkout. " +
      `Set review.analysis.enabled: false, or use a backend with a host-readable workspace ` +
      `(${(Object.keys(HOST_READABLE_WORKSPACE) as SandboxBackend[]).filter((b) => HOST_READABLE_WORKSPACE[b]).join(", ")}).`,
  );
}

/**
 * Which sandbox profiles (issue #179) the backend can honour, checked at load.
 *
 * - `kubernetes` pulls every image from a registry, so a `tools`/`apt` profile
 *   (built on a docker host by `lastlight server update`, never pushed) has no
 *   image there: fail the boot naming it rather than fail every phase.
 * - `gondolin` / `none` / `smol` run no container image at all: warn once and
 *   run stock, the same way they treat dependency services.
 */
export function assertSandboxProfilesSupported(cfg: SandboxProfilesConfig, backend: SandboxBackend): void {
  const names = Object.keys(cfg.profiles);
  if (names.length === 0) return;
  if (backend === "kubernetes") {
    const built = names.filter((n) => !cfg.profiles[n]!.image);
    if (built.length > 0) {
      throw new Error(
        `Invalid config: sandbox.profiles.${built[0]} is built on the host (tools/apt), which the kubernetes ` +
          `backend cannot run: give it an image: your cluster can pull (${built.join(", ")}).`,
      );
    }
    return;
  }
  if (backend !== "docker") {
    log.warn("sandbox profiles need the docker or kubernetes backend; every run uses the stock sandbox", {
      backend,
      profiles: names,
    });
  }
}

function sandboxBackend(raw: unknown, path: string): SandboxBackend {
  if (raw === "gondolin" || raw === "docker" || raw === "smol" || raw === "none" || raw === "kubernetes") return raw;
  throw new Error(`${path} must be one of gondolin, docker, smol, none, kubernetes`);
}

function buildAssetsLocation(raw: unknown, path: string): BuildAssetsLocation {
  // Absent → default to repo mode (current behaviour). An explicit bad value
  // is a config error worth surfacing loudly.
  if (raw === undefined || raw === null) return "repo";
  if (raw === "repo" || raw === "server") return raw;
  throw new Error(`${path} must be one of repo, server`);
}

/**
 * Normalize the `providers:` block — a map of model-spec prefix → endpoint
 * override (issue #373). Shape-only: URL/api validation happens in
 * `resolveProviderRegistry` so the CLI's offline validator and the server agree.
 */
/** The env keys the `providers:` block adds or moves: each override's `envKey`, and a custom prefix's default. */
function providerEnvKeys(providers: ProviderOverrides): string[] {
  const out: string[] = [];
  for (const [prefix, o] of Object.entries(providers)) {
    if (o.envKey) out.push(o.envKey);
    else if (!providerByPrefix(prefix)) out.push(defaultProviderEnvKey(prefix));
  }
  return out;
}

function normalizeProviderOverrides(raw: unknown): ProviderOverrides {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, ProviderOverride> = {};
  for (const [prefix, value] of Object.entries(raw)) {
    if (!isPlainObject(value)) {
      throw new Error(`providers.${prefix} must be a map (baseUrl, api, envKey, host, …)`);
    }
    const entry: Record<string, unknown> = {};
    for (const key of ["baseUrl", "api", "envKey", "host", "displayName", "fastModel", "sampleModel", "sessionHeader"]) {
      const v = value[key];
      if (typeof v === "string" && v.trim()) entry[key] = v.trim();
      else if (v !== undefined && v !== null) {
        throw new Error(`providers.${prefix}.${key} must be a non-empty string`);
      }
    }
    for (const key of ["contextWindow", "maxTokens"]) {
      const v = value[key];
      if (typeof v === "number" && Number.isInteger(v) && v > 0) entry[key] = v;
      else if (v !== undefined && v !== null) {
        throw new Error(`providers.${prefix}.${key} must be a positive integer`);
      }
    }
    const headers = value.headers;
    if (isPlainObject(headers)) {
      for (const [name, v] of Object.entries(headers)) {
        // YAML reads `x-flag: 1` as a number; demanding quotes keeps the value
        // byte-exact rather than whatever String() makes of a float or a date.
        if (typeof v !== "string") {
          throw new Error(`providers.${prefix}.headers.${name} must be a string (quote it in YAML)`);
        }
      }
      entry.headers = headers;
    } else if (headers !== undefined && headers !== null) {
      throw new Error(`providers.${prefix}.headers must be a map of header name → value`);
    }
    const sandboxGateway = value.sandboxGateway;
    if (typeof sandboxGateway === "boolean") entry.sandboxGateway = sandboxGateway;
    else if (sandboxGateway !== undefined && sandboxGateway !== null) {
      throw new Error(`providers.${prefix}.sandboxGateway must be true or false`);
    }
    out[prefix] = entry as ProviderOverride;
  }
  return out;
}

/**
 * `sandboxGateway` hides a provider's key behind the docker model-gateway
 * sidecar. smol and kubernetes have no such sidecar, and handing them the key
 * anyway would break the promise the flag makes, so the boot fails instead.
 * gondolin and none call the provider host-side, where the key already lives.
 */
function assertSandboxGatewaySupported(providers: ProviderOverrides, backend: SandboxBackend): void {
  if (backend !== "smol" && backend !== "kubernetes") return;
  const gated = Object.entries(providers).filter(([, o]) => o.sandboxGateway === true).map(([p]) => p);
  if (gated.length === 0) return;
  throw new Error(
    `providers.${gated[0]}.sandboxGateway is only supported on the docker backend (sandbox.backend is ` +
      `"${backend}"). Remove it, or run the docker backend.`,
  );
}

function parseBool(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/**
 * Materialize all env-var config overrides into one partial tree shaped like
 * the YAML layers, so the precedence resolver can apply them uniformly. This is
 * the single home for env→path knowledge (legacy OPENCODE_* aliases included).
 * `otel.collectorHosts` (union) and `approval` (wholesale replace) are handled
 * separately in loadConfig because their merge semantics differ from the
 * resolver's key-by-key precedence.
 */
function buildEnvConfigLayer(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const layer: Record<string, unknown> = {};

  // models: scalar default first, then the JSON map applied on top — so an
  // explicit `default` key in LASTLIGHT_MODELS wins over LASTLIGHT_MODEL, with
  // no post-merge re-parse.
  const models: Record<string, string> = {};
  const modelDefault = env.LASTLIGHT_MODEL || env.OPENCODE_MODEL;
  if (modelDefault) models.default = modelDefault;
  applyJsonStringMap(models, env.LASTLIGHT_MODELS || env.OPENCODE_MODELS, "LASTLIGHT_MODELS");
  if (Object.keys(models).length) layer.models = models;

  // providers: the per-provider `<PREFIX>_BASE_URL` vars first (ANTHROPIC_BASE_URL,
  // OPENAI_BASE_URL, … — the names the vendor SDKs already use), then the
  // LASTLIGHT_PROVIDERS JSON map on top, which is the only env route that can
  // declare a provider the registry has never heard of. Both merge PER PREFIX
  // with the config file rather than replacing the block, so a deployment can
  // keep its custom provider in config.yaml and move one endpoint from the env.
  const providers: Record<string, Record<string, unknown>> = {};
  for (const [prefix, override] of Object.entries(providerOverridesFromEnv(env))) {
    providers[prefix] = { ...override };
  }
  applyJsonProviderMap(providers, env.LASTLIGHT_PROVIDERS, "LASTLIGHT_PROVIDERS");
  if (Object.keys(providers).length) layer.providers = providers;

  // variants: catch-all default, then per-task JSON map (non-empty values only).
  const variants: Record<string, string> = {};
  const variantDefault = (env.LASTLIGHT_THINKING || env.OPENCODE_VARIANT || "").trim();
  if (variantDefault) variants.default = variantDefault;
  applyJsonStringMap(variants, env.LASTLIGHT_THINKINGS || env.OPENCODE_VARIANTS, "LASTLIGHT_THINKINGS", true);
  if (Object.keys(variants).length) layer.variants = variants;

  const sandbox: Record<string, unknown> = {};
  const backend = (env.LASTLIGHT_SANDBOX || "").trim().toLowerCase();
  if (
    backend === "gondolin" ||
    backend === "docker" ||
    backend === "smol" ||
    backend === "none" ||
    backend === "kubernetes"
  ) {
    sandbox.backend = backend;
  } else if (backend) {
    log.warn("Unknown LASTLIGHT_SANDBOX value — using the file/default backend", { value: backend });
  }
  if (env.MAX_TURNS) sandbox.maxTurns = parseInt(env.MAX_TURNS, 10);
  const modelGateway = (env.LASTLIGHT_MODEL_GATEWAY || "").trim();
  if (modelGateway) sandbox.modelGateway = parseBool(modelGateway);
  if (Object.keys(sandbox).length) layer.sandbox = sandbox;

  const buildAssetsLoc = (env.LASTLIGHT_BUILD_ASSETS || "").trim().toLowerCase();
  if (buildAssetsLoc === "repo" || buildAssetsLoc === "server") {
    layer.buildAssets = { location: buildAssetsLoc };
  } else if (buildAssetsLoc) {
    log.warn("Unknown LASTLIGHT_BUILD_ASSETS value — using the file/default location", { value: buildAssetsLoc });
  }

  // State DB slots. They ride the generic resolver, so they also read as `env`
  // in the dashboard's /config provenance tree. The URL is the one env value
  // here that can carry a credential — `redactPublic` masks it by VALUE, so it
  // is safe in that tree; see SENSITIVE_KEY_RE.
  const database: Record<string, unknown> = {};
  const databaseUrl = (env.DATABASE_URL || "").trim();
  if (databaseUrl) database.url = databaseUrl;
  const databaseDriver = (env.DATABASE_DRIVER || "").trim().toLowerCase();
  if (isPgDriver(databaseDriver)) {
    database.driver = databaseDriver;
  } else if (databaseDriver) {
    log.warn("Unknown DATABASE_DRIVER value — falling back to the URL heuristic", {
      value: databaseDriver,
      expected: PG_DRIVERS.join(" | "),
    });
  }
  const databasePoolMax = parseInt((env.DATABASE_POOL_MAX || "").trim(), 10);
  if (Number.isFinite(databasePoolMax) && databasePoolMax > 0) database.poolMax = databasePoolMax;
  if (Object.keys(database).length) layer.database = database;

  // Core-version pin override (CI can set this instead of editing config.yaml).
  const coreVersion = (env.LASTLIGHT_CORE_VERSION || "").trim();
  if (coreVersion) layer.deploy = { version: coreVersion };

  const otel: Record<string, unknown> = {};
  setBoolEnv(otel, "enabled", env.LASTLIGHT_OTEL_ENABLED);
  const serviceName = env.LASTLIGHT_OTEL_SERVICE_NAME?.trim() || env.OTEL_SERVICE_NAME?.trim();
  if (serviceName) otel.serviceName = serviceName;
  setBoolEnv(otel, "includeContent", env.LASTLIGHT_OTEL_INCLUDE_CONTENT);
  setBoolEnv(otel, "forwardToSandbox", env.LASTLIGHT_OTEL_FORWARD_TO_SANDBOX);
  setBoolEnv(otel, "strict", env.LASTLIGHT_OTEL_STRICT);
  setBoolEnv(otel, "metrics", env.LASTLIGHT_OTEL_METRICS_ENABLED);
  if (Object.keys(otel).length) layer.otel = otel;

  // Feedback signals (issue #255). The two switches are separate on purpose —
  // `LASTLIGHT_FEEDBACK_GITHUB` turns on the poller (the part that costs API
  // calls) without touching the free, event-driven Slack half.
  const feedback: Record<string, unknown> = {};
  setBoolEnv(feedback, "enabled", env.LASTLIGHT_FEEDBACK_ENABLED);
  setBoolEnv(feedback, "github", env.LASTLIGHT_FEEDBACK_GITHUB);
  setBoolEnv(feedback, "otel", env.LASTLIGHT_FEEDBACK_OTEL);
  if (env.LASTLIGHT_FEEDBACK_WINDOW_DAYS) {
    feedback.windowDays = parseInt(env.LASTLIGHT_FEEDBACK_WINDOW_DAYS, 10);
  }
  if (Object.keys(feedback).length) layer.feedback = feedback;

  const concurrency: Record<string, unknown> = {};
  if (env.MAX_CONCURRENT_WORKFLOWS) concurrency.maxWorkflows = parseInt(env.MAX_CONCURRENT_WORKFLOWS, 10);
  if (env.MAX_QUEUE_WAIT_MS) concurrency.maxQueueWaitMs = parseInt(env.MAX_QUEUE_WAIT_MS, 10);
  if (Object.keys(concurrency).length) layer.concurrency = concurrency;

  if (env.GITHUB_APP_BOT_NAME) layer.botName = env.GITHUB_APP_BOT_NAME;
  if (env.BOOTSTRAP_LABEL) layer.bootstrap = { label: env.BOOTSTRAP_LABEL };
  if (env.LASTLIGHT_HOLD_LABEL) layer.hold = { label: env.LASTLIGHT_HOLD_LABEL };
  if (env.EXPLORE_DEFAULT_REPO) layer.explore = { defaultRepo: env.EXPLORE_DEFAULT_REPO };
  if (env.REVIEW_POSTS_CHECK !== undefined && env.REVIEW_POSTS_CHECK !== "") {
    layer.review = { postsCheck: parseBool(env.REVIEW_POSTS_CHECK) };
  }

  return layer;
}

/** Set a boolean key only when the env var is present and non-empty. */
function setBoolEnv(target: Record<string, unknown>, key: string, raw: string | undefined): void {
  if (raw !== undefined && raw !== "") target[key] = parseBool(raw);
}

/** Merge a JSON object env var's string entries into a target map. */
function applyJsonStringMap(
  target: Record<string, string>,
  raw: string | undefined,
  label: string,
  requireNonEmpty = false,
): void {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string" && (!requireNonEmpty || value.length > 0)) target[key] = value;
      }
    }
  } catch (err: any) {
    log.warn("Invalid JSON env var", { label, err });
  }
}

/**
 * Merge a `LASTLIGHT_PROVIDERS` JSON map (`{"acme":{"baseUrl":"…"}}`) into the
 * env layer, per prefix. Sibling of {@link applyJsonStringMap}; separate because
 * the values here are objects, not strings. Invalid JSON warns and is ignored —
 * the same posture as every other JSON env var — while a well-formed but
 * unusable override still fails loudly later, in `resolveProviderRegistry`.
 */
function applyJsonProviderMap(
  target: Record<string, Record<string, unknown>>,
  raw: string | undefined,
  label: string,
): void {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) {
      log.warn("Env var must be a JSON object of prefix → override", { label });
      return;
    }
    for (const [prefix, value] of Object.entries(parsed)) {
      if (!isPlainObject(value)) {
        log.warn("Ignoring non-object provider override", { label, prefix });
        continue;
      }
      target[prefix] = { ...(target[prefix] ?? {}), ...value };
    }
  } catch (err: any) {
    log.warn("Invalid JSON env var", { label, err });
  }
}

function normalizeOtelFileConfig(raw: Record<string, unknown>): OtelConfig {
  return {
    enabled: raw.enabled === true,
    serviceName: typeof raw.serviceName === "string" && raw.serviceName.trim() ? raw.serviceName.trim() : "lastlight",
    includeContent: raw.includeContent === true,
    forwardToSandbox: raw.forwardToSandbox === false ? false : true,
    strict: raw.strict === true,
    metrics: raw.metrics === false ? false : true,
    collectorHosts: parseCollectorHosts(raw.collectorHosts, "otel.collectorHosts"),
  };
}

function parseCollectorHosts(raw: unknown, path: string): string[] {
  if (raw === undefined || raw === null || raw === "") return [];
  const values = Array.isArray(raw) ? raw : String(raw).split(",");
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") throw new Error(`${path} must contain only strings`);
    const host = normalizeAllowlistHost(value);
    if (host) out.push(host);
  }
  return Array.from(new Set(out));
}

export function parseOtelCollectorHostsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return parseCollectorHosts([
    env.OTEL_EXPORTER_OTLP_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
  ].filter(Boolean), "OTEL_EXPORTER_OTLP_*_ENDPOINT");
}

function resolvePublicUrl(): string | undefined {
  const explicit = process.env.PUBLIC_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const domain = process.env.DOMAIN?.trim();
  if (domain) return `https://${domain.replace(/\/+$/, "")}`;
  return undefined;
}

function parseApprovalGates(): Record<string, boolean> {
  const raw = process.env.APPROVAL_GATES || "";
  const map: Record<string, boolean> = {};
  for (const name of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    map[name] = true;
  }
  return map;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Required environment variable not set: ${name}`);
  return value;
}

export function resolveModel(models: ModelConfig, taskType: string): string {
  return models[taskType] || models.default;
}

export function resolveVariant(variants: VariantConfig, taskType: string): string | undefined {
  return variants[taskType] || variants.default;
}

/** Hardcoded fallback for every {@link KubernetesConfig} field, used only when
 *  neither an env override nor the runtime `sandbox.kubernetes` block supplies
 *  a value. The image is registry-qualified (nearform's `publish.yml` pushes
 *  it to GHCR) — the `kubernetes` backend runs on a real cluster, which can't
 *  resolve the docker-local `lastlight-sandbox:latest` tag the other backends
 *  use. `storageClassName` defaults to `""`, which {@link buildPvcManifest}
 *  (`sandbox/k8s/pvc.ts`) omits from the PVC spec so k8s falls back to the
 *  cluster's annotated default StorageClass — any cluster-specific class
 *  (e.g. a fork's `truenas-iscsi`) is set via `LASTLIGHT_K8S_STORAGE_CLASS`
 *  or the `sandbox.kubernetes.storageClassName` overlay key. */
const K8S_DEFAULTS: KubernetesConfig = {
  namespace: "lastlight-sandboxes",
  image: "ghcr.io/nearform/lastlight-sandbox:latest",
  storageClassName: "",
  workspaceSize: "5Gi",
  runAsUser: 10001,
  harnessEndpoint: "http://lastlight.lastlight.svc.cluster.local:8644",
  harnessNamespace: "lastlight",
  harnessPodLabels: { "app.kubernetes.io/name": "lastlight" },
  forwarderImage: "alpine/socat:latest",
  // Memory matches the docker backend's default `--memory 8g`; ephemeral
  // storage bounds what one run can write to the node's disk (container
  // layer, logs, emptyDir volumes).
  resources: {
    requests: { cpu: "250m", memory: "512Mi", ephemeralStorage: "1Gi" },
    limits: { memory: "8Gi", ephemeralStorage: "10Gi" },
  },
};

const K8S_QUANTITY_RE = /^([0-9]+(?:\.[0-9]+)?)(m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/;
const K8S_QUANTITY_SCALE: Record<string, number> = {
  "": 1, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60,
};

/** Parse a Kubernetes quantity ("250m", "8Gi", "2") to a number, or throw naming `path`. */
function parseK8sQuantity(raw: string, path: string): number {
  const m = K8S_QUANTITY_RE.exec(raw.trim());
  if (!m) throw new Error(`Invalid config: ${path} must be a Kubernetes quantity (e.g. "500m", "8Gi"), got "${raw}"`);
  return Number(m[1]) * K8S_QUANTITY_SCALE[m[2] ?? ""]!;
}

/** Check every quantity parses and no limit sits below its request (the API
 *  server would refuse every pod). */
function assertKubernetesResources(r: KubernetesResources): void {
  for (const key of ["cpu", "memory", "ephemeralStorage"] as const) {
    const request = parseK8sQuantity(r.requests[key], `sandbox.kubernetes.resources.requests.${key}`);
    const limitRaw = r.limits[key];
    if (limitRaw === undefined) continue;
    const limit = parseK8sQuantity(limitRaw, `sandbox.kubernetes.resources.limits.${key}`);
    if (limit < request) {
      throw new Error(
        `Invalid config: sandbox.kubernetes.resources ${key === "ephemeralStorage" ? "ephemeral-storage" : key} ` +
          `limit ${limitRaw} is below its request ${r.requests[key]}`,
      );
    }
  }
}

/** A quantity from the environment, validated, or undefined when unset. */
function envQuantity(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  parseK8sQuantity(raw, name);
  return raw;
}

/** Parse a `k=v,k=v` env string into a label map; empty/malformed → `undefined`
 *  so callers fall through to the runtime block, then {@link K8S_DEFAULTS}. */
function parseLabels(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const [k, v] = pair.split("=").map((s) => s.trim());
    if (k && v) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Resolve the `kubernetes` sandbox backend's config: env override → the
 * runtime `sandbox.kubernetes` block (if config has been loaded) → hardcoded
 * defaults. `getRuntimeConfig()` returns `undefined` rather than throwing
 * when no config is loaded, so this is safe to call from tests or any code
 * path that runs before `loadConfig()`.
 */
export function resolveKubernetesConfig(): KubernetesConfig {
  const k = getRuntimeConfig()?.kubernetes ?? {};
  const runAsUserEnv = parseInt(process.env.LASTLIGHT_K8S_RUN_AS_USER ?? "", 10);
  return {
    namespace: process.env.LASTLIGHT_K8S_NAMESPACE ?? k.namespace ?? K8S_DEFAULTS.namespace,
    image: process.env.K8S_SANDBOX_IMAGE ?? k.image ?? K8S_DEFAULTS.image,
    storageClassName:
      process.env.LASTLIGHT_K8S_STORAGE_CLASS ?? k.storageClassName ?? K8S_DEFAULTS.storageClassName,
    workspaceSize:
      process.env.LASTLIGHT_K8S_WORKSPACE_SIZE ?? k.workspaceSize ?? K8S_DEFAULTS.workspaceSize,
    runAsUser: Number.isFinite(runAsUserEnv) ? runAsUserEnv : (k.runAsUser ?? K8S_DEFAULTS.runAsUser),
    forwarderImage:
      process.env.LASTLIGHT_K8S_FORWARDER_IMAGE ?? k.forwarderImage ?? K8S_DEFAULTS.forwarderImage,
    harnessEndpoint:
      process.env.LASTLIGHT_K8S_HARNESS_ENDPOINT ??
      k.harnessEndpoint ??
      K8S_DEFAULTS.harnessEndpoint,
    harnessNamespace:
      process.env.LASTLIGHT_K8S_HARNESS_NAMESPACE ??
      k.harnessNamespace ??
      K8S_DEFAULTS.harnessNamespace,
    harnessPodLabels:
      parseLabels(process.env.LASTLIGHT_K8S_HARNESS_POD_LABELS) ??
      k.harnessPodLabels ??
      K8S_DEFAULTS.harnessPodLabels,
    resources: resolveKubernetesResources(k.resources),
  };
}

/** Merge the resources field-by-field: env (limits only) → YAML → defaults. */
function resolveKubernetesResources(file: Partial<KubernetesResources> | undefined): KubernetesResources {
  const d = K8S_DEFAULTS.resources;
  const cpuLimit = envQuantity("LASTLIGHT_K8S_CPU_LIMIT") ?? file?.limits?.cpu ?? d.limits.cpu;
  const resources: KubernetesResources = {
    requests: { ...d.requests, ...file?.requests },
    limits: {
      ...(cpuLimit !== undefined ? { cpu: cpuLimit } : {}),
      memory: envQuantity("LASTLIGHT_K8S_MEMORY_LIMIT") ?? file?.limits?.memory ?? d.limits.memory,
      ephemeralStorage:
        envQuantity("LASTLIGHT_K8S_EPHEMERAL_STORAGE_LIMIT") ??
        file?.limits?.ephemeralStorage ??
        d.limits.ephemeralStorage,
    },
  };
  assertKubernetesResources(resources);
  return resources;
}

/**
 * Resolved GitHub auth, discriminated by mechanism. GitHub App wins when
 * configured; the PAT is a fallback. `undefined` means no GitHub auth at all
 * (chat-only mode). Keeps the App-vs-token precedence in one place so every
 * construction site (chat tools, harness client) branches identically.
 */
export type ResolvedGithubAuth =
  | { kind: "app"; appId: string; privateKeyPath: string; installationId?: string }
  | { kind: "token"; token: string };

export function resolveGithubAuth(
  config: Pick<LastLightConfig, "githubApp" | "githubToken">,
): ResolvedGithubAuth | undefined {
  if (config.githubApp) return { kind: "app", ...config.githubApp };
  if (config.githubToken) return { kind: "token", token: config.githubToken };
  return undefined;
}
