---
title: "Configuration"
order: 2
description: "Every env var the harness reads, the typed config schema, the default/overlay/env/repo layer precedence, the per-repository .lastlight/ layer and its operator bounds, model and variant overrides, sandbox backend selection, approval-gate enablement, secrets layout, and the STATE_DIR tree."
---

## Purpose

Configuration is the single source of truth for every runtime knob.
Every other component reads from the typed `LastLightConfig` value the
harness loads at boot; other spec pages cite this one rather than
redocumenting env vars locally.

The config layer's job is to parse the environment, validate the
non-negotiable bits (the GitHub App PEM, if present, must exist and
parse), apply defaults, and expose a typed object the rest of the
process consumes. Malformed JSON inputs (`LASTLIGHT_MODELS`, etc.) log a
warning and fall back — they don't crash boot.

## Schema

```ts
interface LastLightConfig {
  port: number;
  webhookSecret: string;
  botName: string;                        // GitHub App slug (no [bot]); default "last-light".
                                          // Derives the @mention handle, botLogin, and git author.
  botLogin: string;                       // "<botName>[bot]" unless BOT_LOGIN overrides
  dbPath: string;
  database: {                             // state DB. url: libsql-style (file:/:memory:) OR postgres://
    url?: string;                         //   absent = file: + dbPath
    driver?: "pg" | "neon";               //   postgres only; absent = auto-detect from the host
    poolMax?: number;                     //   postgres only; default 10
  };
  durable: {                              // durable-workflow run state (#435) — src/storage/
    blobStore:
      | { adapter: "local"; root: string | null }   // null = $STATE_DIR/blobs
      | { adapter: "s3"; bucket: string; region?: string; endpoint?: string;
          prefix?: string; forcePathStyle: boolean }; // credentials are env-only
    retentionDays: number;                //   whole days ≥ 1; default 90
    gateTimeoutHours: number | null;      //   > 0, or null = durable gates never expire (default)
    enabled: boolean;                     //   boot the durable-workflow runtime; default false
  };
  overlayDir?: string;                    // resolved $LASTLIGHT_OVERLAY_DIR, if set
  builtInRoot: string;                    // packaged asset root (parent of config/default.yaml)
  stateDir: string;
  sandboxDir: string;                     // $STATE_DIR/sandboxes
  sessionsDir: string;
  model: string;                          // provider/model, e.g. "anthropic/claude-sonnet-5-5"
  models: ModelConfig;                    // { default: string; [taskType: string]: string }
  providers: ProviderOverrides;           // prefix → { baseUrl?, api?, envKey?, host?, … }
                                          //   endpoint overrides; {} = every provider on its vendor default
  variants: VariantConfig;                // { default?: string; [taskType: string]: string | undefined }
  maxTurns: number;
  sandbox: SandboxBackend;                // "gondolin" | "docker" | "smol" | "none" | "kubernetes"
  kubernetes?: Partial<KubernetesConfig>; // the `sandbox.kubernetes` block, normalized
  sandboxEgress: { allowHosts: string[]; openResolverUrl: string }; // `sandbox.egress.allowHosts` (validated + normalised; [] = none) + the open firewall's DoH resolver
  sandboxProfiles?: SandboxProfilesConfig; // `sandbox.profiles` / `defaultProfile` / `repoProfiles`, validated
  buildAssets: "repo" | "server";         // where build handoff docs live
  buildAssetsDir: string;                  // server-mode store root ($STATE_DIR/build-assets)
  deploy: { version: string | null };      // core-version pin (git tag/ref) or null = track main
  managedRepos: string[];                 // empty = source the list from the App installation
  requireRepoApproval: boolean;           // true = only approved repos get work, even with an empty list
  disabled: DisabledConfig;               // { workflows, crons, prompts, skills, agentContext }: string[]
  crons: CronsConfig;                     // { enable: string[]; disable: string[] } — cron participation
  otel: OtelConfig;                       // OpenTelemetry export (off by default)
  publicConfig: PublicConfigBundle;       // redacted default/overlay/merged + provenance, for the dashboard
  githubApp?: {
    appId: string;
    privateKeyPath: string;
    installationId?: string;              // legacy seed only — installations are DISCOVERED
  };
  githubToken?: string;                   // PAT fallback — ONLY when no App is configured
  slack?: SlackConfig;
  jira?: JiraConfig;                      // Jira connector (#501); present only when enabled + JIRA_* set
  approval?: Record<string, boolean>;     // gate-name → enabled
  bootstrapLabel: string;
  holdLabel: string;                      // the HOLD label — a human applies it to stop Last Light
  exploreDefaultRepo?: string;
  publicUrl?: string;
  reviewPostsCheck: boolean;              // `review.postsCheck`, flattened — predates the block below
  review: ReviewConfig;                   // when pr-review runs, + the draft/label rules
  autonomy: AutonomyConfig;               // the label-driven software-factory pipeline; OPERATOR-ONLY but for a repo's `autonomy.gates`,
                                          // and inert until `autonomy.repos` names a repo
  fix: FixConfig;                         // retry budgets for the PR_FIX_SHAPED workflows
  dependencies: DependenciesConfig;       // major-bump auto-merge policy
  triageLimits: { perAuthorPerHour: number; perRepoPerHour: number }; // the same caps on issue-started `issue-triage` runs (default 5 / 30)
  reviewLimits: { perAuthorPerHour: number; perRepoPerHour: number }; // caps on `pr-review` runs of fork PRs (default 10 / 60)
  answerLimits: {                         // caps on issue-started `answer` runs (0 = off)
    perAuthorPerHour: number;             //   per issue author per repo, last hour (default 3)
    perRepoPerHour: number;               //   per repo, last hour (default 20)
  };
  concurrency: {                          // global sandbox-run concurrency cap
    maxWorkflows: number;                 //   max runs executing at once (default 4)
    maxQueueWaitMs: number;               //   TTL before a queued run is dropped (default 1 hr)
  };
  cleanup: { sandbox: SandboxCleanupConfig };  // sandbox-workspace reaping
  feedback: FeedbackConfig;               // reaction-derived eval signals
  teamVisibility: TeamVisibilityConfig;   // per-repo dashboard visibility from GitHub teams
  repoConfig: RepoConfigPolicy;           // operator bounds on the per-repository layer
}

interface TeamVisibilityConfig {
  enabled: boolean;                       // OFF by default — needs the App's org Members: read
  ttlMinutes: number;                     // how long a resolved answer is reused (default 60)
  maxTeamsPerUser: number;                // more teams than this ⇒ fail open (default 50)
  maxPagesPerTeam: number;                // 100 repos/page; a bigger grant ⇒ fail open (default 20)
  maxRequestsPerResolve: number;          // ceiling for one cache miss (default 60)
}

interface OtelConfig {
  enabled: boolean;                       // master switch (LASTLIGHT_OTEL_ENABLED)
  serviceName: string;                    // OTEL service.name (default "lastlight")
  includeContent: boolean;                // attach prompt/message/tool content (default false)
  forwardToSandbox: boolean;              // also emit telemetry from inside the sandbox (default true)
  strict: boolean;                        // throw on OTEL init failure instead of warning (default false)
  metrics: boolean;                       // export OTLP metrics (default true; false = traces only)
  collectorHosts: string[];               // extra collector hosts for the gondolin egress allowlist
}

interface SlackConfig {
  botToken: string;
  mode: "webhook" | "socket";             // auto: webhook when a signing secret is set, else socket
  appToken?: string;                      // required only for socket mode
  signingSecret?: string;                 // required only for webhook mode
  allowedUsers: string[];
  deliveryChannel?: string;                // last-resort channel (SLACK_DELIVERY_CHANNEL)
  repoChannels: Record<string, string>;    // "owner/repo" -> channel id (overlay `slack.repoChannels`)
  allowedRepoChannels: Record<string, string[]>; // "owner/repo" | "owner" | "*" -> channels a repo's own config may name
}

interface JiraConfig {                      // the Jira connector (#501); present only when enabled + JIRA_* set
  siteUrl: string;                         // JIRA_SITE_URL (no trailing slash)
  cloudId?: string;                        // JIRA_CLOUD_ID — scoped-token gateway only; absent for a classic token
  email: string;                           // JIRA_EMAIL \ basic auth for the bot account
  apiToken: string;                        // JIRA_API_TOKEN /
  webhookSecret: string;                   // JIRA_WEBHOOK_SECRET — HMAC secret the webhook is signed with
  triggerLabel: string;                    // Jira label that opts a ticket in (default `lastlight`); whitespace or a [bracketed] whole fails the boot
  allowedAccountIds: string[];             // accountIds allowed to trigger/comment/approve; EMPTY = nobody
  projects: Record<string, { repo: string; components?: Record<string, string> }>;
  transitions: { started?: string; prOpened?: string; merged?: string };  // target STATUS names a build's ticket moves to (engine/jira/sync.ts); each optional
  webhook: { url: string | null; name: string | null };  // the webhook `jira webhook sync` manages; both or neither
}

interface DigestConfig {                   // the weekly repo digest; operator-only
  windowDays: number;                      // how far back a digest looks (default 7)
  narrative: boolean;                      // spend one cheap model call summarizing the week (default true)
  maxItems: number;                        // cap on the escalation list (default 5)
  listItems: number;                       // cap on each content list — merged PRs, issues opened/closed (default 8, max 25)
  detailItems: number;                     // how many items' text the summariser reads (default 25, max 60)
}

interface SandboxCleanupConfig {
  enabled: boolean;                       // master switch for the TTL/LRU sweep (default true)
  reapOnCompletion: boolean;              // reap an ephemeral workspace on terminal success (default true)
  sweepSchedule: string;                  // cron expr for the backstop sweep (default "0 * * * *")
  retentionHours: number;                 // sweep dirs older than this (default 12)
  maxDirs: number;                        // LRU cap on workspace dirs (default 40)
}

interface FeedbackConfig {                // issue #255 — operator-only, never repo-settable
  enabled: boolean;                       // master switch; Slack signals are live (default true)
  github: boolean;                        // opt into the GitHub reaction poller (default FALSE)
  pollSchedule: string;                   // cron expr for that poller (default "*/30 * * * *")
  windowDays: number;                     // how long an anchor stays pollable (default 14)
  maxAnchorsPerTick: number;              // hard budget: /100 = GraphQL requests (default 500)
  retentionDays: number;                  // anchors pruned past this; signals kept (default 90)
  otel: boolean;                          // export each signal onto the run's trace (default true)
}

interface CronsConfig {                   // valid at EVERY layer (default / overlay / repo)
  enable: string[];
  disable: string[];                      // the legacy `disabled.crons` list is unioned in here
}

interface ReviewConfig {                  // when a pr-review run is triggered
  postsCheck: boolean;                    // post the `last-light/review` Check Run
  placeholderCheck: boolean;              // with postsCheck: also post the queued/neutral placeholder of a DEFERRED review (default true); operator-only
  sweepPendingGraceMinutes: number;       // the sweep reviews a still-pending head only once CI has been pending this long (default 60; 0 = no grace); operator-only
  trigger: "eager" | "after-checks" | "on-request";
  requestLabel: string | null;            // the label that asks for one in `on-request`
  skipDraft: boolean;                     // skip draft PRs
  generatedPaths: string[];               // derived paths — a push touching only these earns no re-review
  skipUnchangedDiff: boolean;             // skip a re-review whose three-dot diff is byte-identical to the reviewed one
  triage: ReviewTriageConfig;             // the depth-triage phase; ON by default, operator-only; skipped when `analysis` is on (issue #429)
  analysis: ReviewAnalysisConfig;         // the review evidence pipeline; OFF by default, operator-only
  risk: ReviewRiskConfig;                 // risk tiers for the pipeline (issue #429); repo-settable, FREE
}

interface ReviewRiskConfig {              // issue #429 — read by code-facts `units --risk-rules`
  rules: { glob: string; tier: "low" | "medium" | "high" | "critical" }[];
                                          // first match wins; code-facts `risk.ts` glob semantics (no `/` ⇒ basename anywhere).
                                          // Built-in rules always apply AFTER these: prose, tests, generated → low;
                                          // migrations, schema, SQL, auth, crypto, billing, CI → high; else medium.
                                          // A unit is raised at most one tier by a security/state obligation or
                                          // ≥5 non-test callers outside the diff. Weighs site ranking, the re-review
                                          // gate (a `low` unit never re-opens) and coverage — never what is surveyed
}

interface ReviewTriageConfig {            // issue #378 — how much review a RE-review is owed
  enabled: boolean;                       // run the triage phase on a re-review (default true)
  timeoutSeconds: number;                 // phase timeout; the pass reads a diff and answers with one line
}

interface ReviewAnalysisConfig {          // docs/plans/deterministic-pr-levers.md
  enabled: boolean;                       // false ⇒ the two-phase review; true ⇒ units + sites (the one analysis path) write findings.json; refused on kubernetes
  maxSpecObligations: number;             // SAFETY BOUND for the `spec` family — should never bind
  maxObligations: number;                 // TOTAL backstop over the five facts-derived families — truncation is PER FAMILY (see below); defaults to the ceilings' sum, so it cannot bind unless one is raised
  obligationContract: "full" | "minimal"; // stamped into obligations.json; only changes how strictly the `discharge` post-check grades — minimal ships
  mint: string;                           // D2 seed mint rules, comma-list of "all-in-diff" / "registrations" — BOTH ON by default; "" = pre-D2 baseline set
  siteConcurrency: number;                // `site-review` investigators AT ONCE; clamped by the backend ceiling. Old name `surveyConcurrency` still read
  siteTop: number;                        // how many vote-ranked sites get an investigator, 1–8 (5); out of range ⇒ default
  surveyUnitConcurrency: number;          // unit calls in flight under `units` (16); no backend clamp
  probes: "off" | "static" | "full";      // run the oracle (`static`, no install) / + install the PR author's deps (`full`); a bare `true` reads as `static`
  probeLifecycleScripts: boolean;         // `full` only, and off: a postinstall at a PR head is the author's code
  probeTypecheck: boolean;
  probeCoverage: boolean;
  prepareTimeoutSeconds: number;
  coverageTimeoutSeconds: number;
  probeRounds: number;
  maxProbes: number | null;               // `probe-plan`'s cap on the hypotheses put in front of `falsify` (8); null = no cap; inert while the probe phases are not attached
  falsifyTimeoutSeconds: number;          // the oracle's WHOLE-PHASE ceiling, across every round
  surveyUnitsTimeoutSeconds: number;      // WHOLE-PHASE deadline on `survey-units` (600); late units recorded, phase still succeeds
  maxInlineComments: number;              // attention boundary — a budget, not a filter; 5 (issue #405, was 10), spent on DERIVED severity
  maxBodyComments: number | null;         // cap on the review BODY — the one budget that DOES filter; null = unlimited (legacy)
}

interface AutonomyConfig {                // the software-factory pipeline; operator-only
  repos: string[];                        // one "owner/repo" per entry (case-insensitive), no globs; [] = inert
  stages: Record<string, AutonomyStageConfig>;   // the shipped set has one stage: `build`
  budget: AutonomyBudgetConfig;           // ENFORCED at the dispatch gate, before a run starts
}

interface AutonomyStageConfig {
  enter: string;                          // the label that STARTS the stage ("ready-for-agent").
                                          // A stage with no `enter` is dropped at load — it could never fire
  running: string;                        // what the label becomes AT DISPATCH ("agent-building")
  on_success: string;                     // terminal label ("ready-for-human"), written by the terminal-run observer
  on_failure: string;                     // terminal label ("agent-blocked"), on a failed OR cancelled run
                                          // — and on a budget-exhausted refusal, as the comment's dedup key
  workflow: string;                       // the workflow this stage dispatches ("build")
  gates: Record<string, boolean>;         // HITL approval gates for the stage's runs, laid over the run's map (true raises, false clears)
  on_merge: "none" | "auto" | "auto-low-impact";  // "auto-low-impact" is NOT IMPLEMENTED — behaves as "none"
}

interface AutonomyBudgetConfig {          // three branches of the build dispatch gate; a configured 0 refuses everything
  maxConcurrentBuilds: number;            // across every repo, at any instant (2)
  maxBuildsPerRepoPerDay: number;         // per repo, rolling day (3)
  dailyUsd: number | null;                // deployment-wide model spend per day (25); null = no dollar cap
  repoDailyUsd: number | null;            // one repo's share of it (10); null = no dollar cap
  usage: {                                // subscription usage windows as a dispatch input
    source: { file: string } | { command: string[] } | null;  // null (default) = gate off
    maxPercent: number;                   // hold at or above, 1-100 (80)
    windows: string[];                    // window ids that count (["five_hour", "weekly"])
    staleAfterSeconds: number;            // older data is unavailable (600)
    onUnavailable: "allow" | "hold";      // missing/stale/malformed data ("allow")
    enabled: boolean;                     // (true) — the dashboard can override this and maxPercent
  };
}

interface FixConfig {                     // budgets for every PR_FIX_SHAPED workflow
  maxAttempts: number;                    // cross-run attempts per (repo, PR) before requires-human
  localIterations: number;                // gate-loop iterations WITHIN one attempt
  gateTimeoutSeconds?: number;            // DEPRECATED alias for gate.timeoutSeconds (overlay only; warns)
  escalateModelAfterAttempt: number;      // attempts above this use models["pr-fix-retry"]
  maxCostUsd: number | null;              // cumulative ceiling for ONE PR; null = unbounded
  maxFlakyDeferrals: number;              // `flaky` verdicts before one counts as reproducible
  retryableClasses: string[];             // diagnosis classes another attempt may help with
}

interface GateConfig {                    // issue #385 — ONE full build/test gate command
  timeoutSeconds: number;                 // budget for one full gate run (900); repo-settable, clamped
  maxTimeoutSeconds: number;              // operator-only ceiling for a repo's timeoutSeconds (1500)
  phaseTimeoutSeconds: number;            // operator-only budget for a phase that RUNS a gate (2400)
}

interface SandboxTimeouts {               // the `sandbox:` block's timeout leaves (issue #385)
  agentTimeoutSeconds: number;            // one agent step with no `timeoutSeconds` of its own (1800)
  commandTimeoutSeconds: number;          // a bash step's default (300)
  untilBashTimeoutSeconds: number;        // an `iterate` loop's `untilBash` check default (30)
}

interface DependenciesConfig {            // how far a MAJOR dependency bump may auto-merge
  autoMergeMaxImpact: "none" | "low" | "medium" | "high";  // PROMPT-LEVEL — see below
  requireSettledChecks: boolean;          // `mayMerge` demands settled-"passing"
  minSettledChecks: number;               // ...and >= N settled checks; 0 = legacy
  auditComment: boolean;                  // post the evidence comment when auto-merging a major
  botLogins: string[];                    // PR authors that count as dependency bots; operator-only
}

interface RepoConfigPolicy {              // lastlight-shared/repo-config-schema
  enabled: boolean;                       // false ignores every repo's .lastlight/ (no fetch)
  allowKeys: string[];                    // dotted config paths a repo may set
  allowedModels: string[] | null;         // null = any model whose provider prefix is known
  allowAssets: boolean;                   // unpack the repo's prompt/skill/agent-context overrides
  allowedImages: string[] | null;         // null = NO image permitted (inverse of allowedModels)
  maxServices: number;                    // ceiling on dependency services per phase
}

interface KubernetesConfig {              // resolved by resolveKubernetesConfig(), env > block > defaults
  namespace: string; image: string; storageClassName: string; workspaceSize: string;
  runAsUser: number; harnessEndpoint: string; harnessNamespace: string;
  harnessPodLabels: Record<string, string>; forwarderImage: string;
  resources: {                            // sandbox.kubernetes.resources; quantities validated at load
    requests: { cpu: string; memory: string; ephemeralStorage: string };   // 250m / 512Mi / 1Gi
    limits: { cpu?: string; memory: string; ephemeralStorage: string };    // none / 8Gi / 10Gi
  };
}
```

Defined in `src/config/config.ts` (`LastLightConfig` + the interfaces above;
`RepoConfigPolicy` is imported and re-exported from
`lastlight-shared/repo-config-schema`, and `DisabledConfig` / `RouteConfig` /
`ReviewConfig` / `FixConfig` / `DependenciesConfig` from
`lastlight-shared/config-types`). The three policy blocks live in the leaf
package for a sharper reason than the other two: they are **repo-settable**, so
the sanitizer that bounds a repo's `.lastlight/` — compiled into the CLI as well
as core — has to know their shape *and* their shipped defaults. Core's
normaliser and the repo-layer clamps therefore agree by construction rather than
via two hand-maintained copies. Loaded once at boot, never mutated. A
re-implementation should treat this object as effectively `Readonly` —
any per-task overrides are layered *over* the base config at dispatch
time, not back into it. The one exception is the **per-repository layer**
(below), which is resolved per dispatch and carried explicitly through the run,
never merged back into this object.

## Layers and precedence

Configuration resolves in four layers, last wins, key by key:

```
config/default.yaml  →  $LASTLIGHT_OVERLAY_DIR/config.yaml  →  env  →  <target repo>/.lastlight/lastlight.yml
    (packaged)                  (operator overlay)           (env)              (per-repo, bounded)
```

The first three are the **boot** layers, resolved once by `resolveConfigLayers`
(`src/config/config-resolve.ts`) into the merged tree *plus* a parallel
provenance tree (each leaf tagged `default` / `overlay` / `env`), which the
dashboard's Config view is derived from. Merge semantics are one definition,
`mergeLayer` in `lastlight-shared/repo-config-schema`, re-exported by
`config-resolve.ts`: **plain objects deep-merge key by key; arrays and scalars
replace wholesale.** So `models` / `variants` / `approval` merge,
while `managedRepos` and every `disabled.*` list replace.

Two documented exceptions to plain key-by-key precedence, handled in
`loadConfig` rather than in the resolver:

- `approval` — `APPROVAL_GATES` replaces the file map *wholesale*, not merged.
- `otel.collectorHosts` — env hosts are *unioned* with file hosts, not replaced,
  so an OTLP endpoint env var adds to rather than drops overlay hosts.

Secrets are **env-only** and never read from YAML. `publicConfig` carries a
redacted (`SENSITIVE_KEY_RE` / `redactPublic`) copy of default / overlay /
merged / sources for the dashboard.

## The per-repository layer (`.lastlight/`)

A **managed repo** may commit a `.lastlight/` directory that overrides a bounded
subset of config *for runs against that repo only*. It is the fourth layer above
— applied after env, bounded by the operator's `repoConfig` block.

```
.lastlight/
├── lastlight.yml              # the config override
├── workflows/prompts/*.md     # prompt overrides — a repo may NOT contribute a workflow (YAML or workflows/*.ts) or workflows/scripts/
├── skills/<name>/SKILL.md     # skill overrides
└── agent-context/*.md         # ADDITIVE ONLY — may not shadow a built-in/overlay file by basename
```

The layout mirrors a deployment overlay exactly, so the unpacked tree is handed
to the same layer-aware asset loader with no second code path.

**Trust rule.** The layer is always read from the repo's **default branch**,
resolved live from the repo metadata — never a PR head, never the sandbox
checkout. Without that rule a pull request could commit a `lastlight.yml` that
re-points the model, disables the review workflow and drops the approval gates of
the very agent reviewing it. Enforced in `src/config/repo-config.ts`.

**Failure rule.** Warn, drop the offending bits, run anyway. Invalid YAML drops
the whole file; an unknown or out-of-bounds key drops just that key; a fetch
error falls back to the last good cached copy, or to no layer at all. Every
rejection becomes a structured `RepoConfigWarning` (codes: `invalid-yaml`,
`not-a-mapping`, `key-not-allowed`, `invalid-value`, `model-not-allowed`,
`unknown-provider`, `service-not-allowed`, `policy-downgrade`, `path-escape`, `symlink`, `size-cap`,
`file-count-cap`, `workflow-not-allowed`, `assets-not-allowed`,
`unrecognised-asset`, `fetch-failed`) surfaced on the run row, the admin API and
the CLI. A repo's config file can never fail a run.

### Operator bounds (`repoConfig` in `config/default.yaml`)

| Key | Default | Meaning |
|---|---|---|
| `repoConfig.enabled` | `true` | Master switch. `false` ignores every repo's `.lastlight/` — no fetch at all. |
| `repoConfig.allowKeys` | `[models, variants, crons, disabled.workflows, disabled.crons, approval, autonomy.gates, fix, dependencies, review, notifications, services, gate, sandbox]` | Dotted config paths a repo may set. An entry admits itself and everything beneath it (`models` admits `models.architect`; `disabled.workflows` does **not** admit `disabled.prompts`). |
| `repoConfig.allowedModels` | `null` | `null` = any model whose `provider/` prefix is a provider Last Light can wire. A list restricts to exactly those specs (exact match, never a prefix rule). |
| `repoConfig.allowAssets` | `true` | Unpack and use the repo's `workflows/prompts/`, `skills/`, `agent-context/` overrides. `false` keeps `lastlight.yml` only. |
| `repoConfig.allowedImages` | `[]` → `null` | Container images a repo may run as dependency services, registry-qualified (`docker.io/library/postgres:*`, `mcr.microsoft.com/mssql/server:*`). **Note the polarity is the INVERSE of `allowedModels`:** absent, `null` or `[]` permits **nothing**. A service image is arbitrary code pulled onto the operator's infrastructure, so the feature is inert until images are listed. Empty normalises to `null` so "unset" and "empty" are one state. |
| `repoConfig.maxServices` | `2` | Ceiling on dependency services per phase. |

`DEFAULT_REPO_CONFIG_ALLOW_KEYS` (`packages/shared/src/repo-config-schema.ts`) is
the fallback when config isn't in reach, and must stay identical to
`repoConfig.allowKeys` in `config/default.yaml` — pinned by
`tests/config/repo-config-shared.test.ts`.

### What a repo may set

| Key | Semantics |
|---|---|
| `models` | Per-task model map. Each leaf must be a `provider/model` string with a known provider prefix, and must pass `allowedModels`. |
| `variants` | Per-task reasoning-effort map (non-empty strings). |
| `crons` | `{ enable, disable }` — cron participation (see below). Accepted and validated, but **not** part of the merged per-run config: it is read off the raw layer by the scheduler at tick time. |
| `disabled.workflows` | A repo opting *itself* out of a workflow. Enforced at the `dispatchWorkflow` choke point — the dispatch is refused before any `workflow_runs` row exists. |
| `disabled.crons` | Legacy spelling of `crons.disable`, unioned into it. |
| `approval` | **Both ways.** Gate → `true`/`false` for every run against this repo, laid over the operator's `approval:`: a repo may raise a gate *or clear one the operator set*. See "Approval gates: the layers" below. |
| `autonomy.gates` | **Both ways**, for this repo's **autonomous runs only**, applied after the operator's `autonomy.stages.<stage>.gates`. The one repo-settable autonomy key: `repos`, `stages`, `budget` and `on_merge` are spend and stay operator-only (`key-not-allowed`). |
| `fix` | Retry budgets for the PR_FIX_SHAPED workflows. **One-way clamped** — see below. |
| `dependencies` | Major-bump auto-merge policy. **One-way clamped** — see below. |
| `review` | When `pr-review` runs, plus the draft/label rules. **One-way clamped** — see below. |
| `gate.timeoutSeconds` | How long ONE full build/test gate command (install excluded) may run in this repo. Clamped to the operator's `gate.maxTimeoutSeconds`; the other `gate.*` leaves are operator-only. |
| `notifications` | Where this repo's outbound Slack goes (`notifications.slack.channel`). The one repo-settable key with **no clamp direction** — see below. |
| `services` | Dependency services a phase runs against (a test postgres, redis, …). A **capability grant**, not a clamp: it is a request measured against `allowedImages`, so shape is validated and a disallowed image is dropped with a `service-not-allowed` warning. See `09-sandbox.md` → "Dependency services". |
| `sandbox` | Which of the deployment's sandbox profiles this repo's phases run in — a profile **name** (`PROFILE_NAME_RE`, or `stock`), never an image. A malformed value is dropped with `invalid-value`. A well-formed name the deployment doesn't define is not a config warning (the CLI validates offline and can't know the deployment's profiles); it is resolved at dispatch, where an unknown name falls back to the operator's choice and the run records `sandboxProfileWarning`. See "Sandbox profiles" below. |

Arrays replace, per the merge semantics above — so a repo's `disabled.workflows`
list replaces the operator's rather than adding to it. Operators who don't want
that remove the key from `allowKeys`.

Anything outside `allowKeys` — and anything inside it that this schema has no
validator for — is dropped with a `key-not-allowed` warning. Refusing unknown
keys is deliberate: an unbounded pass-through would let an operator widen the
layer past what has been reviewed.

### Approval gates: the layers

A run's effective approval map is composed once, at dispatch, by
`composeRunApproval` (`src/workflows/run-approval.ts`, reached through
`effectiveRunApproval` in `src/engine/issue-dispatch.ts`) and frozen with the run. Later wins; every leaf
may be `true` or `false`, and a gate fires only when its leaf is `true`:

| # | Layer | Applies to |
|---|---|---|
| 1 | operator `approval:` | every run |
| 2 | repo `.lastlight/lastlight.yml` `approval:` | every run against the repo |
| 3 | operator `autonomy.stages.<stage>.gates` | autonomous runs only |
| 4 | repo `.lastlight/lastlight.yml` `autonomy.gates` | the repo's autonomous runs only |

So the autonomous scope beats the every-run scope, and within a scope the repo
beats the operator. The case it exists for: `approval: { post_architect: true }`
with `autonomy.stages.build.gates: { post_architect: false }` keeps plan
approval on a human's `@bot build` and runs the pipeline without it. A run is
autonomous when its dispatch carries `_autonomous`, `_stage` or a stage gate map.

### The policy blocks: a repo may only be *more* conservative

`fix`, `dependencies` and `review` are budgets and blast-radius dials, not
preferences, so admitting them wholesale would let a repo vote itself a bigger
share of the operator's money and machines. One rule covers all three: **a repo
may only ever be more conservative than the operator.** (Approval gates were the
original add-only case; they are not any more.) A leaf that would loosen is *dropped* — and dropping is the
clamp, because the base already carries the operator's value, so the dropped
leaf resolves to exactly it. The repo is told why with a `policy-downgrade`
warning; the run proceeds either way.

| Key | Repo-settable | Clamp |
|---|---|---|
| `fix.maxAttempts` | yes | `min(repo, operator)` |
| `fix.localIterations` | yes | `min(repo, operator)` |
| `fix.maxFlakyDeferrals` | yes | `min(repo, operator)` |
| `fix.maxCostUsd` | yes | `min(repo, operator)`; a repo may not propose `null`, which means "no ceiling" and is therefore the loosest value there is |
| `fix.retryableClasses` | yes | validated against the five diagnosis classes, then a **subset** of the operator's list — naming a class the operator doesn't retry would *add* a retryable failure mode; the remaining (possibly empty) subset stands, since retrying less is always allowed. A member that is not a diagnosis class at all is reported as `invalid-value`, not `policy-downgrade`: a typo and a policy decision are different problems with different fixes |
| `fix.escalateModelAfterAttempt` | **no** | operator-only — spend control |
| `fix.gateTimeoutSeconds` | **no** | deprecated alias for `gate.timeoutSeconds`, honoured in the overlay only (with a warning) |
| `gate.timeoutSeconds` | yes | `min(repo, operator gate.maxTimeoutSeconds)` — the one budget a repo may **raise**, because only the repo knows how long its own suite takes; the ceiling is the operator's |
| `gate.maxTimeoutSeconds` / `gate.phaseTimeoutSeconds` | **no** | operator-only — the ceiling and the phase budget that must contain it |
| `dependencies.autoMergeMaxImpact` | yes | the **lower** tier on `none < low < medium < high` (a clamp on a *prompt-level* ceiling — see below) |
| `dependencies.requireSettledChecks` | yes | add-only `true` — a repo may demand settled checks, never waive the operator's requirement |
| `dependencies.minSettledChecks` | **no** | operator-only — see below |
| `dependencies.botLogins` | **no** | operator-only — it decides which PR authors the merge route acts for at all, so it has no direction a repo could be trusted to move it in |
| `dependencies.auditComment` | yes | add-only `true` — a repo may *ask* for the auto-merge audit record, never silence one the operator requires. It is not cosmetic: it is the record of a major version this deployment auto-merged into that repo, and the party it would silence is the party being audited |
| `review.trigger` | yes | the **lower** tier on `on-request < after-checks < eager`. The three modes are equally *safe* and not equally *expensive*: `eager` buys a full agent review per push, on the operator's budget. Opting down is still entirely the repo's call |
| `review.requestLabel` | yes | free, but validated as a label **name** (no `/`, no `..`) — same guard `disabled` applies to workflow names. Naming one only ever ADDS an explicit, human-initiated route; the operator's own label keeps working. Both are honoured at the `pr.labeled` router branch |
| `review.postsCheck` | yes | add-only `true` — a repo may ask for the check, never suppress one a branch-protection rule may be requiring |
| `review.skipDraft` | yes | add-only `true` — a repo may skip drafts, never force reviews onto them |
| `review.generatedPaths` | yes | **superset**-only — the mirror of `fix.retryableClasses`. A longer list suppresses more re-reviews, which is the conservative direction; dropping one of the operator's patterns buys the repo an extra agent run per lock-file bump on the operator's budget. An omitted operator pattern is restored (arrays replace wholesale on merge, so the clamp keeps the union) and reported as `policy-downgrade` |
| `review.skipUnchangedDiff` | yes | **downward**-only — the mirror of `generatedPaths` above. Turning the gate **off** buys the repo more review runs on its own attention, which is entirely its call; turning it **on** over an operator who disabled it would suppress reviews the deployment asked to keep, and is reported as `policy-downgrade` |
| `review.risk` | yes | **free, and prepended** (issue #429): the repo's `rules` are written AHEAD of the operator's, so first-match makes the repo's tier win on a path both name. A tier only reorders attention inside a review the operator already runs. Validated for shape only — `{ rules: [{ glob, tier }] }`, at most 100 rules; a malformed rule is dropped with `invalid-value` |
| `review.placeholderCheck`, `review.sweepPendingGraceMinutes` | **no** | operator-only — both are about how the deployment presents and paces reviews across every repo it serves, not a per-repo caution dial. Dropped as `key-not-allowed` |
| `review.triage` | **no** | operator-only, for the same reason `analysis` is, and in both directions: turning triage **on** buys a cheap pass on the operator's budget, and turning it **off** buys the full evidence pipeline on every re-review, which is far more of the same. The second `review:` leaf that NESTS, so its provenance reports under a dotted key (`triage.enabled`) |
| `review.analysis` | **no** | operator-only — the review evidence pipeline is spend, and there is no "how careful is this repo" direction to clamp it in. Turning it **on** buys extra analysis on the operator's budget; turning it **off** against an operator who enabled it opts the repo out of the review machinery the deployment chose. Neither is the repo's call. It is also the one `review:` leaf that NESTS, so its provenance is reported under a dotted key (`analysis.enabled`), exactly as `notifications.slack.channel` is |

An add-only key given `false` is dropped as `policy-downgrade` when the operator
actually had the stricter value, and as `invalid-value` when it didn't — the key
is add-only either way, but only the first case is a repo *losing* an argument
with its operator.

**`autonomy` is not in this table, and that is the point.** It is operator-only in the strongest sense — no clamp direction, and `repoConfig.allowKeys` must **not** gain `autonomy.repos`, `autonomy.stages`, `autonomy.budget` or a stage's `on_merge`. The one exception is `autonomy.gates` (see the operator-bounds table and "Approval gates: the layers"): a repo's own approval gates for its autonomous runs, which decide how much a human looks at a run, not whether it runs or what it costs. Entering a stage is a spend decision on the operator's budget against the operator's agent, exactly the reasoning `review.analysis` gets above, and a repo that could add itself to `autonomy.repos` could spend the operator's money by committing a file. The affordances a repo already owns are how it opts *out*: an explicit `disabled.workflows: [build]` in its `.lastlight/lastlight.yml` turns the pipeline off for the whole repo, and the hold label turns it off for one issue. That is also why the `issue.labeled` router branch consults no repo layer at all, unlike its `pr.labeled` sibling — see [Router](/spec/05-router).

**The four stage labels are also the board's columns.** The dashboard's Board tab derives one column per stage label, in the `enter` / `running` / `on_success` / `on_failure` order declared above, with each heading derived from the label itself — so renaming a label renames the column instead of leaving a stale heading, and nothing in the UI branches on a stage id. A deployment with no `stages` configured gets `configured: false`, no columns and **no GitHub reads at all**: the tab costs nothing until somebody opts in. The board both shows where an issue has got to and MOVES it: dragging a card writes the stage label, and a drop on the `enter` or `running` column also crosses the build dispatch gate as the logged-in human, so the two columns that mean "work on this" start a build while the two terminal ones do not. See [Integrations](/spec/03-integrations#the-pipeline-board).

`autonomy.budget` is **enforced**, at the dispatch gate, before any run starts — never mid-flight. Each of the four numbers is one branch of that gate: `maxConcurrentBuilds` counts autonomous runs of the stage's workflow in flight (`queued` or `running` — a run paused at an approval gate is waiting on a human and does not count) across every repo at this instant, plus dispatches the gate has approved whose run row does not exist yet, `maxBuildsPerRepoPerDay` counts runs *started* for this repo today in **every** status (a failed build still spent the repo's allowance), and `dailyUsd` / `repoDailyUsd` are read from the execution ledger's spend for today. All three day-scoped readings are measured from one resolved midnight-UTC boundary — the same bucket `dayBucket()` uses — so the numbers agree with the dashboard's stats page. Comparisons are `>=`, so a configured `0` means "refuse everything" and is the lever for stopping the pipeline dead without un-configuring it; normalisation keeps a `0` as a real setting and only falls back to the packaged default for a negative or non-numeric value. Every refusal is recorded rather than silent, proportionately to how terminal it is — see [Router](/spec/05-router#the-build-dispatch-gate).

`autonomy.budget.usage` paces autonomous builds by a subscription's rolling windows instead of (or as well as) dollars. `source` is a file, or a command run as argv with no shell and a 5 s timeout, returning `{"updatedAt": ISO, "windows": [{"provider", "id", "usedPct", "resetsAt": ISO|null}]}` (at most 64 KiB). One read serves the gate and the dashboard for up to 30 s (never longer than `staleAfterSeconds`); a read that has not answered in 6 s counts as unavailable, it is taken outside the build gate's lock, and a gate switched off reads nothing. The dashboard (`GET /usage` and `GET /config`) shows only the source's kind, never its path or argv. A malformed `source` leaves the gate off with a boot warning; a malformed `maxPercent`, `windows`, `staleAfterSeconds` or `onUnavailable` falls back to its default. The dashboard's Usage panel shows the windows and the waiting issues, and can override `enabled` and `maxPercent` at runtime (`POST /admin/api/usage/settings`, `DELETE /admin/api/usage/override`, stored in `usage_gate_overrides`); the config value is the default. `dailyUsd` / `repoDailyUsd: null` turn the dollar caps off for a deployment paced by usage alone.

**`on_merge` decides what becomes of the pull request the stage opens**, and only one of its three values does anything today:

| Value | Behaviour |
|---|---|
| `none` (the shipped default) | The PR parks at `on_success` and a human merges it. Nothing is said to the agent about merging |
| `auto` | The **harness** enables GitHub **auto-merge** on the PR the build opened, after the `pr` step, and only when the build's **review approved** (#659): `build`'s app effect `auto-merge` (`BUILD_AUTO_MERGE_EFFECT`, `src/workflows/durable/lib/build-merge.ts`), squash, pinned to the PR's head. A PR whose reviewer still requested changes after the last fix cycle gets no auto-merge, and a comment on the PR saying why; so does one GitHub refuses (auto-merge off for the repo, branch protection), with GitHub's reason. Either way a note beside the checklist says so, and a human lands it. This is not merging: GitHub lands the PR only once CI and branch protection are satisfied, so the repository's own rules still gate the irreversible action, and a red build simply never merges. The `pr` turn is told not to merge or enable auto-merge itself (it used to arm auto-merge from its prompt, whatever the review said) |
| `auto-low-impact` | **Not implemented.** It is accepted, recorded, and behaves exactly as `none`. There is no impact signal for a *feature* PR today — `dependencies.autoMergeMaxImpact` scores dependency bumps and nothing else — and the honest response to a missing signal is the conservative branch rather than a fabricated score. The value is kept on the run's `configured` field so the row still records what the operator asked for, and the downgrade is logged once per run where `configured` and `effective` disagree |

The policy is projected into the run's template context as an **object**, not a string: `{ configured, effective, auto }`. That is forced by the template engine — `{{#if}}` is a truthiness test with no equality operator, so a bare string would make `{{#if autonomyMerge}}` true for `"none"` as well, and the explicit `auto` boolean is what's tested (since #659 by the harness's auto-merge effect, no longer by the prompt). And the whole projection is **autonomous-dispatch only**: a human's `@last-light build` carries no stage, so it projects `none` however `on_merge` is configured. The operator opted a *pipeline* into auto-merge, not every build anyone can ask for on that repository — and every unrecognised dispatch marker fails toward "a human merges it".

The block **ships inert**, and it is worth being precise about which key makes it so, because the obvious answer is wrong. The packaged `stages` block *does* define `enter: ready-for-agent`, so `stageForLabel()` matches out of the box on a default install; what stops anything happening is `autonomy.repos: []` failing the allow-list check, in the router and again at the dispatch gate. Nothing else is holding it back. Normalisation is lenient in the inert direction throughout — the router calls `getAutonomyConfig()` on every `issue.labeled` event, so it must answer before boot and must never throw, and every fallback (a non-array `repos`, a garbage stage map, a non-numeric budget) degrades to a value that enables less rather than more. An `on_merge` value that is not one of the three legal strings is coerced to `none`, since `none` is the only value that costs nothing.

**`autonomy.repos` can be overridden live from the dashboard.** Config → Managed repos has a per-repo *Builds* toggle on each approved repo. The first toggle copies the YAML list into a `harness_settings` row (`autonomy-repos`), and from then on that row is the allow-list the router, the dispatch gate and the board read, without a restart. Only a managed repo can be turned on, and it is stored as GitHub spells it (the App grant's spelling, else the managed list's). The check (`isAutonomousRepo`) compares names case-insensitively, as GitHub does, so the dashboard's Builds toggle and the gate agree on a YAML entry spelled in another case. Removing a repo from the approved list, turning `requireApproval` on, or a managed-repos Reset to config, whenever it means a repo stops being managed, also removes it from this list, so approving it again does not quietly turn its builds back on; that prune is written BEFORE the approval row (a failure in between leaves builds off, not on, and answers 500 that still logs the prune) and is logged as its own `managed-repos.autonomy` entry with `reason: "unmanaged"`. The reset prunes only a stored row: a YAML-only `autonomy.repos` is config and stays as written. The exception: a YAML `autonomy.repos` entry for a repo that is not managed yet gets builds as soon as that repo is approved, and the pane's Not approved list marks it so. Turning builds on is refused (409) while the bot follows the App grant (approval off, nothing approved), matching the pane, which shows the toggle only on approved repos. A no-op toggle writes nothing and logs nothing. Once the row exists the pane says so (`autonomyStored`), boot logs a `warn` while it overrides a non-empty YAML `autonomy.repos`, and `POST /admin/api/managed-repos/autonomy/reset` ("Reset Builds to config") deletes it through the same `resetHarnessSetting` as the managed-repos reset, logged as `harness-settings.reset` with `targetId: "autonomy-repos"`. When YAML lists repos the stored row has off, that reset would turn their builds on, so it answers 409 `would-enable-builds` with those `repos` unless sent `confirm: true`; the dialog names them and confirms. A malformed row fails closed: only its valid entries count, never the YAML list. Everything else under `autonomy:` stays YAML-only.

The five operator-only leaves are reported as `key-not-allowed`, the same code
an operator narrowing `allowKeys` produces, because from the repo's side it is
the same answer: this key is not yours to set. `minSettledChecks` is the
interesting one — the obvious clamp, `max(repo, operator)`, would weld the escape
hatch shut for a repo with **no CI at all**, which could then only ever raise the
number of settled checks an auto-merge needs and never lower it to `0`. That case
belongs to the merge decision (a `checksState` of `none`), not to a config clamp.

**`dependencies.botLogins` decides which PRs are dependency PRs.** It lists the
GitHub-assigned PR authors (`user.login`, matched case-insensitively) whose PRs
count as dependency updates; the shipped value is `["dependabot[bot]",
"renovate[bot]"]`. A PR is classified by its author alone — never by its title,
head branch or commit author. The green/red dependency sweeps only pick up PRs by
these authors, the `@bot retry` guards and the router's dependency signal read
the same list, and the merge route's dispatch gate (`resolveMergeDisposition`)
skips any PR whose author is not in it, and any fork PR, before an agent runs —
see [Router](/spec/05-router). Setting the key **replaces** the list, so keep the
two defaults when adding, for example, a self-hosted Renovate account; `[]`
turns dependency auto-merge off everywhere.

**Where `dependencies` is enforced.** All in code, after the assess turn.
`requireSettledChecks` and `minSettledChecks` are evaluated by `mayMerge`
(`src/engine/pr-decisions.ts`) against the resolved check state before the run
starts; the merge prompt is handed the verdict as `{{mayMerge}}` /
`{{mayMergeReason}}` and `requireSettledChecks` additionally makes the dispatch
gate refuse a `pending` PR outright. The assess turn runs with a `read` token
and no merge or write tool: it reports a verdict and an impact tier in the
`ASSESSMENT_COMPLETE` marker, and the harness's `act` effect
(`DEPENDENCY_PR_ACTIONS_EFFECT`, `src/workflows/durable/lib/dependency-merge.ts`)
applies the verdict labels and enables auto-merge (squash, pinned to the
dispatched head; a direct merge pinned to that head only when GitHub reports the
PR already clean) only when `dependencyMergeDecision` allows it: the
dispatch-time `mayMerge` is open, the verdict is TRIVIAL, and the impact tier is
at or below `autoMergeMaxImpact` (a missing tier counts as `high`; a major bump
the bot-written title shows can never count as `none`). A head that moved since
dispatch is not merged; its own checks bring it back. The tier itself is still
the agent's judgement, so its accuracy is measured.

That makes the tier's accuracy a **measured** property rather than an enforced
one, which is why it has an eval: `apps/evals/datasets/dependency-merge/` runs a
major bump per tier and grades the `impact=` the agent reports. Its first run
earned its keep — an agent that classified a major FUNCTIONAL was recording
`impact=none`, which is safe (nothing auto-merges) but erases the impact label
the audit trail depends on. The wording that permitted the reading is fixed.

`review.postsCheck` predates the block and is still **mirrored** flat as
`config.reviewPostsCheck` (the `REVIEW_POSTS_CHECK` env var below) for the
public-config surface — one value projected two ways rather than a second source
of truth. Nothing reads the flat copy any more: the check lifecycle resolves
`review.postsCheck` off the run's repo-clamped config, so a repo that asked for
the check gets it.

### `notifications:` — routing, not policy

`notifications.slack.channel` is where this repo's weekly digest goes. It is the
one repo-settable key with **no clamp direction**: a channel has no "more
conservative" value, so the one-way rule the policy blocks share does not apply.

What bounds it instead is an **operator allowlist**:

- a repo's channel is used only when it is the operator's own
  `slack.repoChannels` entry for that repo, or is listed in the overlay's
  `slack.allowedRepoChannels` under the repo (`owner/repo`), its owner
  (`owner`) or `*`. Any other channel is ignored with a warning and the repo is
  routed as if it had said nothing, so one tenant cannot post into another
  tenant's channel even when the bot sits in both;
- the layer is **always read from the repo's default branch**, never a PR head,
  so a pull request cannot redirect the output of the agent reviewing it.

Validation is therefore about SHAPE only — a channel id (`C…`/`G…`/`D…`), a
`#channel-name`, or `null`, at most 80 characters. Anything else is dropped with
an `invalid-value` warning, so a typo surfaces on the run row rather than as a
silent failure once a week.

`channel: null` is **meaningful and preserved**: it says "send me no digest" and
beats the operator's `slack.repoChannels` entry. Because a merged `null` cannot
say whether the repo chose it or never set the key, the resolver reads
**provenance** — `sources.notifications["slack.channel"] === "repo"` — which is
exactly the question being asked. That is also why this leaf is flattened to a
dotted key in `RepoConfigSources`, where every other block is one level deep.

The operator's kill switch is the generic one: drop `notifications` from
`repoConfig.allowKeys` and step 1 of the resolution chain disappears.

Full resolution order and the operator-side `slack.repoChannels` map:
[Integrations → Where a repo's Slack output goes](/spec/03-integrations).

### Cron participation (`crons:`)

The `crons: { enable, disable }` block is valid at **every** layer, read with a
layer-specific meaning:

| Layer | `disable: [x]` | `enable: [x]` |
|---|---|---|
| operator (`default.yaml` / overlay) | cron `x` is off **by default**, globally | no-op — a cron is on unless something disables it |
| repo (`.lastlight/lastlight.yml`) | this repo drops out of `x`'s fan-out | this repo opts **in**, even when `x` is off globally |

A name in both lists is disabled, at every layer — a cron that doesn't run is the
safe reading of a contradictory config. The legacy `disabled.crons` list is
unioned into `crons.disable` by the normaliser (and additionally drops the cron's
definition at asset-load time, so it is the harder kill).

"Off globally" means "off by default", **not** "structurally removed": the tick
stays registered (`src/cron/jobs.ts` marks it `_cronGloballyEnabled: false`) so a
repo's opt-in can be resolved at fan-out time (`resolveCronRepos`,
`src/cron/repo-crons.ts`) without re-registering croner jobs. A tick whose repo
list resolves empty is a cheap no-op. **The operator's un-overridable kill switch
is removing `crons` from `repoConfig.allowKeys`** — `repoLayerMayVote()` then
short-circuits with zero fetches and the operator's `crons.disable` is final.

### Fetch, cache, and per-run wiring

- **Fetch** — through the App-authenticated GitHub client
  (`GitHubClient.fetchRepoConfigTree`), so private repos work. A PAT is used when
  no App is configured; chat-only mode (neither) skips the layer entirely.
- **Cache** — `<stateDir>/repo-config/<owner>/<repo>/`, holding `meta.json` (a
  sidecar: default branch, tree sha, etag, warnings) beside `files/` (the
  unpacked tree; written to `files.tmp` and renamed, so a crash can't leave a
  half-written layer). TTL `REPO_CONFIG_TTL_MS` = 60 s; past it a **conditional**
  request goes out (etag / tree sha), so a cron fanning out over N repos costs N
  conditional requests and zero downloads. Caps: `REPO_CONFIG_MAX_FILES` = 200,
  `REPO_CONFIG_MAX_BYTES` = 2 MiB. Symlinks and non-regular blobs are rejected on
  sight. `lastlight.yml` is parsed by `parseUntrustedYaml` (`lastlight-shared`),
  which refuses a file with any anchor or alias before resolving one (an
  `invalid-yaml` warning), a duplicate key (checked in one pass, with
  the `yaml` library's quadratic `uniqueKeys` check off) or a `__proto__` key;
  the lockfile check parses repository lockfiles the same way. A `services:`
  entry is kept as only the keys its parser reads, and the merge never
  descends into a `__proto__`, `constructor` or `prototype` key.
- **Resolution** — once per dispatch, at the `dispatchWorkflow` choke point in
  `src/server.ts` (beside the unmanaged-repo guard), so webhook, router, cron,
  `/api/run` and `/api/build` all get the same answer.
  Only a context naming exactly **one** repo resolves a layer
  (`soleRepoInContext`).
- **Per-run carriage** — the result (`RunRepoConfig`, `src/workflows/repo-run-config.ts`)
  is carried explicitly through the run, never installed into a module global:
  up to `concurrency.maxWorkflows` runs plus a cron fan-out are in flight at
  once. Assets resolve through a **per-run `AssetResolver`**
  (`createAssetResolver` in `packages/shared/src/workflow-loader.ts`) built over
  `globals + makeLayer("repo", <cache root>)` with
  `agentContextAdditiveOnly: true`. The composed agent context travels as
  `ExecutorConfig.agentContext` (see [Sandbox](/spec/09-sandbox)).
- **Persistence + resume** — what the repo actually won is persisted on
  `workflow_runs.context.repoConfig` (`RepoConfigRunRecord`: repo, default
  branch, tree sha, the leaves whose provenance is `repo`, asset paths,
  warnings). A **resume reuses that record** rather than re-resolving, so an edit
  made while a run was paused/queued/dead can't retarget it mid-flight. The one
  unpinnable part is the unpacked asset root — recovered by exact tree-sha match,
  and dropped with a warning (never silently swapped) when that tree is gone.
- **Reporting** — asset-level drops (a repo `agent-context/*.md` ignored because
  a higher-trust layer owns that basename) land on
  `workflow_runs.scratch.repoConfig.assetWarnings`.

Surfaces: `GET /admin/api/repos/:owner/:repo/config` (merged config + per-leaf
provenance + the raw, redacted repo layer + warnings + assets + the effective
policy; `?refresh=1` bypasses the TTL) powers the dashboard's per-repo **Config**
tab and `lastlight repo config show <owner/repo>`. `lastlight repo fork` and
`lastlight repo config validate` are the authoring side, offline, running the
same pure validators from `lastlight-shared/repo-config-schema`.

**Known gap.** The dashboard mirrors `RepoMergedConfig` / `RepoConfigSources` by
hand in `apps/server/dashboard/src/api.ts` (the SPA has no import edge to core),
and those copies do not yet carry `fix` / `dependencies` / `review` — so the API
returns the blocks with full provenance but the per-repo **Config** tab doesn't
render them. The CLI's `repo config show` does.

## Env vars, by group

The defaults below are what the harness produces if the var is unset.
Required vars are fatal only if the *feature* they gate is needed —
missing `GITHUB_APP_ID` is fine for a chat-only deployment.

### GitHub App

| Var | Required for | Default |
|---|---|---|
| `GITHUB_APP_ID` | GitHub integration | — (its presence is what gates the whole `githubApp` block) |
| `GITHUB_APP_INSTALLATION_ID` | nothing — **optional legacy seed**. Installations are discovered from the App JWT and resolved per repo owner (see "Multi-installation GitHub Apps" below); this is only the last-resort answer when that lookup itself fails, and then only for the owner GitHub confirms that installation belongs to (`GET /app/installations/{id}`); for any other owner, or when the confirmation fails too, the run fails with "Could not determine the GitHub App installation for …" and nothing is minted. | — |
| `GITHUB_APP_PRIVATE_KEY_PATH` | GitHub integration | — (**required** once `GITHUB_APP_ID` is set; the deploy stack points it at `./app.pem`, which the entrypoint copies from `instance/secrets/`) |
| `GITHUB_TOKEN` | PAT **fallback** — read-only GitHub in chat + CLI-driven read-only workflows without the App. Ignored whenever a GitHub App is configured (App always wins). | — |
| `WEBHOOK_SECRET` | webhook signature verification — **required** whenever a GitHub App is configured; must equal the secret saved in the App's webhook settings | — (empty or a placeholder value with an App configured exits `78`) |
| `WEBHOOK_UNVERIFIED_BODY_BUDGET_BYTES` | most bytes of `/webhooks/github` bodies buffered at once, across every delivery whose signature is not yet checked; bytes are charged as they arrive, and a delivery whose declared length or next chunk would pass the budget is answered `503` (`Retry-After: 5`). Keep it at least `WEBHOOK_MAX_BODY_BYTES`. Each body must also arrive within 15 s (else `408`) | 67108864 (64 MiB) |
| `WEBHOOK_MAX_BODY_BYTES` | largest request body (bytes) the inbound webhook routes accept; a larger one is answered `413` while it is read, before it is buffered or its signature checked. Applies to `/webhooks/github`, `/webhooks/slack`, `/webhooks/slack/interactions` and `/webhooks/jira` | 25 MiB for GitHub (its documented payload cap), 1 MiB for Slack and Jira |
| `GITHUB_APP_BOT_NAME` | bot slug — `@mention` handle + `botLogin` + git author (also overlay `botName`) | `last-light` |
| `BOT_LOGIN` | self-event filtering (overrides the `<botName>[bot]` derivation) | `<botName>[bot]` |

The PEM is validated at boot (`validateConfig()` in `src/server.ts`): it must exist and
parse as PEM. Missing or malformed PEM exits `78` (`EX_CONFIG`). The same check
refuses a configured App whose `WEBHOOK_SECRET` is empty or a known placeholder
(`webhookSecretProblem`, `src/admin/admin-secret.ts`) — it cannot be generated,
because it must match the value stored at GitHub. Signature verification rejects
every delivery while the secret is empty.
`resolveGithubAuth()` is the single place the App-vs-PAT precedence lives.

### Slack

| Var | Required for | Default |
|---|---|---|
| `SLACK_BOT_TOKEN` | Slack at all | — |
| `SLACK_MODE` | receive transport: `webhook` or `socket` | auto: `webhook` if `SLACK_SIGNING_SECRET` set, else `socket` |
| `SLACK_SIGNING_SECRET` | required for `webhook` mode (Events API signature) | — |
| `SLACK_APP_TOKEN` | required for `socket` mode (Socket Mode) | — |
| `SLACK_ALLOWED_USERS` | allowlist (comma-separated user IDs) for messages **and** approval button clicks — a click from anyone else gets an ephemeral notice and the buttons stay in place. A listed user is admitted from any workspace | empty = everyone in the allowed workspace (the bot's own, or a team id in `SLACK_ALLOWED_WORKSPACE`; `*` = any) |
| `SLACK_DELIVERY_CHANNEL` / `SLACK_HOME_CHANNEL` | last-resort channel for the repo digest, after a repo's own `notifications.slack.channel` and the operator's `slack.repoChannels` map | none |
| `SLACK_OAUTH_CLIENT_ID` / `SLACK_OAUTH_CLIENT_SECRET` / `SLACK_OAUTH_REDIRECT_URI` | "Login with Slack" for dashboard (with `SLACK_ALLOWED_WORKSPACE`) | none |
| `SLACK_ALLOWED_WORKSPACE` | **required** for Slack login: the team_id or domain the user signed in through (`https://slack.com/team_id` / `team_domain`), or `*` for any workspace. Unset, Slack login is disabled, boot logs an error, and Slack tokens stop verifying | none |
| `CHAT_BATCH_DEBOUNCE_MS` | settle window to coalesce a bursty thread before classifying (see [Chat](/spec/11-chat)) | `700` (0 disables) |

Presence of `SLACK_BOT_TOKEN` gates the `slack` config sub-object.
Without it, the Slack connector never registers.

### Jira (#501)

Behaviour lives in the overlay `jira:` block; credentials are env-only. The
connector is inert until `jira.enabled: true`, at which point the secrets are
required and a missing one fails the boot.

| Var | Purpose | Default |
|---|---|---|
| `JIRA_SITE_URL` | the site, e.g. `https://acme.atlassian.net` | — |
| `JIRA_EMAIL` / `JIRA_API_TOKEN` | basic auth for the bot account | — |
| `JIRA_WEBHOOK_SECRET` | HMAC secret the inbound webhook is signed with; empty or only whitespace, a placeholder (`isPlaceholderSecret`, e.g. the template's `...`) or shorter than 16 characters fails the boot (`jiraWebhookSecretProblem`). Used as given (not trimmed), like every other secret | — |
| `JIRA_CLOUD_ID` | gateway cloudId — **only** a scoped token needs it; a classic token uses the site URL. A scoped token needs `read:jira-work`, `write:jira-work` and `read:jira-user` (verified against every client call through the gateway on the test board, December 2026) | none |

`jira.enabled` gates the `jira` config sub-object; with it off, no
`/webhooks/jira` route is mounted and no Jira API call is made.

A delivery is deduplicated on fields inside its signed body (the event, its
`timestamp`, the issue and comment ids, the comment's or issue's `updated` time
and the changelog id), never on the unsigned `x-atlassian-webhook-identifier`
header, which only labels the delivery in logs. Keys are kept in memory for
24 hours (at most 10,000); a restart clears them.

A delivery comes in one of two ways (#501 phase 6): from the admin webhook,
signed (`X-Hub-Signature`, HMAC-SHA256 of the body with `JIRA_WEBHOOK_SECRET`),
or from a Jira **Automation flow**, which can't sign its request and sends the
same secret itself in `X-Lastlight-Secret` (compared in constant time). Neither
is a 401, counted like a bad signature. A flow's body mirrors the fields of the
webhook payload the connector reads, so both are screened alike; the labels in
a changelog may come space-separated (the webhook, and a flow on edit) or as
displayed, `[a, b]` (a flow on create), and both are read.
`lastlight jira automation` prints the flows (`engine/jira/automation-flows.ts`),
with the bot's account id filled in.

`jira.webhook` is for `lastlight jira webhook sync|status`, which reconciles the
Jira admin webhook from config. `sync` shows its plan, then asks before writing
(`--yes` skips the question; with no terminal it refuses). It always sets the
webhook's secret from `JIRA_WEBHOOK_SECRET`: Jira never returns the secret, so it
can't be compared. `status` shows the same plan, writes nothing, and never counts
that secret write as drift. `url` is the webhook's identity (a webhook already
at that url, even one made by hand, is adopted; nothing at another url is
touched); `name` is only what a newly created one is called. Set both or neither:
with Jira enabled, a url without a name, a non-https url, or one ending in `/`
(the route is strict, so it would 404 every delivery) fails the boot. Unset means no managed
webhook. (The `autoSync` key #517 shipped was removed; an overlay that still sets
it gets a boot warning.)

Managing admin webhooks needs a Jira-admin account, which the deployment never
stores. The operator supplies it per invocation, forwarded into the one-off
container by name; it is not read from `secrets/.env`:

| Var | Purpose | Default |
|---|---|---|
| `JIRA_ADMIN_EMAIL` / `JIRA_ADMIN_TOKEN` | classic API token of a Jira site admin, used against the site URL. Set both or neither; neither falls back to the runtime credential, which only works if that account is itself an admin | none |

`jira.transitions` names the statuses a ticket built from moves to (#501 phase
3, `src/engine/jira/sync.ts`): `started` when the build first starts (with a
remote link to the run), `prOpened` when its PR opens (with a link to the PR),
`merged` when the PR merges. They are target *status* names, not transition
names, which differ between workflows: the ticket moves only when its workflow
offers a transition straight to that status from where it is; otherwise the
move is logged at `warn` and skipped. An unset key is no move, and a PR closed
without merging moves nothing (one comment in the build's thread says so). The
`started` move is one way: it never takes a ticket back from the `prOpened` or
`merged` status (the run-start step isn't awaited, so it can land late; a
person can still move the ticket back). Only
the bot's own PRs are followed (authored by the App's bot login, from a branch
in the repo, not a fork): the marker and branch name a ticket, but anyone who
can open a PR could write them, and a PR's Jira writes would then get past
`allowedAccountIds`.

Which workflow a Jira ticket reaches is each workflow's own `on:` (#435
Phase 6): an intent matcher with `in: ["jira"]`, or a `ticket.labeled` event.
A mention that asks or discusses (chat / question / status) reaches
**`issue-comment`**, the same workflow an issue mention reaches, with
read-only GitHub access on a Jira run.
Jira has no chat mode. The trigger label, and a mention asking for triage,
reach **`issue-triage`** (#501 phase 4), one triage per ticket at a time: the
turn reads the ticket from its context and the harness applies its verdict,
the canonical state labels and one comment, through the Jira client
(`JIRA_TICKET_ACTIONS_EFFECT`). It never closes a ticket, adds a category label
(the issue type is the category) or touches the trigger label. A triage that
fails says so on the ticket (or issue), with how to ask again on Jira. A Jira
request no workflow declares is answered "`<intent>` isn't available from
Jira yet". Disabling a workflow simply removes its triggers; nothing else has
to be remapped.

On a Jira run, `botMention` (how messages and skills tell people to address the
bot) is the bot's Jira account as Jira's mention token, `[~accountid:<id>]`,
rather than the GitHub handle (#639); the GitHub handle is the fallback when the
account can't be looked up. The markdown → ADF converter renders the token as a
real mention, taking it out of a code span it starts (`` `<token> approve` ``
becomes the mention, then `approve` as code). A mention notifies its account, so
the Jira client lets the bot mention **only itself**: every comment it writes
has any other account's mention turned back into the plain-text token, whatever
the agent wrote.

### Models and reasoning

| Var | Purpose | Default |
|---|---|---|
| `LASTLIGHT_MODEL` / `OPENCODE_MODEL` | base model for all phases | `anthropic/claude-sonnet-5-5` |
| `LASTLIGHT_MODELS` / `OPENCODE_MODELS` | per-phase model overrides (JSON) | `{}` |
| `LASTLIGHT_THINKING` / `OPENCODE_VARIANT` | base reasoning-effort | (provider default) |
| `LASTLIGHT_THINKINGS` / `OPENCODE_VARIANTS` | per-phase reasoning overrides (JSON) | `{}` |
| `ANTHROPIC_API_KEY` | provider auth | — |
| `OPENAI_API_KEY` | provider auth | — |
| `OPENROUTER_API_KEY` | provider auth | — |
| `OPENCODE_API_KEY` | provider auth for `opencode/…` (OpenCode Zen gateway) | — |
| `<PREFIX>_BASE_URL` | endpoint override for one provider (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `KIMI_CODING_BASE_URL`, …) | the registry default |
| `LASTLIGHT_PROVIDERS` | endpoint overrides as JSON — the only env route that can declare a provider the registry has never heard of | `{}` |
| `LASTLIGHT_ALLOW_INSECURE_PROVIDER_URLS` | permit a plaintext `http://` endpoint on a non-loopback host | off |

The four `OPENCODE_MODEL(S)` / `OPENCODE_VARIANT(S)` names are kept as legacy
aliases — the runtime is now agentic-pi / pi-ai, but production deployments may
still set the old names and we don't want to break them. New deployments should
prefer `LASTLIGHT_*`. `OPENCODE_API_KEY` is unrelated: it is the key for the
OpenCode Zen provider, not an alias.

JSON parse failures on `*_MODELS` / `*_VARIANTS` log a warning and use
`{}` — they do not crash boot.

### Provider endpoints — pointing at a gateway

`packages/shared/src/providers.ts` ships the endpoint for each of the ~18
providers Last Light can wire. A deployment overrides any of them, or adds one
the registry has never heard of, through a top-level `providers:` block:

```yaml
providers:
  # A gateway that speaks Anthropic's dialect: only the URL moves. Models,
  # request shape and ANTHROPIC_API_KEY are inherited from the registry entry.
  anthropic:
    baseUrl: https://gateway.internal/anthropic

  # A provider that is not in the registry at all. `baseUrl` is required (there
  # is nothing to inherit); `api` defaults to openai-completions and `envKey` to
  # ACME_API_KEY, both derived from the prefix.
  acme:
    baseUrl: https://llm.corp.example/v1
    api: openai-completions        # or anthropic-messages
    envKey: ACME_API_KEY
    host: llm.corp.example         # egress allowlist entry; defaults to the URL's hostname
    fastModel: acme-small          # what the cheap helpers use if they pick this provider
    headers:                       # sent on every model call to this provider
      x-retention: "none"          # values are strings — quote numbers in YAML
```

`headers` is for flags a gateway reads (routing, data retention), never for
credentials: the map is plain config and shows up wherever config does, so the
key still travels through `envKey`, and `authorization` / `x-api-key` are
refused. Values must be literals. pi resolves header values itself — a value
starting with `!` runs as a shell command and `$NAME` expands from the
environment — so both are refused at boot rather than left to run inside the
sandbox. So are control characters and anything above U+00FF, which `fetch`
would reject on every request.

**A conversation id on every call (`sessionHeader`).** Some gateways key
prompt caching, or admission, on a per-conversation id; Command Code's Provider
API refuses chat calls without `CommandCode-Session-Id` from 2026-12-23
(`session_id_required`). A custom provider can name the header:

```yaml
providers:
  commandcode:
    baseUrl: https://api.commandcode.ai/provider/v1
    sessionHeader: CommandCode-Session-Id
```

Each agent step (one phase's conversation: architect, executor, reviewer, …)
then sends one fresh `lastlight-<uuid>` under that header on all of its model
calls (it travels with the step's `headers`, so the model gateway
forwards it and any agentic-pi that supports `headers` sends it). The cheap
in-process helpers send a new id per call, since each is a one-turn
conversation. Custom providers only, like `headers`; the same name may not also
appear in `headers`, where a fixed value would put every run in one
conversation.

**Keeping the key out of the sandbox (`sandboxGateway`, docker backend).** The
model call runs inside the sandbox, so without the gateway an agent turn holds
its own model's provider key in its agent process (only that one, never in the
container's env — see
[Sandbox §LLM provider routing](/spec/09-sandbox#llm-provider-routing)), where
the model's shell can read it. **On docker the gateway is the default**
(`withDefaultSandboxGateway`, applied at config load): every provider whose key
env var is set goes through it, built-in or your own, unless:

- it sets `sandboxGateway: false` (an explicit opt-out);
- the deployment sets `sandbox.modelGateway: false` (env
  `LASTLIGHT_MODEL_GATEWAY=false`), which turns the default off;
- the gateway can't carry it: a built-in all of whose models speak a dialect the
  gateway doesn't forward (`google`, `mistral`), a provider on a plain-http URL
  or in another dialect, or one sharing its key env var with a provider that
  stays direct.

Boot warns, naming the providers, about every key the gateway doesn't carry on
docker. Setting `sandboxGateway: true` explicitly still works, and is required
for nothing on docker; a provider given it explicitly fails the boot where the
gateway can't carry it, as before:

```yaml
providers:
  openai:
    sandboxGateway: false      # opt out: the key reaches the turn's agent process (warned)
  commandcode:
    baseUrl: https://api.commandcode.ai/provider/v1
    api: openai-completions
    envKey: COMMANDCODE_API_KEY
    headers:
      x-cmd-zdr: "1"
    sandboxGateway: true
```

Through the gateway, a docker run's turn gets its **phase's gateway token**
(`llgw_` and 64 hex digits) in `COMMANDCODE_API_KEY` and calls the provider at
`http://172.30.1.40/commandcode` (`172.30.2.40` for an `unrestrictedEgress`
step, whose sandbox is on the open network), the **model gateway** sidecar. The gateway
holds the real key in a mode-0600 nginx config the harness writes at boot
(`$STATE_DIR/proxy/gateway/model-gateway.conf`; a key-free stub that answers 404 when no
provider uses the gateway). It forwards a request only when its credential
header carries a live token granted that provider: each phase gets its own
token, granted each provider its turns resolve (and web search on an open
phase), and revoked when the phase ends; any other sandbox's request gets 403.
It then drops the credential the sandbox sent, adds the real key and a custom
provider's `headers`, and forwards over verified TLS. It forwards only the
model calls (`chat/completions` and `models` for `openai-completions`;
`responses` and `models` for `openai-responses`; `v1/messages` and `v1/models`
for `anthropic-messages`) and answers 404 to everything else.

**On a built-in the upstream comes from pi's catalogue, not the registry.** pi
moves every model of a provider onto the gateway URL, but a built-in's models
need not share one upstream: pi's catalogue gives each its own base URL and
request family (`openai`'s GPT models use the Responses API at
`https://api.openai.com/v1`; `anthropic` is the bare `https://api.anthropic.com`,
not the registry's `…/v1`; `opencode` sends Claude to `/inference/anthropic` and
GPT to `/inference/openai/v1`). Each family appends different paths, so the
gateway routes by path back to that family's upstream. A built-in whose
`baseUrl` the deployment also moved sends every family to the moved URL, as pi
does. The registry's own family is routed too, at the registry's URL, for a model
id pi's catalogue doesn't know yet. Three consequences:

- **Families the gateway doesn't speak.** Google's `generateContent` and
  Mistral's conversations dialects aren't forwarded. A provider *all* of whose
  models need one (`google`, `mistral`) is left out of the default (and warned
  about) and fails the boot when gated explicitly; one with only some
  (`opencode`'s Gemini models) boots with a warning naming the family and the
  model count, and a docker run on one of those models fails at the gateway.
- **Anthropic message threads stay on.** pi enables them only for a URL naming
  `api.anthropic.com`, because some proxies drop the request's `thread` field.
  The gateway forwards the body untouched, so for a gated `anthropic` whose
  endpoint wasn't moved the sandbox is told to keep them on.
- **No subscription token.** A gated provider's turn gets only its gateway
  token, so an `anthropic` OAuth login is never used on docker for it: the
  gateway needs `ANTHROPIC_API_KEY`, and the default gates only a provider whose
  key is set (an OAuth-only `anthropic` stays direct, with its refreshed token
  in the turn's agent process). The provider's host also leaves the docker strict egress
allowlist, so the sandbox can't call it directly, unless another allowlist entry
still covers it (entries match the apex and every subdomain, so a gateway
provider on `api.deepseek.com` stays reachable through the built-in
`deepseek.com`; boot logs a warning naming the host and the covering entry).
Either way the sandbox has only its gateway token ([Sandbox](/spec/09-sandbox)).
The claude-code runtime is the exception: it calls the Anthropic API directly
with its own token, so `anthropic.com` stays on the strict list whenever that
runtime's token (`claudeCode.tokenEnv`) is set.

- **Docker only.** `smol` and `kubernetes` have no gateway and refuse the flag at
  boot rather than hand the sandbox the key anyway. `gondolin` and `none` call
  the provider host-side, where the key already is, so they ignore it.
- **The key must be one nginx can carry**: printable ASCII without whitespace,
  quotes, backslashes, `$`, `;`, `{` or `}`. A missing or unsafe key fails the
  boot, naming the env var and never the value. `headers` values must be ASCII
  (spaces and tabs are fine; config load refuses anything else), and header
  names must be letters, digits and `-` (and not `Host`, `Content-Length`,
  `Connection` or another header the gateway sets itself).
- **The key env var must be the gateway provider's own.** If a provider that
  calls its vendor directly reads the same var, the boot fails for an explicit
  `sandboxGateway: true` (that provider would otherwise get the token too); the
  default leaves both direct instead.
- **The `baseUrl` is `https://`, origin and path only**: plain `http://` fails
  config load even for loopback or with `LASTLIGHT_ALLOW_INSECURE_PROVIDER_URLS`,
  since the gateway adds the real key to every request. A query string, fragment
  or `user:password` fails the boot instead of being dropped.
- **Rotating the key** needs the agent *recreated*, `lastlight server start
  agent` (it rewrites the gateway config from its environment, and compose fixes
  `env_file` values at container creation, so a plain restart keeps the old key),
  and then a restart of the `model-gateway` service, which reads its config only
  at start.
- **A step with `unrestrictedEgress`** can still resolve and reach the
  provider's host through the open egress pair, but it only has its token.
- **The gateway down means model calls fail** for that provider. In compose it
  runs by default (no profile); `lastlight server update` recreates it with the
  egress sidecars.

Three rules about which fields a **built-in** override may carry (beyond
`sandboxGateway`, above), and all exist so the four paths below cannot disagree:

- **`envKey` may be re-pointed.** That is how a gateway keeps custody of its own
  credential (`GATEWAY_API_KEY` rather than the vendor's `ANTHROPIC_API_KEY`).
  Naming it also changes *who resolves the key*: the harness then hands it to the
  model call explicitly, everywhere. Leaving it alone keeps pi's own resolution —
  env var, stored credential, **OAuth subscription token** — which is what lets a
  Claude Pro/Max login keep working on a provider whose endpoint merely moved.
- **`api` may not be changed.** A built-in's dialect is fixed. pi composes an
  endpoint override over its built-in catalog and re-points those models' URL
  only; expressing "these models, a different API family" means enumerating every
  model, which is precisely what a custom provider entry is. Honouring the field
  in-process while the sandbox ignored it would split one deployment in half, so
  it throws at boot and names the alternative: if your gateway proxies Anthropic
  but speaks OpenAI's dialect, declare your own prefix and point `models:` at it.
- **`headers` may not be set.** pi learns about a built-in override only through
  its `baseUrl`, and the registry's base URL is not always pi's (`anthropic` is
  `…/v1` here and bare in pi's catalog), so forwarding a headers-only override
  would move the endpoint as a side effect. Silently dropping the header instead
  would break whatever the gateway was promised, so it throws at boot and names
  the same alternative: declare your own prefix.

Why it matters beyond convenience: a gateway is how a deployment gets central
spend accounting, key custody, rate limiting and audit — and a self-hosted or
Azure/Bedrock-fronted model is otherwise unreachable, because it is not one of
the registry's entries.

**Resolution.** `loadConfig()` resolves the shipped registry plus this block
**once**, into a `ProviderRegistry` installed process-wide
(`apps/server/src/config/provider-registry.ts`). Everything downstream reads the
resolved registry rather than the shipped constants, which is what makes one
config key reach four independent code paths:

| Path | What follows the override |
|---|---|
| the cheap helpers (`src/engine/llm.ts`) | request URL, api family, key env var, headers — including the bare-model-id fallback, which used to hardcode `api.openai.com` |
| the sandbox (`agentic-pi`) | `AGENTIC_PI_PROVIDERS` in the sandbox env (container backends) and the `providers` run option (in-process backends); agentic-pi registers the override on pi's `ModelRuntime` |
| the egress allowlist | the resolved `host` is what `providerHosts()` returns, so the firewall permits the gateway ([Sandbox](/spec/09-sandbox)) |
| in-process chat (`src/engine/chat/chat-runner.ts`) | the resolved `baseUrl` and headers, and a synthesized model for a custom provider pi-ai has no catalog entry for |

**Precedence** is the ordinary one — `default < overlay < env` — and merges
**per prefix**, so `ANTHROPIC_BASE_URL` moves one endpoint without dropping a
custom provider declared in `config.yaml`. Within the env layer,
`LASTLIGHT_PROVIDERS` lands **on top of** the per-provider `<PREFIX>_BASE_URL`
vars — the same shape as `LASTLIGHT_MODELS` over `LASTLIGHT_MODEL` in the same
resolver, so the JSON map behaves like its siblings rather than inventing a
"more specific name wins" rule for one block.

**A gateway URL is not a secret**, so it belongs in the version-controlled
overlay `config.yaml` (the opposite of `database.url` — see the note there). The
API key stays in `secrets/.env` under `envKey`.

**Validation is fatal at boot.** An unparseable URL, a custom entry with no
`baseUrl`, or plaintext `http://` on a non-loopback host throws rather than
warns: a dropped override would send the operator's prompts and key to the
vendor, which is exactly what the block exists to prevent.
`http://localhost:4000` is allowed unqualified (the common self-hosted case);
`LASTLIGHT_ALLOW_INSECURE_PROVIDER_URLS=1` extends that to any host.

**Caveat — a loopback gateway and the sandbox.** `normalizeAllowlistHost` drops
`localhost` and private IPs, so such a host never enters the egress allowlist.
That is deliberate rather than a gap: the sandbox has its own loopback and could
not have reached the host's gateway anyway. Use an in-process backend
(`gondolin` / `none`, where the model call runs host-side), or give the gateway
a resolvable name.

### Models / variants override JSON

```json
LASTLIGHT_MODELS={
  "default":   "anthropic/claude-sonnet-5-5",
  "architect": "anthropic/claude-opus-4-7",
  "chat":      "anthropic/claude-haiku-5-5",
  "triage":    "openai/gpt-4-turbo"
}

LASTLIGHT_THINKINGS={
  "default":   "low",
  "architect": "high",
  "reviewer":  "high",
  "triage":    "minimal"
}
```

Keys are phase names from the workflows (e.g. `architect`, `reviewer`)
or skill types (e.g. `chat`, `triage`). `default` is the catch-all.
`config/default.yaml`'s commented examples also name `diagnose` (the CI-failure
classifier that opens both fix workflows) and `pr-fix-retry` — which, when set,
`escalateFixModel` (`src/workflows/fix-policy.ts`) substitutes for `models["pr-fix"]`
above `fix.escalateModelAfterAttempt`, at dispatch, into the run's frozen
options, so the run records the model that attempt actually used.
The leaf is expressed in *attempts* and stays that way, but what it is compared
against is `priorAttempts.length + 1` — the **journal**, not the `attempt`
counter. `attempt` is a budget position that re-arms on a push or a recorded
retry, so keying the model on it downgraded a PR that had already failed three
times back to the base model the moment somebody asked for another go. The
journal survives a retry (and is wiped by a push, where the code genuinely
changed), so it is the count that knows how many times this has actually been
tried. Each retry also leaves a seam line in the journal, so the count runs one
ahead per intervention — the conservative direction. Unset, nothing changes at
any attempt number. `diagnose` is left **unset** on purpose:
those examples are Anthropic models, and pinning one packaged would send that
phase at a provider a deployment overriding only `models.default` has no key for.
Unset it falls through to `default` — a cheap model there is the whole point of
splitting the phase out, so it is worth pinning per deployment.
`pr-review` adds six more: `review-survey` (`survey-units`' one call per
unit), `review-site`, `review-site-pair` and `review-select` (the `sites`
engine, below),
`review-falsify` — the oracle's own key — and `review-triage`, the depth pass
(issue #378).
The `post-review` phase adds one in-process key, `review-summary` (issue #405):
under the evidence pipeline the posted review summary is written by one
tool-free model call AFTER the attention boundary has decided what posts, from
the posted findings only (`src/engine/github/review-summary.ts`). It resolves
through the run's model chain (`models.review-summary || models.default`); a
failed, empty or oversized reply, or a review with nothing to post, falls back
to a summary rendered in code, and the `summary` in `findings.json` is never
posted beyond its leading re-review ledger. The rendered summary is brief and
kind: a clean first review reads "Looks good — no issues to raise."; a clean
**re-review** (the bot reviewed an earlier head — an `@bot review` of the same
head is not one) thanks the author and says it is good to merge — unless a
point an earlier review raised is still open (a `Still open` ledger line, a
finding recorded `alreadyRaised`, or an unresolved, non-outdated inline thread
of the bot's; a failed thread read counts as open), when it thanks them and
claims nothing more. A human whose standing review is CHANGES_REQUESTED is
named instead of talked over — a clean pass reads "Nothing to add beyond the
changes @x requested, which are still open.", and posted findings are "on top
of" that request — since nothing the bot adds or omits lifts it. The
model-written summary is told the same.
`review-site`, `review-select` and `review-falsify` are the keys with a
**fall-through**: each phase's `model:` template is an `{{#if}}` /
`{{#if !x}}` pair rendering `models.review-survey` (`review-site`,
`review-falsify`) or `models.review` (`review-select`) when the key is unset,
because a bare `{{models.review-site}}` would render *empty* and resolve to the
default model rather than to the intended one. None ships set. `review-site` is
the one worth pinning: cheap investigators (`openai/gpt-6-luna`,
`opencode/deepseek-v4-flash`, medium) beat Haiku on recall and posted precision
at ¼–½ the cost (`docs/plans/pr-review-units-sites.md`), but a packaged default
must be a provider every deployment has a key for, so it is left to the
overlay. `review-site-pair` has **no** fall-through, on purpose: unset, the
pair is OFF. Set, every selected site gets a second investigator on that model
(the `site-00N-b` branches of `site-review`), because two models' blind spots are disjoint —
on the replay, luna + deepseek found nearly twice luna's gold at 0.90 real-rate
(`docs/plans/pr-review-units-sites.md`, H5). `select` merges what the two agree on.

**`review-survey` is the one key `config/default.yaml` ships SET**, to
`anthropic/claude-haiku-5-5` — the opposite of the `diagnose` rule
above, and deliberately. It is not a cost downgrade: on review *recall* Haiku
4.5 beats Sonnet 4.6 on two independent evals (41.2% vs 22.1% on the Martian
corpus), so it is the better model for hypothesis generation, which is what a
survey does. Unset it fell through to `default`, and every recall, cost and
latency number recorded for the evidence pipeline assumes a Haiku survey — so
the silent fall-through meant an operator who turned the pipeline on ran a
configuration nothing had measured. A wrong-provider
failure is loud on the first run; a quietly-different model is not. **A
non-Anthropic deployment must therefore override `models.review-survey` in its
overlay**, as it already overrides `models.default`.

**`review-triage` ships SET for the same class of reason**, to the same Haiku
build. The phase exists to *save* spend, so falling through to `default` would
put the deployment's main review model on the one pass whose whole value is
being cheap — and its task is smaller than a survey's: read a bounded diff,
answer with one word. It carries the same caveat: a non-Anthropic deployment
must override it.
Resolution at dispatch (`resolveModel` / `resolveVariant`, `src/config/config.ts`):
per-type if present, else `default`, else the base `LASTLIGHT_MODEL`.
A repo's `.lastlight/lastlight.yml` can add per-task entries on top for runs
against that repo (see the per-repository layer above). Thinking values are pi-ai's
`ThinkingLevel`: `off | minimal | low | medium | high | xhigh`.

### Sandbox

| Var | Purpose | Default |
|---|---|---|
| `LASTLIGHT_SANDBOX` | backend: `docker` / `gondolin` / `smol` / `none` / `kubernetes`. `gondolin` and `none` run agent tooling on the harness host and are for local development and evals only; docker refuses the boot without a reachable Docker daemon and the sandbox image (`spec/09-sandbox.md` → "Boot check of the backend") | `docker` (config `sandbox.backend`) |
| `MAX_TURNS` | agent loop budget per session | `200` (config `sandbox.maxTurns`) |
| `SANDBOX_MEMORY_LIMIT` | docker only — per-sandbox `--memory`/`--memory-swap`. Raised from `2g` because a type-aware `lastlight facts` pass peaks at 2.4–3.0 GB on a bare tree and 3.5–4.4 GB on an installed one; an OOM there exits 134 with no envelope, which a review cron then re-dispatches every 30 min. Lower it on a small host — the cost is n × this per concurrent sandbox. | `8g` |
| `SANDBOX_CPUS` | docker only — per-sandbox `--cpus`. A positive number; anything else is ignored with a warning. | half the host's cores, at least 1 |
| `SANDBOX_DISK_SIZE` | docker only — `--storage-opt size=` cap on a sandbox's writable layer, used only where the storage driver enforces it (overlay2 on xfs with `pquota`, btrfs, zfs, devicemapper; probed once). | `20g` |
| `SANDBOX_TMP_SIZE` | docker only — size of the tmpfs `/tmp` a sandbox gets where the writable layer can't be capped. Its pages count against `SANDBOX_MEMORY_LIMIT`. | `2g` |
| `LASTLIGHT_MODEL_GATEWAY` | docker only — `false` turns off the model-gateway default (`sandbox.modelGateway`). | `true` |
| `LASTLIGHT_SANDBOX_OTEL_ENDPOINT` | kubernetes / smol — an OTLP collector the sandbox may export to (one that holds the backend credentials itself). Without it those sandboxes get OTEL labels only, never the backend endpoint or its headers. | unset |
| `SANDBOX_DATA_VOLUME` | docker only — named volume or bind-mount path | `lastlight_agent-data` |
| `SANDBOX_PIDS_LIMIT` | docker only — per-sandbox `--pids-limit` (a positive integer; anything else warns and uses the default) | `4096` |
| `LASTLIGHT_SANDBOX_NETWORK_STRICT` / `LASTLIGHT_SANDBOX_NETWORK_OPEN` | docker only — the networks strict and `unrestrictedEgress` sandboxes join; `default` = docker's default bridge (harness outside compose) | `lastlight_sandbox-strict` / `lastlight_sandbox-open` |
| `LASTLIGHT_SANDBOX_NETWORK` | docker only — **deprecated**: sets the strict network only (warns once); `default` applies to both | unset |
| `LASTLIGHT_DNS_STRICT` / `LASTLIGHT_DNS_OPEN` | docker only — the coredns IP passed as `--dns` | `172.30.1.10` / `172.30.2.11` |
| `LASTLIGHT_HOST_GIT_CONFIG_GLOBAL` | operator/test only — a git config file that the harness's host-side git reads as its global config (e.g. to map GitHub URLs onto local mirrors). Never read from a checkout | unset (`/dev/null`) |
| `SMOLVM_BIN` | smol only — `smolvm` CLI path | `smolvm` |
| `SMOLVM_IMAGE` | smol only — OCI ref OR local `docker save` archive | `lastlight-sandbox:latest` |
| `LASTLIGHT_K8S_NAMESPACE` / `K8S_SANDBOX_IMAGE` / `LASTLIGHT_K8S_STORAGE_CLASS` / `LASTLIGHT_K8S_WORKSPACE_SIZE` / `LASTLIGHT_K8S_RUN_AS_USER` / `LASTLIGHT_K8S_HARNESS_ENDPOINT` / `LASTLIGHT_K8S_HARNESS_NAMESPACE` / `LASTLIGHT_K8S_HARNESS_POD_LABELS` | kubernetes only — override the matching `sandbox.kubernetes.*` config key | see `K8S_DEFAULTS` in `src/config/config.ts` |
| `LASTLIGHT_K8S_CPU_LIMIT` / `LASTLIGHT_K8S_MEMORY_LIMIT` / `LASTLIGHT_K8S_EPHEMERAL_STORAGE_LIMIT` | kubernetes only — override `sandbox.kubernetes.resources.limits.{cpu,memory,ephemeralStorage}`; a malformed quantity or a limit below its request throws | none / `8Gi` / `10Gi` |
| `LASTLIGHT_EGRESS_DOH_URL` | overrides `sandbox.egress.openResolverUrl` (validated at load) | `https://cloudflare-dns.com/dns-query` |
| `LASTLIGHT_ARTIFACT_MAX_TOKEN_BYTES` / `LASTLIGHT_ARTIFACT_MAX_TOKEN_ENTRIES` | kubernetes artifact uploads: total bytes / files one upload token may store | `268435456` / `10000` |

Unknown `LASTLIGHT_SANDBOX` values log a warning and fall back to the
file/default backend. `none` is for local dev only — no isolation. `smol`
(experimental) runs agent work in a smolvm micro-VM; it needs a host
hypervisor + the `smolvm` CLI, and its `--allow-host` egress is
IP-pinned per host rather than apex+subdomain. `kubernetes` runs each phase as a
bare Pod in a dedicated namespace. See `09-sandbox.md` for both.

The `kubernetes` block is the one config sub-tree resolved lazily rather than at
boot: `sandbox.kubernetes` in YAML is guarded field-by-field into
`config.kubernetes` (present fields only, no defaults), and
`resolveKubernetesConfig()` applies **env override → that block → `K8S_DEFAULTS`**
at each call site.

### Build assets

Where the per-phase build handoff docs (`architect-plan.md`, `status.md`,
`executor-summary.md`, `reviewer-verdict.md`, `guardrails-report.md`, the
`explore-*` docs) live. Config block `buildAssets.location` (file/overlay) or
the env override below.

| Var | Purpose | Default |
|---|---|---|
| `LASTLIGHT_BUILD_ASSETS` | `repo` / `server` | file/default `repo` |
| `BUILD_ASSETS_DIR` | server-mode store root | `$STATE_DIR/build-assets` |

- **`repo`** (default) — the agent writes the docs into `.lastlight/<issueKey>/`
  inside the target repo and publishes them onto the working branch with
  `github_publish` (`include: [".lastlight"]`, one signed commit). PR
  bodies link them via `{{branchUrl}}`/`{{artifactUrl}}` → GitHub blob URLs.
  Byte-for-byte the historical behaviour.
- **`server`** — the docs are externalized to
  `$STATE_DIR/build-assets/<owner>/<repo>/<issueKey>/`, never committed. The
  executor stages the store's docs into the workspace before each phase and
  harvests changed docs back afterwards (`stageArtifactsIn`/`harvestArtifactsOut`
  in `src/engine/agent-executor.ts`). For **pre-cloned** workflows (build, pr-*)
  on a whole-workspace backend (docker/none/smol) the staged dir is the
  **workspace root** — a sibling of the checkout, reached by the agent via
  `{{issueDir}}` = `../.lastlight/<issueKey>` — so neither `git add -A` nor the
  publish's working-tree diff can structurally see it (`buildAssetsRelocated`,
  `hostRepoDirFor`). gondolin mounts only
  cwd, so there (and in repo mode) the dir stays the in-repo `.lastlight/<key>/`
  and is git-excluded as a backstop. Prompts gate their doc publish behind
  `{{#if !externalizeArtifacts}}`, and `{{artifactUrl}}` resolves to a dashboard deep link
  (`/admin/?tab=artifacts&repo=…&key=…&doc=…`). The admin API exposes the store
  read-only at `/admin/api/artifacts[/:owner/:repo/:key[/:doc]]`.

Unknown `LASTLIGHT_BUILD_ASSETS` values log a warning and fall back to the
file/default location.

### State and paths

| Var | Purpose | Default |
|---|---|---|
| `STATE_DIR` | root for all persistent state | `./data` |
| `DB_PATH` | SQLite file (unused when `DATABASE_URL` names a `postgres://` server) | `$STATE_DIR/lastlight.db` |
| `DATABASE_URL` | state DB — a libsql-style URL (`file:…`, `:memory:`) or `postgres://…`; wins over `DB_PATH`; also settable as `database.url` in YAML | unset |
| `DATABASE_DRIVER` | how a `postgres://` URL is carried: `pg` (node-postgres TCP pool) or `neon` (`@neondatabase/serverless` WebSocket pool). Unset auto-detects from the host (`*.neon.tech` → `neon`) | unset |
| `DATABASE_POOL_MAX` | Postgres pool ceiling (`database.poolMax`) | `10` |
| `LASTLIGHT_SESSIONS_DIR` | JSONL session envelopes (dashboard reads here) | `$STATE_DIR/agent-sessions` |
| `BUILD_ASSETS_DIR` | server-mode build-asset store root | `$STATE_DIR/build-assets` |
| `LASTLIGHT_OVERLAY_DIR` | deployment overlay root — `config.yaml` + asset overrides (`workflows/prompts/`, `workflows/scripts/` (the workflows' shell scripts), `skills/`, `agent-context/`, `crons/`) + `secrets/`, and TypeScript workflows (`workflows/<name>.ts`, adding or replacing one; see [Workflow Engine → Customisation and overlays](/spec/06-workflow-engine#customisation-and-overlays)). A workflow YAML file in its `workflows/` fails the boot. Boot fails loudly if it's set but missing or unpopulated. | unset (no overlay) |
| `WEBHOOK_PORT` / `PORT` | webhook listener port | `8644` |

**Which one wins.** The state DB target resolves first-hit-wins:
`DATABASE_URL` → overlay `config.yaml` `database.url` → `config/default.yaml`
`database.url` (ships `null`) → `file:` + `dbPath` (i.e. `DB_PATH` or
`$STATE_DIR/lastlight.db`). `database.url` rides the ordinary config resolver,
so the dashboard's `/config` provenance tree shows where the effective value
came from. A `postgres://` URL selects the **Postgres runtime** — an
external/managed server, pooled, with its own generated migrations (see
[State](/spec/10-state#dialect-posture)). Setting none of these is the
pre-Drizzle behaviour, so existing deployments are unaffected, and SQLite
remains the default.

**Put a `postgres://` URL in `DATABASE_URL`, not in `config.yaml`.** It is a
valid YAML slot, which is exactly the trap: the overlay is a git repo with a
GitHub remote, so a credentialed URL there is a password pushed to a remote,
and the dashboard's masking happens at render time and cannot un-commit
anything. `lastlight server setup` writes this one slot to
`instance/secrets/.env` for that reason. Credentials in a `postgres://` value
are masked by VALUE wherever they appear in the `/config` provenance tree and
in the boot log — never by key, since `url` must keep matching `publicUrl` and
`avatarUrl`, and a `file:` URL should stay legible.

### Durable run state (`durable:`)

The `BlobStore` port (`src/storage/`, #435 engine design decisions 17–19) holds
run state that must outlive a workspace, and disposable caches. Two namespaces
with opposite failure rules: `runs/<runId>/…` (step outputs, checkpoints — a
missing blob is a loud `RunBlobMissingError`) and `cache/<kind>/…` (a miss, or
a failing store, is just a slower path; today only the unit-survey reply
cache). The sandbox `ArtifactBackend` sits on the same port.

| Key | Purpose | Default |
|---|---|---|
| `durable.blobStore.adapter` | `local` (files) or `s3` (AWS S3, Cloudflare R2, MinIO, GCS interop) | `local` |
| `durable.blobStore.local.root` | local store directory | `$STATE_DIR/blobs` |
| `durable.blobStore.s3.bucket` | required for `s3` | — |
| `durable.blobStore.s3.region` / `.endpoint` / `.prefix` / `.forcePathStyle` | region (`auto` for R2); non-AWS endpoint (no credentials in the URL — refused); key prefix to share a bucket; path-style addressing (MinIO) | unset / unset / unset / `false` |
| `durable.retentionDays` | how long a terminal run's durable history and `runs/` blobs are kept (whole days ≥ 1) | `90` |
| `durable.enabled` | **retired** (#435 Phase 3): the durable workflow engine is the only engine and always runs. An overlay that still sets the key loads, with a warning, and the key is ignored | — |
| `durable.gateTimeoutHours` | a durable approval gate still pending this long is rejected through the decision path (the workflow sees `approved: false`, responder `lastlight`); `null` = never, as for YAML gates | `null` |

| Env var | Purpose |
|---|---|
| `LASTLIGHT_BLOB_S3_ACCESS_KEY_ID` / `LASTLIGHT_BLOB_S3_SECRET_ACCESS_KEY` / `LASTLIGHT_BLOB_S3_SESSION_TOKEN` | S3 credentials. Env-only; registered for log redaction at boot. Unset = the AWS SDK's default chain (instance/task role, `AWS_*` env, shared profile). |

The S3 SDK is imported dynamically on first use, so a local-store deployment
never loads it, and its type declarations are kept out of the program
(`tests/storage/s3-sdk-isolation.test.ts`). A malformed `durable:` block fails
the boot, naming the key.

There is **no** `WORKFLOW_DIR` env var and no `workflowDir` config field: assets
resolve layer-wise (built-in root ⊕ overlay root, plus a per-run repo layer), not
from a single directory. `builtInRoot` is derived from the location of
`config/default.yaml`.

### Approval gates

| Var | Format |
|---|---|
| `APPROVAL_GATES` | comma-separated gate names, e.g. `post_architect,post_triage` |

Parsed into `Record<string, boolean>` (`parseApprovalGates`, `src/config/config.ts`) —
and, unlike every other key, it *replaces* the file `approval` map wholesale
rather than merging over it. A workflow asks
`ctx.approval("post_architect")` only when `post_architect` is `true` in the
run's map. Missing names are *implicitly disabled* — there is no
"enable all" mode.

### Dashboard

| Var | Purpose | Default |
|---|---|---|
| `ADMIN_PASSWORD` | enable password login. At least 16 characters (`MIN_ADMIN_PASSWORD_LENGTH`) and not a placeholder (`isPlaceholderSecret`), else boot exits 78 | empty |
| `ADMIN_SECRET` | HMAC key that signs admin and `/api/*` session tokens | unset — generated and persisted to `$STATE_DIR/admin-secret` |
| `LASTLIGHT_AUTH_DISABLED` | `true`/`1` runs the admin API and `/api/*` open when **no** login method is configured (local development only; boot warns). Ignored, with a warning, when a login method is set | unset |
| `PUBLIC_URL` | absolute base URL for outbound links, and the base of the MCP OAuth redirect URI (`<PUBLIC_URL>/oauth/mcp/callback`) | derived from `DOMAIN` or unset (the MCP sign-in then uses the admin request's origin) |
| `DOMAIN` | TLS domain, used to derive `PUBLIC_URL` as `https://<DOMAIN>` | unset |

**Placeholder values.** `isPlaceholderSecret` (`src/admin/admin-secret.ts`) is
the one list of published template values, read by the boot checks on
`ADMIN_SECRET`, `ADMIN_PASSWORD`, `WEBHOOK_SECRET` and `JIRA_WEBHOOK_SECRET`: `lastlight-dev-secret`,
`generate-a-strong-secret-here`, anything starting `change-me` / `change_me` /
`changeme` / `your-` / `your_` (so `CHANGE_ME`, `your-secret-here`,
`your-webhook-secret`), a `<…>` template literal, and `...`. Compared trimmed
and lowercased.

**Password login backoff** (`src/admin/password-backoff.ts`). One global,
in-memory counter on `POST /login` with a password (not per address): after 5
failures within 60 s it answers `429` with `Retry-After` for 15 s; each further
failure once that lapses doubles the wait, capped at 60 s. A success resets it,
as does 60 s without a failure after the last wait lapsed; it logs a `warn` each
time it engages. GitHub and Slack sign-in and `/token/refresh` are unaffected, so
an OAuth login still works while it is engaged. Being global, anyone who can
reach `/login` can keep password login closed; the low cap bounds the wait once
they stop (accepted in `THREAT-MODEL.md`, Not wanted).

**`ADMIN_SECRET` is optional** and resolved once at boot (`resolveAdminSecret`,
`src/admin/admin-secret.ts`). Unset or empty, the harness reads
`$STATE_DIR/admin-secret`, or creates it with 32 random bytes (hex, written
atomically at mode `0600`) and reuses it on every later boot, so sessions survive
restarts. Set, it must be at least 16 characters and not a known placeholder
value (`change-me…`, `<…>` template literals and similar); otherwise boot exits
`78`. The key is registered for log redaction and shared by the admin API and
`/api/*`. Tokens are stateless, so changing `ADMIN_SECRET` — or deleting the
generated file — signs every session out.

**Session tokens** (`src/admin/auth.ts`) are stateless: an HMAC-signed payload
`{ exp, sessionStart, epoch, method?, login?, slackUserId?, slackTeamId?,
slackTeamDomain? }`, checked against one `TokenKeys` resolved at boot and shared
by the admin API and `/api/*`. A token is accepted only while all of this holds:

| Rule | Detail |
|---|---|
| Lifetime | `exp` is 12 h after minting (`TOKEN_TTL_SECONDS`) |
| Key | password sessions are signed with `HMAC(ADMIN_SECRET, "pw:" + sha256(ADMIN_PASSWORD))`, every other token with a key derived from `ADMIN_SECRET` — so a password change ends every password session, and rotating the secret ends everything |
| Method enabled now | the token's `method` (`password` / `github` / `slack`) must be configured at this boot; a method-less token is accepted only in `disabled` mode, never under `on` |
| Session epoch | `epoch` must equal `$STATE_DIR/session-epoch` (random hex, mode `0600`, beside `admin-secret`; created on first boot) |
| Ceiling | `now − sessionStart ≤ 30 days` (`SESSION_MAX_AGE_SECONDS`); no `exp` is minted past it |

`POST /token/refresh` (public, so a lapsed token can renew) accepts a token up to
7 days past `exp` (`REFRESH_GRACE_SECONDS`, never past the ceiling), then
re-checks the identity (`src/admin/session-recheck.ts`) and mints a token with
the same `sessionStart`, method and identity. GitHub sessions re-ask org
membership with the App's installation token, `GET
/orgs/{GITHUB_ALLOWED_ORG}/members/{login}` (`GitHubClient.isOrgMember`; needs
the App's org **Members: read**, and is skipped for `GITHUB_ALLOWED_ORG=*`) —
the user's OAuth token is never stored. Slack sessions are refused when
`SLACK_ALLOWED_WORKSPACE` no longer matches the team they signed in from, then,
when `SLACK_BOT_TOKEN` is set, `users.info` of the stored user id must return a
user that is not deleted and is in the same team; with no bot token the user
cannot be re-checked, so a Slack session is not renewed (`slack_recheck_unavailable`):
it lasts one 12 h token and the user signs in again. Every error refuses (fails
closed). A refusal is `401 { error, reloginRequired: true }`. The new token is
minted only while the renewed token's epoch is still current — checked in the
same synchronous step that stamps it (`createToken`'s `expectEpoch`), after the
re-check's network call — so a revoke-all that lands during a refresh is not
outlived.

`POST /admin/api/auth/revoke-all` (authenticated; `lastlight auth revoke-all`)
replaces the session epoch, signing every session out — the caller's included —
and is recorded as `auth.revoke-all`. Open SSE streams end with it: every admin
stream (`sessionBoundSSE`, `src/admin/session-stream.ts`) re-verifies the token
that opened it every 30 s (`STREAM_SESSION_RECHECK_MS`) and at once on an epoch
bump, and the first failed check closes the response — so expiry, the 30-day
ceiling and a disabled login method end a stream too. The dashboard reconnects
with a ticket from its refreshed session. Tokens minted by older versions (30-day,
raw-secret signature, no epoch) are refused: their holders sign in again once.

**A token never rides a URL** (where proxy and access logs keep it).
`authMiddleware` reads only the `Authorization: Bearer` header; `?token=` is not
a credential anywhere. Two kinds of one-time code, random 32 bytes, held in the
process (`src/admin/one-time-codes.ts`), single-use and good for 60 s, stand in
where a header cannot be sent:

| Code | Issued by | Redeemed by |
|---|---|---|
| Stream ticket | `POST /stream-ticket` (authenticated) → `{ ticket }` naming the caller's token | `?ticket=` on a `GET …/stream` (SSE; `EventSource` cannot set headers). The named token is then verified as usual, so a ticket dies with its session |
| Login code | an OAuth callback (bound to the nonce the dashboard put in sessionStorage and on `authorize?nonce=`, carried across the round trip in the `lastlight_login_nonce` cookie), or `POST /auth/login-code { nonce }` (authenticated; the CLI handoff, nonce = the CLI's `state`) | `POST /auth/exchange { code, nonce }` (public) → `{ token }`; a wrong nonce burns the code, so a code planted in another browser by a crafted `/admin/?login_code=` link is refused there |

OAuth `authorize` answers `400` without a well-formed `nonce`, and the callback
fails (`oauth_state`) when its nonce cookie is missing. The OAuth callbacks
redirect to `/admin/?login_code=…`; `lastlight login`'s loopback listener gets
`?code=&state=` and redeems the code itself. The dashboard hands a code only to
a `cli_callback` of exactly `http://127.0.0.1:<port>/callback` or
`http://localhost:<port>/callback` (no credentials, query or fragment), after the
user clicks Authorize. The listener binds `127.0.0.1`, checks `state` in
constant time, and answers a callback with a missing or wrong `state` 400 and
ignores it (it gives up after 20). The CLI's `followSSE` sends its
token as a header.

The dashboard renews its token in the background (`POST /token/refresh`) once
under 6 h remain, checking every 10 minutes and when the tab regains focus. A
refused renewal ends the session: a GitHub session goes straight back through
GitHub OAuth (which returns at once for an already-authorised app); any other
returns to the login screen.

**Auth mode** (`resolveAuthMode`, `src/admin/auth.ts`) is resolved once at boot
and applied to both the dashboard's admin API and the `/api/*` trigger routes:

| Mode | When | Behaviour |
|---|---|---|
| `on` | **any** login method is configured — `ADMIN_PASSWORD` **or** a working OAuth provider (Slack needs client id + secret + `SLACK_ALLOWED_WORKSPACE`; GitHub also needs `GITHUB_ALLOWED_ORG`) | every non-public route needs a valid token |
| `refuse` | no login method, `LASTLIGHT_AUTH_DISABLED` unset | every non-public route answers `401` naming the settings to configure; `POST /login` and `POST /token/refresh` answer `503`; boot warns |
| `disabled` | no login method and `LASTLIGHT_AUTH_DISABLED=true` | the API is open; boot warns. Local development only |

A configured login method always wins: `LASTLIGHT_AUTH_DISABLED` cannot open an
instance that has a way to log in. `scripts/dev-local.sh` (what `pnpm dev` and `dev:server`
run) sets it automatically when no login method is configured and the caller
has not set it; any other start (`pnpm start`, the Docker image) does not.

The routes that answer without a token are an **exact** path list (mounted under
`/admin/api` or bare): `/login`, `/token/refresh`, `/auth-required`, the four
Slack/GitHub OAuth `authorize`/`callback` routes, `/auth/exchange`, and `/admin/api/health`
(which answers `{ status: "ok" }` and names no filesystem path).
`GET /auth-required` returns `{ required, mode, error?, password, slackOAuth,
githubOAuth }` — `mode` is `on` / `refuse` / `disabled`, and `error` is present
under `refuse` — so the login screen shows the right methods (no dead password
box for an OAuth-only gate) or explains that none is configured. `POST /login`
refuses password auth — never minting an open token — whenever auth is on but no
password is set; it mints an open-access token only under `disabled`.

Request bodies are capped: an artifact `PUT` at 10 MiB, everything else under the
admin API and `/api/*` at 25 MiB (`413` past the limit).

Every `/admin/*` response (dashboard HTML, static assets and the API) carries
`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
`Content-Security-Policy: script-src 'self'; object-src 'none'; base-uri 'self';
frame-ancestors 'none'` and `Referrer-Policy: same-origin`, unless the handler
already set that header (the artifact routes set their own sandboxing CSP — see
[Phases and prompts](/spec/07-phases-and-prompts)). The dashboard therefore runs
no inline script: its pre-paint theme script is the file `theme-init.js`.
The shipped `Caddyfile` additionally sends `Strict-Transport-Security` and
`nosniff` on every site and strips the `Server` header.

**The "my repos" filter** (`teamVisibility`, issue #169) offers each
GitHub-authenticated admin a header toggle that narrows every list to the
managed repos their GitHub org teams own, **plus the ones their own account
owns**. The ownership half closes a gap that was pure artefact rather than the
deliberate approximation the rest of the feature makes: teams are an *org*
concept, so a repo under a personal account can never be granted by one, and a
strictly team-derived answer hid every personal repo an instance managed — on a
mostly-personal deployment, most of the dashboard. The test is
`owner === login`; the tempting restatement "the owner is not an organization"
selects the same set on a single-owner instance and is a disclosure bug on any
other, putting everybody else's personal repos into your filter. It costs no
extra request — the owner is already in the managed string — and it is derived
per request rather than persisted, so it re-intersects with the live managed
list and has no cache of its own to go stale. An **incomplete** team answer
(`truncated` / `error`) is deliberately *not* rescued by it: "your own repos
plus an unknown fraction of your teams'" would confidently hide the org repos
the failed half would have contributed. `GET /admin/api/me/repos` returns
`{ repos, synced, reason }`, which the SPA passes back as the `?repos=` query
filter on the run lists (so paging and totals stay honest) and applies locally
to the session list.

**Opt-in, off by default, remembered per browser.** That inversion is
load-bearing. Team grants describe **involvement, not access** — an org owner
reaches every repo without a team grant anywhere — so applied as a default this
hides people's own work. Measured against the live `nearform` install: of 8
managed repos, one maintainer's single team covered 4, and the 4 it hid included
`nearform/lastlight`, on which they hold `admin` via org ownership. Applied as a
filter somebody switched on, the same narrowing is exactly what they asked for,
and one click undoes it. So the toggle is never pre-applied, and the feature is
never described to a user as visibility or access.

**The control renders whenever `enabled` is on — not only once grants
resolve.** It used to appear only when there were real grants to narrow to,
which hid it in precisely the state where somebody needs it: they have just
created a team or granted it repos, and the answer they must invalidate is
cached for `ttlMinutes`, behind a stale-while-revalidate read that serves the
old value once more after expiry. `POST /me/repos/resync` and the SPA hook's
`resync()` both existed; nothing in the UI ever called them, so the only route
back was waiting out the TTL and reloading twice. The unresolved states now
render explanatory and retryable, naming the `reason` (no teams, no GitHub
identity, over budget, GitHub error) with the re-sync on the control itself.
`teamVisibility.enabled: false` is the one state it is still not drawn in —
and the one a re-sync provably cannot change, since `resync()` short-circuits
on that flag before it reaches GitHub. The mapping from each `reason` to the
rendered state is pinned in `tests/admin/dashboard-repo-scope.test.ts` against
the server's own `VisibilityReason` union, so adding a reason without deciding
how the UI answers it fails the build.

The `enabled` flag is the **operator** switch, and needs a setup step: grant the
GitHub App the organization **`Members: read`** permission, subscribe it to the
`team` / `membership` / `organization` webhook events, and re-consent the App on
each installation. Without that the resolver fails open and nothing is filtered
for anyone — the control still appears (the operator asked for it) and says why
it has nothing to offer, which is how an operator finds out the setup step is
outstanding instead of seeing a feature that silently did nothing. `repos: null` is the fail-open sentinel meaning
"no filter" — returned for a password/Slack login, an `allowedOrg: "*"`
deployment, an over-budget resolution and any GitHub error. This is **not**
access control: the server keeps returning global data on `/workflow-runs`,
`/sessions` and `/stats`.

### Web search (opt-in per phase)

| Var | Provider |
|---|---|
| `TAVILY_API_KEY` | Tavily |
| `EXA_API_KEY` | Exa |
| `BRAVE_SEARCH_API_KEY` | Brave |

These are forwarded into the sandbox env *only when* the agent step
sets `webSearch: true` (`explore`'s research steps and `answer`)
(`executeAgent` in `src/engine/agent-executor.ts`, gated on `config.webSearch`).
Auto-detection precedence:
Tavily > Exa > Brave. Provider API keys (Anthropic / OpenAI /
OpenRouter) are forwarded unconditionally.

### Telemetry (OpenTelemetry)

Off by default; `LASTLIGHT_OTEL_ENABLED=true` is the master switch (a bare
`OTEL_EXPORTER_OTLP_ENDPOINT` does **not** enable it). Standard `OTEL_*` vars
configure the exporter endpoint/headers/resources. A run exports a nested
OpenInference span tree — `lastlight.workflow.run` (CHAIN) → `.workflow.phase`
(CHAIN) → `.agent.execute` (AGENT) → per-turn (LLM) → per-tool (TOOL) — with
per-turn/per-run tokens + cost, so an OpenInference backend (e.g. Arize Phoenix)
renders a proper agent tree. Each turn span also records what the response
reported about itself (`LlmResponse`): `gen_ai.response.model` — which a gateway
such as OpenRouter or OpenCode Zen may set to something other than the requested
`llm.model_name` — plus `lastlight.llm.stop_reason`, `.raw_stop_reason` and
`.provider_thinking_level`. Constants: `src/telemetry/openinference.ts`; tree:
`AgentSpanTree` (`src/telemetry/pi-events.ts`).

A **feedback signal** (issue #255) exports one more span,
`lastlight.feedback.signal` (OpenInference `EVALUATOR`), carrying
`feedback.{source,emoji,score,sentiment,anchor.kind,anchor.url}` plus
`langfuse.score.user_feedback` + `.data_type` for Langfuse's vocabulary. The
reactor's identity is content, so it rides behind
`LASTLIGHT_OTEL_INCLUDE_CONTENT` like every other content value.

The span is **parented on the original run's span**, reconstructed from
`workflow_runs.trace_id` / `span_id` as a remote context. That is the whole
point: a 👍 arrives minutes or days after the run's spans have closed, so
starting a span *now* would produce a disconnected second trace that no backend
can relate to the work. Instead the score lands on the trace it grades. With no
recorded trace (telemetry was off during the run) it exports as its own root
span — losing the association beats losing the signal.

Caveat worth stating plainly: **Langfuse does not yet map `langfuse.score.*` to
first-class Scores on its OTLP ingest path** ([langfuse discussion
#14652](https://github.com/orgs/langfuse/discussions/14652)). Today the
attributes ride along on a span that is correctly placed on the trace; they
become a real Score the day that ships, with no change here. Phoenix reads the
`EVALUATOR` span kind today.

Metrics: `lastlight.feedback.signals` (counter) + `lastlight.feedback.score`
(histogram — a distribution, not a sum, so one 🎉 cannot cancel one 👎 and
report silence).

| Var | Purpose | Default |
|---|---|---|
| `LASTLIGHT_OTEL_ENABLED` | master switch for all telemetry export | `false` |
| `LASTLIGHT_OTEL_SERVICE_NAME` | OTEL `service.name` (also `OTEL_SERVICE_NAME`) | `lastlight` |
| `LASTLIGHT_OTEL_INCLUDE_CONTENT` | attach (truncated) prompt/message/tool content to spans | `false` |
| `LASTLIGHT_OTEL_FORWARD_TO_SANDBOX` | emit telemetry from inside the sandbox too | `true` |
| `LASTLIGHT_OTEL_STRICT` | throw on OTEL init/export-setup failure instead of warning | `false` |
| `LASTLIGHT_OTEL_METRICS_ENABLED` | export OTLP metrics; `false` = traces only, for a backend that rejects metrics (e.g. Phoenix) (overlay `otel.metrics`) | `true` |
| `LASTLIGHT_OTEL_COLLECTOR_HOSTS` | extra collector hosts added to the gondolin egress allowlist | unset |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | OTLP/HTTP encoding: `http/protobuf` (default) or `http/json` | `http/protobuf` |

### Misc

| Var | Purpose | Default |
|---|---|---|
| `BOOTSTRAP_LABEL` | label for issues that set up missing guardrails | `lastlight:bootstrap` |
| `LASTLIGHT_HOLD_LABEL` | the HOLD label a maintainer applies to stop Last Light acting on an issue or PR (overlay `hold.label`) | `lastlight-ignore` |
| `EXPLORE_DEFAULT_REPO` | `owner/name` — where a Slack-started `explore` files its spec (overlay `explore.defaultRepo`). Frozen into the run's options at dispatch and rendered into the publish prompt, so it works on every sandbox backend; unset, the spec goes to the repo the baseline names, else the run's own repo | unset |
| `REVIEW_POSTS_CHECK` | post a Check Run on PR head SHA after pr-review | `false` |
| `MAX_CONCURRENT_WORKFLOWS` | global cap on sandboxed workflow runs executing at once; excess triggers are persisted as `queued` and admitted FIFO as slots free (overlay `concurrency.maxWorkflows`) | `4` |
| `MAX_QUEUE_WAIT_MS` | how long a `queued` run may wait before it's dropped (cancelled with a "waited too long" notice) by the admission sweeper (overlay `concurrency.maxQueueWaitMs`) | `3600000` (1 hr) |
| `LASTLIGHT_FEEDBACK_ENABLED` | master switch for reaction-derived eval signals (overlay `feedback.enabled`) | `true` |
| `LASTLIGHT_FEEDBACK_GITHUB` | opt into the GitHub reaction poller — GitHub sends no webhook for reactions, so this half must be polled (overlay `feedback.github`) | `false` |
| `LASTLIGHT_FEEDBACK_OTEL` | export each signal as a span on the run's own trace (overlay `feedback.otel`) | `true` |
| `LASTLIGHT_FEEDBACK_WINDOW_DAYS` | how long a GitHub anchor stays in the poll rotation (overlay `feedback.windowDays`) | `14` |
| `LASTLIGHT_GIT_CREDENTIALS` | **inert** — legacy credentials-file path; git auth now flows via a github.com-scoped `http.extraheader` (`GIT_CONFIG_*` env), not a credentials file | unset |
| `LASTLIGHT_WRITE_GLOBAL_GIT` | when `"1"`, also write the bot identity + `http.extraheader` auth to the harness user's global `~/.gitconfig` (non-sandboxed direct-exec path only) | `0` |
| `LASTLIGHT_GIT_SHA` | core git SHA baked into the image (Dockerfile `ARG`); surfaced by `GET /admin/api/server/info` for the dashboard drift banner | empty → "unknown" |
| `LASTLIGHT_BUILD_DATE` | build date baked alongside `LASTLIGHT_GIT_SHA` | empty |
| `LASTLIGHT_CORE_VERSION` | override the overlay's `deploy.version` core-version pin (git tag/ref); `server update\|setup` checks core out at it and the drift banner compares against it | overlay `deploy.version`; `main`/`latest`/unset = track main |

### CLI client

The published `lastlight` thin client (`packages/cli/src/cli.ts`) reads its own env:

| Var | Purpose | Default |
|---|---|---|
| `LASTLIGHT_URL` | server URL | `http://localhost:8644` |
| `LASTLIGHT_TOKEN` | auth token (checked against `ADMIN_PASSWORD`) | empty |
| `LASTLIGHT_HOME` | working dir for the host-local `lastlight server` lifecycle commands (checkout + `instance/` overlay + override symlink) | `~/lastlight` (or saved `serverHome`) |

The CLI is also the host control plane: `lastlight server
setup\|start\|stop\|restart\|update\|status` shell out to `git` + `docker
compose` in `LASTLIGHT_HOME` (resolved `--home` → env → `serverHome` in
`~/.lastlight/config.json` → `~/lastlight`). `server update` reproduces the
production `deploy.sh` flow (pull overlay → converge core → **pull prebuilt
images** → check the overlay's TypeScript workflows in the new agent image and
extract their graphs → `up -d --remove-orphans` → force-recreate egress sidecars + check their static IPs → health-check).
The workflow check (`lastlight-workflows check`, see
[Workflow Engine → Customisation and overlays](/spec/06-workflow-engine#customisation-and-overlays))
runs only when the overlay has `workflows/*.ts`; a failure stops the deploy
before anything restarts (`--skip-workflow-check` skips it).
By default it *pulls* the four images from GHCR
(`ghcr.io/nearform/lastlight-{agent,sandbox-base,sandbox,sandbox-qa}`, published
on GitHub Release by the `images` job of `.github/workflows/publish.yml`; the
same job also publishes a fifth image, `lastlight-agent-qemu`, for the
gondolin/k8s path, which the compose stack doesn't use and `server update`
doesn't pull) at the tag
`resolveImageTag` returns — the overlay `deploy.version` pin, else `:latest` —
and re-tags each to its local name so compose + the harness (fixed names in
`src/sandbox/images.ts`) find them unchanged; `--local` builds from source
instead (the old `docker compose build` waves). After a healthy `up` it then
**prunes superseded images** — deleting the old `ghcr.io/nearform/lastlight-*`
version tags beyond the newest `KEEP_IMAGE_VERSIONS` (2) per repo — overridable
per host with `deploy.keepImageVersions` (a positive integer) — plus the
just-deployed tag, and on a pinned deploy a stale `:latest`, then `docker image prune -f` for the dangling leftovers of
repeated `:latest` re-pulls (each version is ~12 GB across the four repos, so
without this a host fills up). Best-effort and skippable with `--no-prune`.
These run on the server, unlike the rest of the CLI which targets a remote
instance over HTTP.

**Core-version pin.** The overlay drives *which core version* an instance runs
via `deploy.version` in its `config.yaml` (or the `LASTLIGHT_CORE_VERSION` env
override) — read by `readCorePin()` (`src/config/core-pin.ts`). `server update`
pulls the overlay first, then, if a pin is set, `git fetch --tags` + `git
checkout <tag>` (detached HEAD) instead of `git checkout main` + `pull --ff-only
origin main`; `server setup` applies the same pin before its first build. Unset,
or the sentinels `main`/`latest`, mean track `main`. When pinned, the drift
surfaces (`server status`, the dashboard `GET /server/info` banner) compare the
running image's SHA against the pinned tag rather than `main` HEAD — so "behind"
means "pin bumped, redeploy needed", and an already-pinned instance shows a
quiet "pinned vX.Y.Z" label instead of an update nudge. This makes bumping
`deploy.version` in the overlay repo the declarative trigger for a CI/CD deploy.

`lastlight fork <workflow>` (host-local, `packages/cli/src/fork-cli.ts`) copies a
built-in workflow's TypeScript into the `instance/` overlay as
`workflows/<workflow>.ts` (version `<v>-fork.1`, `forkedFrom` recorded), which
replaces the built-in at startup; `--with-assets` also copies every prompt and
skill it declares, which then shadow the built-ins by logical name, and
`--upstream-diff` shows what changed in the built-in since the fork. An overlay
may also add a workflow with a new name; a workflow YAML file in an overlay's
`workflows/` fails the boot (see
[Workflow Engine → Customisation and overlays](/spec/06-workflow-engine#customisation-and-overlays)).
`lastlight fork agent-context [file]` does the same
for the persona files (`soul.md` / `rules.md` / `security.md`). The forked
assets are then surfaced as overrides: `lastlight server status` prints an
**Overrides** section (each asset tagged *shadows default* or *added*) and the
dashboard's Config tab gains an **Overrides** pane reading
`GET /admin/api/overrides` — both backed by the shared
`enumerateOverlayAssets` enumerator (`packages/shared/src/overlay-assets.ts`), which
also backs the per-repo asset list on `GET /admin/api/repos/:owner/:repo/config`.

## YAML-only config keys

These have no env var — they're set in `config/default.yaml` or the overlay's
`config.yaml` (a repo may set only the subset marked below, within
`repoConfig.allowKeys`).

| Key | Type / default | Meaning | Repo-settable |
|---|---|---|---|
| `managedRepos` | `string[]`, `[]` | The repos Last Light acts on. **Empty is meaningful**: the effective list is then sourced from the GitHub App *installation* (fetched at boot, kept live by `installation` / `installation_repositories` webhooks). A non-empty list wins and restricts to exactly those repos. Enforced at ingress **and** at the `dispatchWorkflow` choke point. Surfaced by `GET /admin/api/managed-repos` (configured / installation / effective / source). An approved (or `autonomy.repos`) name is **pinned** to its GitHub repository id (`harness_settings` row `managed-repo-ids`): on approval, and for names approved elsewhere the first time the grant shows them (`learnRepoIdPins`, at boot after discovery and every minute). A pinned name is managed — and buildable — only while the delivery's `repository.id`, else the live grant, shows that same repository under it, and not while a fully loaded grant lists it nowhere (`repoIdConflict`), so a reused owner/repo name never inherits an approval. Removing a repo drops its pin; approving it again re-pins it. | no |
| `requireRepoApproval` | `boolean`, `false` | When `true`, a repo gets work only once approved: the effective list is the approved list even when it is empty, so a repo newly granted to the App waits until an operator approves it. The approved list and this flag can also be changed live from the dashboard (Config → Managed repos); the first dashboard change stores both in the state database, and from then on the stored values win over these two keys. | no |
| `botName` | `string`, `last-light` | The GitHub App slug, no `[bot]` suffix. Single source of truth for the bot's identity — derives the `@mention` handle the router triggers on, `botLogin` (`<botName>[bot]`, the self-comment/self-review filter), and the git commit author. Env: `GITHUB_APP_BOT_NAME`. | no |
| `webhooks` | list, `[]` | Outgoing webhook endpoints: `{ url, secretEnv, events?, repos? }`. `url` is http(s) without credentials; `secretEnv` names the env var holding the HMAC key (unset or shorter than 16 characters = boot error); `events` defaults to all of `run.started`, `run.approval_requested`, `run.finished`, `autonomy.held`; `repos` (exactly `owner/repo`) defaults to every repo. A malformed entry stops the boot, naming it. The dashboard's config view shows each URL's origin only. See `03-integrations.md` § Outgoing webhooks. | no (top-level on purpose: a repo may set `notifications`) |
| `workflows` | map of workflow name → options, `{}` | Per-workflow options (#435 Phase 6): `workflows.<name>:` sets options of that workflow's `options` schema, built-in or overlay. Laid over what the rest of the config maps to its options (its `configLayer`) by `configOptionLayer`, so it is frozen into each run at dispatch like every other option. Checked at boot against the registered definitions (`validateWorkflowOptionBlocks`, `src/workflows/workflow-options.ts`): an unregistered workflow, a key the schema does not declare (nested keys too, reported dotted) or a value it rejects fails the boot (exit 78), naming the key. A non-mapping block fails `loadConfig`. | **no** — operator-only; a repo layer's `workflows` is dropped with `key-not-allowed` even when an operator allow-lists it |
| `routes` | **retired** (#435 Phase 6) | Which workflow reacts to which event or request is each workflow's own `on:` triggers (`05-router.md`). An overlay `config.yaml` that still sets `routes:` (even `{}`) **fails the boot** (exit 78) with: "`routes:` is no longer supported … fork the workflow that should handle it (`lastlight fork <workflow>`) and edit its `on:`. Remove `routes:` from <path>." | no |
| `disabled.workflows` | `string[]`, `[]` | Workflow names dropped at asset-load time. | **yes** (a repo opting *itself* out; refused at dispatch) |
| `disabled.crons` | `string[]`, `[]` | Legacy spelling of `crons.disable`, unioned into it — and additionally drops the cron's definition at load time, so it is the harder kill. | **yes** |
| `disabled.prompts` / `disabled.skills` / `disabled.agentContext` | `string[]`, `[]` | Drop a prompt (by path or basename), a skill, or an agent-context file (exact filename or stem). | no |
| `crons` | `{ enable, disable }`, both `[]` | Cron participation — see the per-repository layer above for the per-layer meaning. | **yes** |
| `approval` | `Record<string, boolean>`, `{}` | Gate name → enabled, for every run. `APPROVAL_GATES` replaces this wholesale. | **yes**, both ways |
| `models` / `variants` | maps | Per-task model / reasoning-effort. | **yes** |
| `sandbox.backend` / `sandbox.maxTurns` / `sandbox.kubernetes` | see Sandbox above | Backend selection + the k8s block. | no |
| `sandbox.modelGateway` | `boolean`, `true` | Docker backend: route every provider whose key env var is set through the model gateway sidecar, so no provider key reaches a sandbox (see `sandboxGateway` above). `false` turns the default off; a provider's own `sandboxGateway` still wins. Boot warns, naming them, about every keyed provider left outside the gateway. Env: `LASTLIGHT_MODEL_GATEWAY`. A non-boolean fails the boot. | no |
| `sandbox.egress.allowHosts` | `string[]`, `[]` | Extra hosts the **strict** sandbox egress allowlist admits on top of the built-in list (GitHub, the resolved provider hosts, the public package registries) — a registry mirror, an internal artifact host. Each entry matches the host and every subdomain; a leading dot (`.artifacts.example.com`) is accepted and means the same. Appended last to `defaultAllowlist()` (`src/sandbox/egress-allowlist.ts`), de-duplicated, so every backend picks it up: gondolin / smol / none via the run's `EgressPolicy`, kubernetes via its `CiliumNetworkPolicy`, docker via the generated nginx + coredns configs (an operator host is never removed by the model-gateway filtering). **Validated at load**, failing the boot (exit 78) with an `Invalid config: sandbox.egress.allowHosts[i]` error naming the entry: not a list, a non-string or empty entry, any `*` (including the allow-all sentinel — allow-all stays the per-step `unrestrictedEgress`), an IP literal, a URL / port / path, a single-label name, `localhost` / `*.localhost`, or a cloud-metadata name (`169.254.169.254`, `metadata.google.internal`). Boot logs the added hosts once. Each host is somewhere the agent can send data, so add them deliberately. | no — the repo layer's `sandbox` key is a profile NAME (below); a repo's `sandbox: { egress: … }` is a non-string and is dropped with `invalid-value` |
| `sandbox.egress.openResolverUrl` | `string`, `https://cloudflare-dns.com/dns-query` | The DNS-over-HTTPS resolver (JSON API, `application/dns-json`) the docker **open** firewall's guard resolves every client SNI through before it connects (`renderEgressOpenGuardJs`, `src/sandbox/egress-firewall-config.ts`). Env `LASTLIGHT_EGRESS_DOH_URL` overrides it. **Validated at load** (exit 78, `Invalid config: sandbox.egress.openResolverUrl …` or `… LASTLIGHT_EGRESS_DOH_URL …`): https only; no credentials, query or fragment (the guard appends `?type=A&name=…`); an IP literal only when it is not in a reserved range; not `localhost` / `*.localhost` / `metadata.google.internal`; a host with at least one dot. Installed by `loadConfig` (like `allowHosts`), so the harness and compose's `egress-init` write the same guard; nginx reads it at start, so a change needs `lastlight server update`. Privacy: in open mode every hostname an agent connects to is also sent to this resolver. | no |
| `sandbox.profiles` / `sandbox.defaultProfile` / `sandbox.repoProfiles` | `{}` / `null` / `{}` | Named sandbox profiles — see "Sandbox profiles" below. | a repo picks one by name (`sandbox: <name>`), never defines one |
| `sandbox.{agentTimeoutSeconds,commandTimeoutSeconds,untilBashTimeoutSeconds}` | `1800` / `300` / `30` | Default budgets when a step sets no `timeoutSeconds`: one agent turn (every backend — docker, smol, kubernetes `activeDeadlineSeconds`, gondolin), a bash step, and an `iterate` loop's `untilBash` check. | no |
| `claudeCode.{tokenEnv,readyTimeoutSeconds,stallMinutes,pollSeconds}` | `CLAUDE_CODE_OAUTH_TOKEN` / `60` / `15` / `2` | The `claude-code` runtime ([Sandbox](09-sandbox.md#claude-code-runtime), `docs/claude-code-runtime.md`): the harness env var holding the operator's `claude setup-token` token, how long the CLI may take to show its input box, how long a quiet transcript may last before the phase is `error_stalled`, and the end-of-turn poll interval. Inert unless a `models.<role>` names `claude-code/<model>`. A malformed value stops the boot. | no |
| `gate.{timeoutSeconds,maxTimeoutSeconds,phaseTimeoutSeconds}` | `900` / `1500` / `2400` | One full build/test gate command; the operator ceiling on a repo's `timeoutSeconds`; the budget for a phase that runs a gate (build `guardrails_gate`, executor). Validated at load: `timeoutSeconds <= maxTimeoutSeconds < phaseTimeoutSeconds`. Seeded on the run context as `{{gate.timeoutSeconds}}` etc. | `timeoutSeconds` only, clamped |
| `buildAssets.location` | `repo` \| `server` | Where build handoff docs live. | no |
| `concurrency.maxWorkflows` / `.maxQueueWaitMs` | `4` / `3600000` | Global admission cap. | no |
| `answerLimits.{perAuthorPerHour,perRepoPerHour}` | `3` / `20` | Caps on `answer` runs started by a newly-opened issue, which anyone who can open an issue can start: the `issueIsQuestion` guard counts this workflow's runs on the repo (and, for the first, those the issue author started) in the last hour, and skips the event with `rate limited: …` once either count reaches its cap. The check and the count are one step (`src/workflows/triggers/run-limits.ts`): each run the guard admits is reserved in the same tick, and the count is the rows started before the process plus the larger of the rows since and the process's own reservations, so a burst of deliveries cannot all pass one stale count. A failed DB read still limits on the reservations. The counts are read and the limit checked before the guard's classifier call (and before `reporterRetriage`'s adds-info call), so an event past the limit costs no model call; the reservation follows the call. The classifier calls themselves spend a separate budget of twice each cap (`CLASSIFIER_CALLS_PER_RUN`, counted in process), reserved before the call whatever it answers, so an author whose issues or comments the model keeps refusing stops reaching the model. The skip is logged (`trigger-guards`), never commented; `issue-triage` does not take a rate-limited question either. `0` turns a cap off. | no |
| `triageLimits.{perAuthorPerHour,perRepoPerHour}` | `5` / `30` | The same caps, counted the same way, on `issue-triage` runs anyone can start: an issue opened (`issueIsWork`) or reopened (`issueRunLimited`), and a reporter's re-triage comment (`reporterRetriage`; a maintainer's comment is not capped). | no |
| `reviewLimits.{perAuthorPerHour,perRepoPerHour}` | `10` / `60` | Caps on `pr-review` runs of **fork** pull requests, which anyone who can fork a public repo can open and push to. Applied in `preparePrDispatch` (`src/engine/pr-dispatch.ts`) after the dispatch gate says `run`, so a head already reviewed, a draft or a mode skip costs nothing, on every route (event, check settle, sweep). Counted per PR author (the snapshot's `authorLogin`) per repo and per repo, through the same `RunRateLimiter`; the per-author count is the process's reservations (a review row's `triggered_by` is the event's sender, not the PR author), the per-repo count also reads every `pr-review` row on the repo. Same-repo PRs and explicit requests (`@bot review`, `/api/run`) are not counted. The skip is logged (`dispatch`), never commented; the sweep offers the PR again. `0` turns a cap off. | no |
| `cleanup.sandbox.{enabled,reapOnCompletion,sweepSchedule,retentionHours,maxDirs}` | `true` / `true` / `"0 * * * *"` / `12` / `40` | Sandbox-workspace reaping: reap an ephemeral run's workspace on terminal success, plus an hourly TTL + LRU backstop sweep that bounds the reusable per-PR cache. See `09-sandbox.md`. | no |
| `feedback.{enabled,github,pollSchedule,windowDays,maxAnchorsPerTick,retentionDays,otel}` | `true` / `false` / `"*/30 * * * *"` / `14` / `500` / `90` / `true` | Reaction-derived eval signals (issue #255): a 👍/👎 on something the bot wrote, scored against the run that wrote it. **Two switches because the two surfaces cost different things.** Slack is event-driven and free — `reaction_added` is a real event, so `enabled` turns on a webhook handler and nothing else. GitHub delivers **no webhook for reactions at all**, so `github` opts into a poller and ships **off**. What bounds that poller is the data, not the schedule: it polls individual bot comments ("anchors"), never issues; each retires after `windowDays`; and `maxAnchorsPerTick / 100` is exactly how many batched GraphQL requests a tick may issue, at one rate-limit point each. Env: `LASTLIGHT_FEEDBACK_ENABLED` / `_GITHUB` / `_OTEL` / `_WINDOW_DAYS`. | no — it governs API spend and telemetry export, neither of which is a target repo's business |
| `teamVisibility.{enabled,ttlMinutes,maxTeamsPerUser,maxPagesPerTeam,maxRequestsPerResolve}` | `false` / `60` / `50` / `20` / `60` | GitHub team-based per-repo visibility in the admin dashboard (issue #169): a GitHub-authenticated admin sees only the managed repos their org teams can reach. **UI declutter, not access control** — every list endpoint still returns global data and the filtering happens in the browser, which is what licenses the budgets: every one of them, when blown, shows *more* than necessary rather than a partial list. **Ships off**, because it needs the App's organization `Members: read` permission and therefore a re-consent on each installation. Nothing is crawled up front: a person's teams are resolved on their first dashboard request via one `Organization.teams(userLogins:)` GraphQL query per org plus a page or two per team, then cached for `ttlMinutes` — so the cost tracks the *user's* team count, not the org's repo count. `team` / `membership` / `organization` webhooks invalidate the cache; `POST /admin/api/me/repos/resync` is the manual fallback. No env vars. | no — it governs API spend and who sees what |
| `repoConfig.{enabled,allowKeys,allowedModels,allowAssets}` | see the per-repository layer above | The operator's bounds on the repo layer. | **never** — a repo can't widen its own bounds |
| `deploy.version` | `string \| null`, `null` | Core-version pin (git tag/ref). Deployment config, not runtime behaviour. Env: `LASTLIGHT_CORE_VERSION`. | no |
| `bootstrap.label` / `explore.defaultRepo` | see Misc | `explore.defaultRepo` reaches the `explore` port's options through `configLayer` (`DurableConfigView.exploreDefaultRepo`) and its publish prompt as `{{defaultRepo}}`. Env: `BOOTSTRAP_LABEL` / `EXPLORE_DEFAULT_REPO`. | no |
| `hold.label` | `string`, `lastlight-ignore` | The **HOLD** label. A maintainer applies it to any issue or pull request and Last Light stops acting on that subject entirely — no triage, no review, no fix, no merge, and no comment. It is checked at the dispatch gate above every other guard except a failed PR read, and in the router as a subject-level hard ignore so non-PR-scoped workflows honour it too; it beats an explicit `@bot …` request, which earns exactly one reply naming the label. Removing it resumes the bot with no record to clear — that liveness is why it is a label rather than a stored verdict. Distinct from `requires-human`, which the bot *writes* as a notification and nothing reads. See [Router](/spec/05-router#the-hold--the-first-gate). Renaming it changes what the code gates on; the packaged prompts create the **default** name in their `github_ensure_labels` pass, so a rename also wants a forked prompt (or the label created by hand). Env: `LASTLIGHT_HOLD_LABEL`. | no — a repo that could rename it could rename it to something nobody applies |
| `review.{postsCheck,placeholderCheck,sweepPendingGraceMinutes,trigger,requestLabel,skipDraft,generatedPaths,skipUnchangedDiff,triage}` | `false` / `true` / `60` / `after-checks` / `null` / `true` | When a `pr-review` run is triggered, and whether it posts the `last-light/review` check. `after-checks` means "once the head SHA's checks **settle**, either colour" — so the review can read and cite the CI result, and a push-storm collapses to one review per settled SHA. There is no settled-*and-passing* sub-mode: a PR whose CI never goes green would then never be reviewed at all. Enforced by `resolveReviewTrigger` (`src/engine/pr-decisions.ts`) at the [dispatch gate](/spec/05-router#reviewtrigger--one-resolver-every-route) — **one** implementation, on every route, with `src/cron/review-discovery.ts` reduced to a candidate finder. `on-request` is served by `requestLabel`, an `@bot review` comment, and the Re-run button on the check; `review_requested` is opportunistic only, since GitHub App bot users are not selectable in the reviewer picker. `generatedPaths` lists paths whose contents are DERIVED rather than authored — lock files, minified bundles, generator output. When **every** path changed since the review we posted matches one, the re-review is skipped: per-head dedup was the only suppression gate, so a lock-file re-derivation was a new head SHA and therefore a second formal review (issue #271). It never suppresses a first review, an explicit request, or a push that also touched a hand-written file; `[]` turns it off. Patterns match the full repo-relative path only: `*` stops at a `/`, a whole `**` segment matches any number of directories, so a pattern meant to match at any depth starts with `**/` (the shipped defaults do). Paths under `.github/`, scripts, `Dockerfile*`, Makefiles, other CI/install config, install manifests (`package.json`, `go.mod`, `Cargo.toml`, `pyproject.toml`, `requirements*.txt`, `Gemfile`, `composer.json`, `pom.xml`, …) and any source, markup or compiled file by extension (`.ts`, `.js`, `.py`, `.go`, `.html`, `.wasm`, …) are never generated whatever the list says or the name claims (the shipped defaults are lockfiles, `go.sum` and `*.min.css`), a rename counts its old path as well as its new one, the delta counts only when the reviewed SHA is an ancestor of the head, and an APPROVE carries over a lockfile change only when the deterministic lockfile check passes — see [the router page](/spec/05-router). `skipUnchangedDiff` (default **on**, issue #378) is the gate `generatedPaths` structurally cannot be: it skips a re-review whose **three-dot diff `base...head` is byte-identical** to the one we reviewed. A `Merge branch 'main' into feature` push changes no line the author wrote but produces a new head SHA whose delta since the last review is every file the base brought in, so no path-based rule could ever suppress it; comparing a hash of the PR's own patch at the two head SHAs asks the question directly. It also covers a rebase that preserves the tree and an empty force-push, and correctly does **not** fire when the base touched a file the PR also touches. Every degraded read — a compare truncated at GitHub's 300-file cap, a binary file with no `patch`, a failed request — is `null` and dispatches. `placeholderCheck` (default **on**) governs only the `queued`/`neutral` placeholder a *deferred* review leaves on PR attention: `false` means the check appears only once a review actually dispatches, so under `after-checks` nothing of ours sits on a PR while its CI runs — it still shows in-progress and then the verdict (or "didn't complete"); the cost is that a required `last-light/review` has nothing to wait on until the review starts. `sweepPendingGraceMinutes` (default **60**) bounds the sweep's exemption from the `pending` deferral: it reviews a still-pending head only once the oldest pending check started that long ago (`PrState.checksPendingSince`), so the next :00/:30 tick after a push no longer reviews mid-CI; an undatable pending state still dispatches. `triage` is the depth pass at the head of `pr-review` — see [the workflow engine](/spec/06-workflow-engine) and the router page. Env: `REVIEW_POSTS_CHECK` (`postsCheck` only). | **yes** — `postsCheck`/`skipDraft` add-only, `trigger` clamped to the lower automation tier, `generatedPaths` superset-only, `skipUnchangedDiff` downward-only, `requestLabel` free; `placeholderCheck`, `sweepPendingGraceMinutes` and `triage` operator-only |
| `review.analysis.{enabled,maxSpecObligations,maxObligations,obligationContract,mint,siteConcurrency,siteTop,surveyUnitConcurrency,surveyUnitsTimeoutSeconds,probes,probeLifecycleScripts,probeTypecheck,probeCoverage,prepareTimeoutSeconds,coverageTimeoutSeconds,probeRounds,maxProbes,falsifyTimeoutSeconds,maxInlineComments,maxBodyComments}` | `false` / `40` / `48` / `minimal` / `all-in-diff,registrations` / `6` / `5` / `16` / `600` / `off` / `false` ×3 / `300` / `900` / `2` / `8` (`null` = no cap) / `600` / `5` / `5` (`null` = unlimited) | The **review evidence pipeline** (`docs/plans/pr-review-units-sites.md`). `enabled: false` reproduces the two-phase review: every analysis phase skips, and the `review` phase's prompt (`prompts/review.md`) renders its `baseline` arm — the classic skill nudge plus a curated Context section. Every variable the block governs stays *absent* from the template context rather than present-and-empty, a locked decision: `skip_if` coercion reads absence as off. Anything that is not literally `true` is off. With `enabled: true` there is **one analysis path**, and it writes the `findings.json` that `post-review` posts: `facts` → `seed` → `units` → `survey-units` → `units-ingest` → `site-plan` → `site-review` → `merge` → `select` → `site-finalize` → `reconcile` (described in the paragraph below the table); `review` then runs only on a `light` re-review. `facts` runs `lastlight-facts all` and **stages the diff once** (`--stage-diff`: `.lastlight/pr-review/diff/index.md` plus one patch per changed file, which the site investigators read), and `seed` turns its envelope into `obligations.json` — obligations naming **both ends** of a mechanism, because a one-ended seed measures *worse* than no seed (IRIS ablation: −3). The **`spec` axis** (issue #271's fix 6) adds one obligation per acceptance criterion in the linked issue or PR body — the criterion verbatim, and the PR's changed files as candidates with `found: false` — built harness-side (`buildSpecObligations`, `src/engine/review-spec.ts`) and projected as one line of JSON, `specObligationsJson`, which the `units` phase writes to `spec-obligations.json` and cuts into units with the rest. It costs two extra best-effort GitHub reads per dispatch (`resolveSpecContext`, `src/engine/pr-state.ts`). **Obligations are bounded PER FAMILY, and `maxObligations` is only the total backstop**: `contract` 12 · `enforcement` 12 · `state` 8 · `security` 8 · `tests` 8 (`FAMILY_CAPS`, `packages/code-facts/src/seed.ts`), because cross-family ranking prices incommensurable mechanism classes against each other (measured across the eight gate cases: `contract` minted 89 while `security` minted 3); `maxObligations` defaults to `48`, the ceilings' sum, so it cannot bind unless one is raised, and it is threaded to the CLI as `--max-obligations`. Every truncation is counted in `dropped[]`. `maxSpecObligations` bounds the `spec` family alone — a **safety bound**, not a clamp (it shipped at `6` and discarded 5 of 11 human-written criteria once the axis worked). **`obligationContract`** (`minimal` ships; `full`) is stamped into `obligations.json` by `lastlight-facts seed --contract`; today it only changes how strictly the `discharge` post-check in `units-ingest` grades — `minimal` degrades it to its `test -s` floor. (It was the control of 2026-08-23's regression on the since-removed agent survey: `full` moved discharge compliance 0/33 → 33/33 and matched gold 4-of-5 → 0-of-5.) **`mint` widens the seeder, and both rules are ON by default** — `all-in-diff` (a `contract` obligation for a changed symbol whose every reference is also in the diff) and `registrations` (a `security` obligation ordering route/hook registrations); `""` restores the pre-D2 set (8-case confirm: internal paired +10/−1, p=0.006). It reaches the CLI as `--mint <spec>` only when non-empty, an unknown token exits 2, and what was asked is stamped into `obligations.json`. **`siteConcurrency`** is the `site-review` fan-out's declared width, **clamped by the active sandbox backend** — as written on `none`/`docker`, one on `gondolin`, `smol` and `kubernetes`; its old name `surveyConcurrency` is mapped onto it per config layer before the merge. **`maxProbes`** caps how many hypotheses `probe-plan` puts in front of `falsify` (`null` = no cap) — inert while the probe phases are not attached (below). The keys `surveyEngine`, `reviewEngine`, `independentReview`, `adjudicate`, `jevModel`, `admit`, `jevTimeoutSeconds` and `surveyPasses` were **removed** with the engines they selected (as were `internalFloor` / `thresholds` before them): an overlay that still pins one boots, and `loadConfig` names each ignored key in one warning. | no |

**The one analysis path.** The unit survey (`docs/plans/pr-review-units-sites.md`) is three phases ending in `hypotheses/<family>.jsonl`: `units` (bash: `lastlight-facts units` cuts the PR into deterministic units — a changed symbol, a file's module-scope regions, one `pr` unit for obligations no unit holds — renders each unit's complete model request into `units.json`, and writes the harness-built spec obligations to `spec-obligations.json` for it to place), `survey-units` (in-process, below) and `units-ingest` (bash: `lastlight-facts units-ingest` validates each reply and writes the hypothesis rows; an obligation whose unit never answered still gets a row saying so, then each family's `discharge` post-check is **reported, never failed on**). `survey-units` is an app effect (`pr-review:survey-units`) that runs on the harness, with no sandbox and no agent: **one bounded, non-agentic model call per unit** on `models.review-survey` (thinking level from `variants.review-survey`), up to `surveyUnitConcurrency` in flight (no backend clamp — they are HTTP requests, not sandboxes, so lower it only for provider rate limits; it floors at 1), all under one whole-phase deadline, `surveyUnitsTimeoutSeconds`. A unit not finished by the deadline is recorded `ok: false` (`phase deadline`) and the phase still succeeds — it succeeds on every path inside the phase, because a red phase here would post nothing and `units-ingest` already records every gap. Its calls write one virtual transcript and one `executions` row, and replies are cached in the BlobStore's `cache/unit-survey/<owner>/<repo>/` namespace (`$STATE_DIR/blobs/…` on the default local store), keyed on the resolved endpoint, thinking level, system text and request, so a re-review re-asks only the units whose request changed. Because the phase reads and writes the workspace from the harness, **config load refuses `review.analysis.enabled: true` on the `kubernetes` backend** (no host checkout), naming both keys. The `sites` engine (`docs/plans/pr-review-units-sites.md`) then turns the rows into the review. The hypothesis rows are only a VOLUME signal — where many independent units pointed is where an investigator looks — and five phases run: `site-plan` (bash: `lastlight-facts sites --plan` clusters the rows into sites — distinct-unit votes, window 20, span ≤ 60, test-file sites ranked after every other site so they fill only free slots — and writes `sites/plan.json`, one brief per site for the top `siteTop` — 5 by default, 1–8; with `models.review-site-pair` set, a second `site-00N-b` slot per site re-briefs it for the second model — and `sites/branches.json`, the manifest listing only those real slots), `site-review` (a dynamic `branches_from:` fan-out over that manifest, capped at 16, so a PR with two sites runs two investigators; one investigator per slot on `models.review-site`, or `models.review-site-pair` for the `-b` slots, each reading the PR's title, body and closed issues as `{{prIntent}}` — a claim to check, never a reason to close — each gated by `sites --check <site-id>`: 1–3 grounded findings each carrying an `importance` of `must-fix` / `worth-mentioning` / `nit`, or a probe-backed `none`; `on_branch_gate_failure` re-runs a failing branch once), `merge` (bash: `sites --merge` pools the findings as `F1…Fn` and proposes cross-site duplicate groups by line proximity), `select` (one agent call on `models.review-select`, a two-iteration `generic_loop` gated by `sites --check-select` — every pooled finding in exactly one item; it reads the PR's prior reviews, inline threads and comments as `{{priorDiscussion}}` — one GraphQL read, `src/engine/pr-discussion.ts` — and marks an item that repeats an already-raised point `alreadyRaised`, which `site-finalize` files `internal`) and `site-finalize` (bash: `sites --finalize` writes `findings.json`, severity from importance, a `nit` filed `internal`, every hypothesis row in `internal[]`; a missing or invalid selection falls back to one item per pooled finding). `reconcile` (`lastlight-facts findings --repair`) is the floor under `site-finalize`: every hypothesis `findings.json` does not account for is filed `internal`, and hypothesis-derived severities are stamped. Every step is `all_done`, so each runs on whatever the last one left, and `post-review` depends on `review` alone with **`none_failed`**: a failed `review` never posts, but a `review` skipped by its own guard (the pipeline is on) posts what `site-finalize` + `reconcile` wrote — so a failed `select`, `site-finalize` or `reconcile` still posts. `review` skips on one scratch flag, not a context key: `runner.ts` seeds `scratch.reviewTriage.skipReview` (`reviewTriageSeed`, `src/engine/review-triage.ts`) whenever the pipeline is on, and the light harvest replaces the whole namespace, which drops the flag — so a `light` re-review runs `review` (and every analysis phase skips on the tier guard). A context-key guard would survive the harvest and a light review would post nothing; an absent flag runs `review`, the direction every failure here points. The agent survey fan-out, the adjudicator and its `dossier` / `jev-classify` phases were removed (docs/plans/pr-review-units-sites.md): on the Martian held-out 18, `sites` with cheap investigators beat the Haiku-investigated arm on recall and posted precision at ¼–½ of the cost.

**The probe phases are kept but NOT ATTACHED.** `prepare`, `probe-plan` and `falsify` each also skip on `falsifyAttached != true`, a key no code projects — nothing in the sites engine reads their output yet, so `probes` buys nothing until they are wired back in (docs/plans/pr-review-units-sites.md, stage 5). What follows describes them as they will run once attached.

**`probes` is a second switch under the same block, and it is TRI-STATE** (`off` | `static` | `full`) — because it was conflating two decisions. One boolean gated `prepare` and `falsify` identically, so the only way to reach the executable oracle was to buy an install of the pull request author's dependencies into the workspace, and those are not the same purchase. `review-falsify.md` was already written for the zero-install world: it reads `.lastlight/pr-review/probes/env.json` as a fact, branches on `installed: false`, and records anything it cannot run as `unprobed` with a stated reason. Under **`static`** `prepare` still runs, with `--no-install`, so `env.json` exists and says `install: "skipped"` with `installed` still read off the filesystem; the phase costs a package-manager detection and one file write, which is why its budget is 60 s + 30 rather than the operator's install budget. The oracle's productive work there is a cost-ordered ladder in the prompt, every tier of which is zero-install: a differential `git` probe against `origin/<base>` and `HEAD`; an isolated pure function copied into `probes/<id>.mjs` and run under plain `node`; a binary that is already on disk; and a `lastlight-facts` re-query scoped to the claim — the tier that grounds a verdict in an artefact no earlier pass produced, which is where an oracle's value comes from. That ordering follows the measured literature rather than intuition: the large false-positive-elimination results come from pipelines that never compile the project at all (Tencent's industrial study, 94–98% eliminated by a scanner that "does not require code compilation", arXiv:2601.18844; LLM4PFA 72–96% at 3 of 45 true positives lost, arXiv:2506.10322, contrasting itself with IRIS precisely because IRIS needs a buildable repo). **A bare `true` coerces to `static`**, which is the one compatibility property of the change: no deployment or eval overlay gains an install by upgrading, and anything else — including the truthy strings — is `off`, the direction every switch in this block fails. **`full`** is what buys a review workspace with a `node_modules` in it. That one fact is what makes a `tsconfig` that `extends` a bare package specifier resolve — without it tsgo excludes the project, the case drops to tier 2 and the `contract` family emits nothing (measured over 50 real PRs: tier-1 cases 21 → 5) — and it is the only route to a coverage artifact, without which the `tests` family is *not measured* rather than clean — the absence that is why that family has no survey branch today. It also hands a later phase an installed tree to analyse. Two costs nothing meters: there is **no disk guard** anywhere — not in `prepare`, not in `prepareTree`, not in the workflow — and the warm-workspace refresh is deliberately `git clean -fdx -e node_modules`, so a `node_modules` PERSISTS across reviews by design. `full` is therefore a permanent per-target disk cost with nothing watching the volume. `falsifyTimeoutSeconds` (600) is the oracle's own whole-phase ceiling across every round, which it did not have while `probeRounds` was doing duty as a budget it cannot be: a round count bounds how many times a loop may go round, not what it may spend. `probeLifecycleScripts` is **off as a security default**: the install runs at a pull request head, so a `postinstall` there is code the PR author wrote executing on the operator's infrastructure, and nothing `probes` exists for needs it. `probeTypecheck` runs the repo's own `tsc --noEmit` for per-line diagnostics — *not* a CI re-run, since `checksState`/`ciSection` are already in the context. `probeCoverage` is the one step in the pipeline that runs a test suite, which is why it is its own switch and why it never guesses a command, only one the repo itself named. The last two keys are the **attention boundary** (WP6b), and they are the only ones that change what a human sees. `maxInlineComments` (10) is a budget, not a filter: everything past it is ranked by severity and rendered into the review body under *"Additional findings"* — still posted, still visible, never dropped. Ten comes from *"Does AI Code Review Lead to Code Changes?"* (22k+ real review comments), which found concise hunk-level actionable findings substantially likelier to cause a change; the wall that paper warns about is *twenty*, which is a muted bot rather than twice the signal of ten. It is a ceiling rather than a budget that bites — measured inline volume is 1–5 per PR, so it has never bound, and the overflow lands in the body either way, which is why moving it from 8 costs no recall. **The boundary no longer reads `confidence` at all.** Two keys once did — `thresholds`, a per-family bar of 0.30–0.60, and `internalFloor` (0.15) — and both were **removed in 2026-09**. `finding.confidence` measured AUROC **0.228 [0.171, 0.299]** over 516 findings from 20 preserved case-runs, labelled by the same MATCH judge a live run uses: a strong signal pointing the *wrong* way, because the model prices certainty about an observation and it is surest where nothing is wrong (withheld findings carried a higher median confidence, 0.99, than posted ones). The deletion cost no recall: across the preserved archive, of every gold finding not posted inline, 12 were demoted because the adjudicator itself wrote `body`, 6 were off-diff and 1 was withheld `adjudicated` — **zero** to `below-floor` or `below-threshold`. An overlay still pinning either key is accepted and ignored, with a warning naming them. The disposition of every finding is still written to `.lastlight/pr-review/disposition.json` — *"what did we know and not say?"* has to be answerable, or a withheld tier is a dark drop rather than an attention boundary. The boundary's one judgement rule left is **not a confidence rule at all**: a finding whose supporting hypotheses are **all clean discharges** is tiered `internal` — recorded, never posted. A clean discharge is a row the survey closed with `QUOTE` **and** a `failureScenario` present and explicitly `null`, i.e. *"I looked, I quote the line, and it is fine"*, so a finding built entirely out of them is an **anti-finding**: it cannot match a gold defect by construction, and wherever it is posted it is pure attention cost. No confidence bar could ever have reached it, because it is not an unconfident finding but a confident report of nothing — finding confidence is uniformly ≥ 0.7 (median 0.95–1.00), so the retired floor and family bars all passed it. Measured on one repeat: **30 posted findings became 13**, demoting 17 anti-findings that were all sitting in the review body at `confidence: 1.00`. Two sibling repeats were unchanged, because the adjudicator had already tiered those `internal` itself — which is precisely the run-to-run variance this rule removes *by construction* rather than by luck. **The strictness is load-bearing.** Requiring the key to be present *and* null, rather than merely absent, is what makes the rule a no-op under `obligationContract: minimal`, whose prescribed row shape has no such field; read loosely it would have demoted 28 findings across 4 of 16 minimal-era instances on the strength of a field nobody had asked for. `maxBodyComments` (`5`) is the body-side sibling of `maxInlineComments`, and it is the one budget that **does** filter: it caps the FINAL body list — applied after the inline overflow has landed there, so inline excess competes for body slots like everything else — ranked by the same severity rank, and the excess is tiered `internal` with the machine reason `body-budget` rather than rendered. `5` ships as a recall-preserving compromise, and the number it replaced is the reason it is not a measured optimum. `0` *was* measured rather than assumed: under the production Sonnet-adjudicator shape, no-overflow keeps 29/36 matched gold and lifts precision 0.263 → 0.492 / F1 0.362 → 0.479 on the Martian external set. But the same sweep showed that win is **adjudicator-shape-conditional** — under Haiku-everywhere the body tier carries most of the matched gold and cap 0 costs posted recall 0.42 → 0.12, while mid caps keep nearly all of it (skillspro cap 4: 0.300, cap 8: 0.380 against 0.420 unlimited; Martian cap 4: 0.548, cap 8: 0.581 against 0.581 unlimited, at slightly better precision). So the shipped value holds recall until the boundary is genuinely tuned. An explicit `null` restores the legacy unlimited funnel — a first-class value, not a fallback, and still what an eval overlay measuring a particular adjudicator shape should pin explicitly rather than inherit — and it is `null`, never a typo, that opens the funnel: garbage degrades to the shipped default. Because withholding must stay auditable, each entry in `disposition.json` carries a machine-readable reason — `adjudicated` (the document tiered it itself), `clean-discharge`, `prose-disposition` (no `tier` AND a disposition label in the finding's own prose — the adjudicator decided and wrote the decision where the boundary cannot read it; a conjunction because an absent tier alone means "no opinion" and a prose rule alone is what buried two confirmed defects in v2), or `body-budget` (past the body cap — nothing is deleted, the demotion is recorded). Both boundary budgets reach `post-review` on the **run context** (`specContext` projects `maxInlineComments` and `maxBodyComments` — `"null"` is the unlimited literal — whenever the pipeline is on; presence is tested on `maxInlineComments` for both), with `getRuntimeConfig()` only the fallback: the eval harness threads the arm's `review:` policy through the context and never populates the process-global config, so a boundary read only off the global silently applied the packaged defaults to every eval arm whatever the overlay pinned. Production is unchanged by construction — the context projects from the same runtime config the fallback reads. No env var. | **no** — operator-only; it is spend, with no more-conservative direction to clamp towards |
| `fix.{maxAttempts,localIterations,escalateModelAfterAttempt,maxCostUsd,maxFlakyDeferrals,retryableClasses}` | `3` / `2` / `1` / `5.0` / `2` / `[reproducible, env-mismatch]` | Retry budgets shared by every PR_FIX_SHAPED workflow (`pr-fix`, `dependabot-ci-fix`). `maxAttempts` counts *across runs* for one PR; the cost ceiling is cumulative per PR and ships **on**. A diagnosis class outside `retryableClasses` escalates immediately rather than burning budget on a retry that can't help. `localIterations` and the gate budget reach the fix loop through the run's options: each fix port's `configLayer` reads them off the run's EFFECTIVE (already repo-clamped) blocks at dispatch, as the loop's `maxIterations` and the push gate's `timeoutSeconds` (issue #385: config load fails on a missing key, so the value is always the configured one). The until_bash budget moved to `gate.timeoutSeconds`; `fix.gateTimeoutSeconds` survives only as a deprecated overlay alias. See `06-workflow-engine.md` → "Retries and timeouts". | **yes**, clamped one-way (`escalateModelAfterAttempt` operator-only) |
| `dependencies.{autoMergeMaxImpact,requireSettledChecks,minSettledChecks,auditComment,botLogins}` | `medium` / `true` / `1` / `true` / `["dependabot[bot]", "renovate[bot]"]` | How far up the impact scale a **major** dependency bump may auto-merge, and (`botLogins`) which PR authors count as dependency bots — see above. Impact, not semver magnitude, is the gate: a `@types/*` major is not a framework rewrite. Enforced in code — `requireSettledChecks` / `minSettledChecks` by `mayMerge` before the run, `autoMergeMaxImpact` by the harness's merge decision after it, against the tier the agent reports (the agent holds no merge tool). See "Where `dependencies` is enforced" above. | **yes**, clamped one-way (`minSettledChecks` and `botLogins` operator-only) |
| `otel.*` | see Telemetry | Env-overridable per key; `collectorHosts` is *unioned* with env, not replaced. | no |
| `cron.webhooksEnabledCondition` | `true` | Present in `default.yaml` but **inert** — `normalizeFileConfig` never reads a `cron:` block. The real condition is declared per cron YAML (`condition.unless: webhooksEnabled`) and applied by `getJobs`, with `webhooksEnabled` derived in `src/server.ts` as `webhookSecret && githubApp`. | no |

The lenient-vs-strict split matters: blocks whose job is to **bound untrusted
input** (`crons`, `repoConfig.allowKeys`, `repoConfig.allowedModels`, and the
`fix` / `dependencies` / `review` policy blocks) degrade a malformed value to the
documented default rather than throwing, because the same shapes are also read
out of an untrusted repo layer and the two paths must not disagree.
`managedRepos`, by contrast, throws on a malformed value — it is
operator-only.

Two spots inside the policy blocks where "lenient" has a specific reading:
`fix.maxCostUsd: null` is the documented "no ceiling" value and is honoured,
while an absent or mistyped key falls back to the shipped ceiling — so a typo
can never silently uncap spend. And `fix.retryableClasses` is validated against
the five diagnosis classes (`DIAGNOSIS_CLASSES` in
`packages/shared/src/config-types.ts`, re-exported by
`src/engine/fix-markers.ts`) but still degrades rather than throwing: an unknown
member is dropped with a warning naming the five, and a list that ends up empty
warns that no PR will be retried. Dropping is the only correct direction — a
class we do not recognise cannot be retried — but doing it silently was the
defect: `reproducable` left a list that looked configured and made every
diagnosis escalate `not-retryable` on the second dispatch.

The three whole-number budgets (`maxAttempts`, `localIterations`,
`maxFlakyDeferrals`) require integers on the operator path too, matching the
repo-layer clamp; `fix: { maxAttempts: 2.5 }` is refused with a warning rather
than leaving the two layers disagreeing about one leaf.

`fix.gateTimeoutSeconds` is a **deprecated alias** for `gate.timeoutSeconds`
(issue #385): set in an overlay it maps across with a warning; the fix loops and
the agent's own gate commands now share the one `gate.timeoutSeconds` budget.

### Sandbox profiles (`sandbox.profiles`, issue #179)

A deployment names sandbox images with its teams' toolchains; a repo picks one
by name. Parsed and validated by `parseSandboxProfiles`
(`packages/shared/src/sandbox-profiles.ts` — in shared so `lastlight server
update` refuses the same blocks the boot does).

```yaml
sandbox:
  profiles:
    rust:   { tools: [rust@1.83], apt: [protobuf-compiler] }   # built on the host
    dotnet: { image: ghcr.io/acme/lastlight-sandbox-dotnet:v3 } # pulled
  defaultProfile: null          # profile for repos that choose none; null = stock
  repoProfiles:                 # operator assignment; keys are owner/repo, matched case-insensitively
    acme/engine: rust
```

**Boot refusals** (`Invalid config: sandbox.…`, exit 78): a name outside
`PROFILE_NAME_RE` (`^[a-z0-9][a-z0-9-]{0,39}$`) or the reserved `stock`; an
unknown key; a `tools` entry that is not pinned `tool@version`; `image`
together with `tools`/`apt`, or a profile with neither; a `defaultProfile` or
`repoProfiles` target that is not a defined profile (or `stock`); a malformed
`owner/repo`. Then `assertSandboxProfilesSupported` (`src/config/config.ts`):
on `kubernetes` a profile without `image` refuses the boot (there is no host
to build on); on `gondolin` / `smol` / `none` profiles warn once and are
ignored.

**Resolution** (`resolveSandboxProfile`), first hit wins: the repo layer's
`sandbox:` → `repoProfiles[owner/repo]` → `defaultProfile` → stock. A repo
naming an undefined profile gets a `warning` and falls through; the run never
fails for it. `stock` at any step means "no profile". The repo layer's value
is `RunRepoConfig.sandbox`, but the profile is resolved **separately** at the
`dispatchWorkflow` choke point, because the repo layer resolves to `{}` when a
repo has no `.lastlight/` or the layer is disabled, and the operator's
`repoProfiles` / `defaultProfile` must still apply.

**Frozen at dispatch.** The result is written into the run's frozen vars as
`sandboxProfile: { name, image }` and onto the row as `context.sandboxProfile`
(`{ name, image, source: "repo" | "operator-repo" | "default" }`) plus
`context.sandboxProfileWarning`. Every durable execution reads it back
(`runSandboxProfileConfig` → `ExecutorConfig.sandboxProfile`), so a parked or
resumed run keeps its profile even if the repo or the overlay has since changed.
The image itself is a fixed local tag for a built profile
(`lastlight-sandbox-profile-<name>:latest`) or the operator's `image`; see
`09-sandbox.md` → "Sandbox profiles" for how the image is made and used.

### The pi agent (`pi:`)

Configuration of the pi coding agent that runs every agent turn. Parsed by
`parsePiConfig` (`packages/shared/src/pi-config.ts`); an unknown key or a bad
value fails the load (`Invalid config: pi.…`, exit 78). **Operator-only:** a
repo's `.lastlight/` `pi` key answers `key-not-allowed` even when an operator
adds `pi` to `repoConfig.allowKeys` — a repo may never vouch for itself.

```yaml
pi:
  trustProject: false          # default; or true, or [acme/api, acme/*]
```

`trustProject` decides whether a run's **checkout** may supply its own pi
config: `.pi/settings.json`, `.pi/extensions/*.ts`, `.pi/mcp.json`,
`.pi/SYSTEM.md` / `APPEND_SYSTEM.md` and project skills. That config is code
and prompt (an extension runs beside the turn's model credential and GitHub
token; `SYSTEM.md` replaces the system prompt), and the checkout is whatever
branch the run is on — a PR head under review included — so trusting it
trusts everyone who can push a branch to the repo. Off by default; an
organisation whose repos are private and whose contributors are its own may
turn it on, for every managed repo (`true`) or a list (`owner/repo` or
`owner/*`, case-insensitive). **A fork PR's head is never trusted**, whatever
the setting (`headFetchRef` is set exactly for forks). Decided per agent turn
by `projectTrustFor` in the orchestrator and handed to agentic-pi as
`--trust-project` / `trustProject`; see `09-sandbox.md` → "Invariant: the
checkout supplies no pi config".

#### Codemode, MCP servers, extensions and settings

The rest of the block is what the operator gives every turn's pi agent. Every
key is operator-only and strictly parsed.

```yaml
pi:
  codemode: { enabled: true, mode: on, inlineBudget: 0, models: true }   # unset = off; an explicit false is passed on
  toolSearch: false
  settings: {}                     # pi settings, allowlisted: retry, compaction, branchSummary, thinkingBudgets, codemode, transport, httpIdleTimeoutMs, websocketConnectTimeoutMs, steeringMode, followUpMode, images
  mcp:
    servers:
      docs:                        # [A-Za-z0-9_-]+
        command: docs-mcp          # stdio
        args: [--stdio]
        env: { DOCS_KEY: "${DOCS_KEY}" }
      example:
        url: https://mcp.example.com/mcp          # http (Streamable HTTP)
        headers: { Authorization: "Bearer ${EXAMPLE_TOKEN}" }
      sentry:
        url: https://mcp.sentry.dev/mcp
        oauth: {}                  # clientId / clientSecret: "${VAR}" / scope / authServerMetadataUrl / clientName
        exposure: codemode         # codemode | codemode-deferred | deferred | direct | hidden; toolExposure: { "<pattern>": … }
  extensions: [my-tools]           # instance/pi/extensions/my-tools.ts or my-tools/index.ts
  workflows:
    pr-review:                     # must be a registered workflow
      codemode: { enabled: true }  # deep-merged over the global block
      mcp: { servers: [sentry] }   # the servers this workflow gets (opt-in; none unless listed)
      extensions: []               # a subset of extension names
```

**Files.** The overlay may hold the same config as files:
`instance/pi/settings.json` is the base `pi.settings` deep-merges over, and
`instance/pi/mcp.json` (`{ "mcpServers": { … } }`) the base `pi.mcp.servers`
merges over **by name** — a `config.yaml` entry replaces the file's entry whole.
`instance/pi/extensions/` holds the extension files `pi.extensions` names.
Read by `readPiOverlayFiles` (`src/config/pi-overlay.ts`) from the overlay root
only — never through the asset layers, so a repo's `.lastlight/` can't supply
one.

**Secrets never sit in config.** A server's `env` and `headers` values (and
`oauth.clientSecret`) reference `${VAR}`s, set in `instance/secrets/.env`. The
grammar is agentic-pi's: `${NAME}` is a reference and `$$` a literal `$`; a bare
`$NAME` is refused (agentic-pi would pass it through as text). Each turn
resolves them from the harness env and hands them over through the per-turn
credential channel; every referenced value is registered with the redactor at
boot. `/config` masks every `env` / `headers` value and `oauth.clientSecret`
under `pi.mcp` (`redactPublic`). A variable named `LASTLIGHT_*`, `GITHUB_*`,
`GIT_*` or `AGENTIC_PI_*` is refused (the harness's own), and so is one naming a
**model or web-search credential** — every registry `envKey` (a `providers:`
override's or custom provider's included), the OAuth `sandboxEnvVar`s
(`ANTHROPIC_OAUTH_TOKEN`, `COPILOT_GITHUB_TOKEN`) and
`TAVILY_` / `BRAVE_SEARCH_` / `EXA_API_KEY`: it would hand the key to the MCP
server and ride the channel the turn's model credential rides (the delivery
also lets the model credential win the merge). A credential written in
literally is refused too: a credential-looking header (`Authorization`,
`Proxy-Authorization`, `*cookie*`, `*-token` / `*-key` / `*-secret` /
`*-password`) or env var (`*_KEY`, `*_TOKEN`, `*_SECRET`, `*PASSWORD*`) whose
value has no `${VAR}`, a URL with `user:password@` or a credential-looking query
parameter (`token`, `key`, `api_key`, `secret`, `sig`, …), and an
`oauth.clientSecret` that is not exactly one `${VAR}` (the oauth block is frozen
into the run). An unset variable warns at boot; the turn then marks that server
failed and runs on. A value holding a newline, CR or NUL (which no credential
channel carries) leaves out every server naming it, recorded on the turn.

**OAuth servers.** The harness owns sign-in, the token store and refresh. A
turn receives a current access token as
`headers.Authorization: "Bearer ${LASTLIGHT_MCP_TOKEN_<NAME>}"` (the name
upper-cased, `-` → `_`), with `oauth` stripped. The token comes from the
provider installed through `setMcpTokenProvider`
(`src/engine/mcp-token-provider.ts`); with none installed, or no token, the
server is left out of the turn and the turn's execution records why (below).

The `oauth` block holds the harness-side OAuth client settings, all optional:

| Key | Meaning |
|---|---|
| `clientId` | a pre-registered client id; unset = dynamic client registration |
| `clientSecret` | `"${VAR}"`, resolved from the harness env host-side only (sign-in and refresh); never handed to a turn |
| `scope` | scopes to request (space-separated); unset = what the server advertises |
| `authServerMetadataUrl` | the authorization server's metadata document, for a server that advertises a wrong one or none |
| `clientName` | `client_name` for dynamic registration; default `Last Light` |

The provider is `McpOAuthService` (`src/engine/mcp-oauth.ts`), installed at boot
by `startServer` only when an enabled server sets `oauth`. An operator signs a
server in once — Config → Connections, or `lastlight mcp login <server>` — and
the tokens live in `$STATE_DIR/mcp-auth.json` (mode 0600, keyed
`"<name>|<url>"`). The sign-in's redirect URI is
`<PUBLIC_URL>/oauth/mcp/callback`; with `PUBLIC_URL` (or `DOMAIN`) unset it is
the origin the admin request arrived on (its `Host`, with `X-Forwarded-Proto`
honoured), so set `PUBLIC_URL` on any deployment behind a proxy that rewrites
the host. A server whose authorization server only accepts loopback redirect
URIs signs in with `lastlight mcp login <server> --paste` (redirect
`http://127.0.0.1/callback`, the address bar pasted back). Full flow:
`03-integrations.md` → "MCP OAuth".

**Refused at load** (`Invalid config: pi.…`, exit 78 — so `server update`'s
overlay check refuses it too): an unknown key at any level; `!command`
interpolation anywhere; the secret refusals above; `type: sse`; a server with
both or neither of `command` / `url`; `oauth` on a stdio server; `oauth`
together with an `Authorization` header; two server names one token variable
would carry (`foo-bar` / `foo_bar`, or differing only in case); a server URL
(or `oauth.authServerMetadataUrl`) that is not `https:` — plain `http:` only on
a loopback host; any pi setting outside the allowlist (`PI_ALLOWED_SETTINGS`
in `packages/shared/src/pi-config.ts`: `retry`, `compaction`, `branchSummary`,
`thinkingBudgets`, `codemode`, `transport`, `httpIdleTimeoutMs`,
`websocketConnectTimeoutMs`, `steeringMode`, `followUpMode`, `images` — the
ones that only tune the agent) in `pi.settings`, `pi/settings.json` or a
workflow's `settings`: the rest would load resources the harness never staged
(`packages`, `extensions`, `skills`, …), run commands (`shellPath`,
`shellCommandPrefix`, `npmCommand`, `selfUpdateCommand`, `externalEditor`),
redirect traffic or files (`httpProxy`, `sessionDir`), or override the
harness's per-turn choices (model, thinking level, `defaultTools`); an extension with no file; a
`pi.workflows.<name>` server or extension name not defined globally; a server
host the egress allowlist would refuse (a non-loopback IP, a metadata name); a
**stdio** server on `gondolin` / `none` (it would start on the harness host); a
**loopback** server URL (`localhost` / `127.0.0.1` / `[::1]`) on `docker` /
`smol` / `kubernetes`, where localhost is the sandbox's own and shared with the
repo's services; a **non-443 port** on those backends (the egress firewall
tunnels TLS on 443 only); **extensions** on `kubernetes` (the pod can't receive
the files yet). A `pi.workflows.<name>` that names no registered
workflow is refused by the boot checks (`runBootChecks`), which know the
catalog.

**Per workflow, frozen at dispatch.** `resolvePiForWorkflow(pi, workflow)`
(pure, in shared) lays `pi.workflows.<name>` over the global block. **MCP
servers are opt-in**: a workflow gets exactly the enabled servers its own
`mcp.servers` lists, none by default — a server holds a credential the agent
can act with, so "every workflow" would hand it to steps that never asked (a
fork PR's review included); the boot warns about a server no workflow lists
(`unlistedPiServers`). `extensions` replaces the global set, every other key
deep-merges, disabled servers drop out — and dispatch freezes the result into
the run's vars as the harness-owned `piConfig` (`HARNESS_OWNED_VARS`, so
`/api/run` can't set it), exactly like `sandboxProfile`. A parked run keeps
the config it started with — including each OAuth server's url and `oauth`
block, which the turn signs in with. An OAuth server the live config no longer
has (by name and url) is left out of the turn, recorded, so a parked run keeps
no sign-in the operator withdrew. An explicit `codemode.enabled: false` is
frozen as `{ enabled: false }` (it keeps a trusted checkout's own settings
from turning codemode on); unset freezes nothing. A workflow the block gives
nothing gets no var.

**Egress.** Every enabled HTTP server's host is validated like
`sandbox.egress.allowHosts`. On `docker` / `smol` / `kubernetes`, where the MCP
client runs in the sandbox, it joins the allowlist **globally** at boot
(`setPiMcpHosts`): docker's strict firewall is generated then. On `gondolin` /
`none` it joins nothing: pi's MCP client runs in the harness process, not the
VM. An `oauth.authServerMetadataUrl` host never joins — the harness, not the
sandbox, talks to the auth server. Apply a change on docker with
`lastlight server update`.

Delivery per backend, the extension staging and the recorded server status:
`09-sandbox.md` → "pi configuration (codemode, MCP, extensions)".

### Timeouts: config is the only source

Every workload timeout lives in `config/default.yaml` — `sandbox.*TimeoutSeconds`,
`gate.*`, `review.triage.timeoutSeconds`, the review-analysis budgets — and
nothing in code or in a workflow definition supplies a numeric fallback. A
missing or invalid key **fails config load** with an error naming it, so every effective value is
visible in the resolved config. Load also validates
`gate.timeoutSeconds <= gate.maxTimeoutSeconds < gate.phaseTimeoutSeconds`: a
phase that runs a gate must outlive one full gate run plus install, typecheck and
reporting.

The run's template context carries the resolved values: `{{gate.timeoutSeconds}}`,
`{{gate.maxTimeoutSeconds}}`, `{{gate.phaseTimeoutSeconds}}` (after the repo
clamp) and `{{timeouts.agentSeconds}}` / `{{timeouts.commandSeconds}}` /
`{{timeouts.untilBashSeconds}}`. Core always passes `gate.timeoutSeconds` to
`agentic-pi run --gate-timeout` (see [Sandbox](/spec/09-sandbox)).

`publicConfig` isn't a knob: it's the redacted default / overlay / merged /
provenance bundle `loadConfig` builds for `GET /admin/api/config`.

## Secrets layout

The GitHub App PEM is the only secret with a non-env home:

```
instance/secrets/app.pem   ← original, on the read-only overlay mount
/app/app.pem               ← copy in the container layer (mode 600, owner lastlight),
                              made by deploy/entrypoint.sh because the original is
                              owned by whatever host UID created it
```

The PEM is read by the harness itself to mint installation tokens
(`src/engine/github/git-auth.ts`). Sandboxes receive only the **minted,
profile-scoped token** (`GITHUB_TOKEN` / `GIT_TOKEN`), never the PEM, the App
id or the installation id, on any backend — an agent holding those could mint
itself a token wider than its profile. The one secret kept under `$STATE_DIR`
is the generated admin session key, `$STATE_DIR/admin-secret` (mode `0600`,
only when `ADMIN_SECRET` is unset — see "Dashboard" above). Older images copied the PEM to `$STATE_DIR/secrets/app.pem`, and
the entrypoint now deletes that copy on boot. If `GITHUB_APP_PRIVATE_KEY_PATH`
still points at it, the entrypoint first repoints the path (for the harness it
`exec`s; the host's `.env` is untouched) at the key in `/app` that is
byte-identical to the copy, and records that key's file name in
`$STATE_DIR/.app-key-name` so later boots find the same key once the copy is
gone (failing that, it uses the only key in `/app`). Only when no key matches is
the copy left in place, with a warning. A docker
sandbox mounts only its own workspace out of the data volume (see
`09-sandbox.md`).

The per-run credential map is never spliced into the harness's shared
`process.env` (issue #215; see `09-sandbox.md`).

## STATE_DIR tree

`sessions/`, `logs/` and `sandboxes/` are created at boot (`main()` in
`src/server.ts`); the rest appear on first use:

```
$STATE_DIR/
├── lastlight.db           SQLite state DB (absent on the Postgres runtime) — see §10
├── admin-secret           generated session-signing key (mode 0600) when
│                          ADMIN_SECRET is unset; delete it to sign everyone out
├── session-epoch          "revoke all sessions" epoch every token carries (mode
│                          0600); replaced by POST /admin/api/auth/revoke-all
├── logs/                  structured harness logs
├── sandboxes/             cloned repos, one dir per taskId
├── agent-sessions/        JSONL envelopes, one file per agent session.
│                          Dashboard reads from here.
├── build-assets/          server-mode build handoff docs (when
│                          buildAssets.location = server):
│                          <owner>/<repo>/<issueKey>/*.md
├── repo-config/           per-repository config layer cache (see above):
│   └── <owner>/<repo>/
│       ├── meta.json      sidecar — default branch, tree sha, etag, warnings
│       └── files/         the unpacked .lastlight/ tree
├── blobs/                 the local BlobStore (durable.blobStore.adapter = local,
│   │                      the default; local.root moves it)
│   ├── runs/<runId>/      durable run state — a miss is a failure
│   └── cache/
│       └── unit-survey/   `survey-units` reply cache (only with
│           └── <owner>/<repo>/  review.analysis.enabled)
└── proxy/                 generated sidecar configs, one directory per sidecar
    ├── firewall/          both CoreDNS + both egress nginx
    │   ├── nginx-strict.conf
    │   ├── nginx-open.conf  (+ egress-open-guard.js)
    │   ├── Corefile.strict
    │   └── Corefile.open
    ├── gateway/           the model gateway only
    │   ├── model-gateway.conf  (mode 0600 — provider keys)
    │   ├── model-gateway.js
    │   └── gateway-tokens/     one grant per live phase
    └── otel/              the OTel collector only
        └── otel-collector.yaml (mode 0600 — may hold backend auth headers)
```

`proxy/` is regenerated on every harness boot from the allowlist in
`src/sandbox/egress-allowlist.ts` (plus the harness `OTEL_*` env for the
collector config). Each sidecar mounts only its own subdirectory, read-only, at
`/app/data/proxy` (`SIDECAR_CONFIG_SUBPATHS` in `src/sandbox/sandbox-networks.ts`),
so no sandbox-facing firewall can read the gateway's keys or the collector's
headers. The writers delete the key and header files earlier versions left in
`proxy/` itself. `repo-config/` is a *cache*: safe to delete, refilled by the next
conditional fetch. It holds untrusted bytes from managed repos, so nothing in it
is ever executed — only read as prompts / skills / agent-context / YAML.
`blobs/cache/unit-survey/` is a cache too: each entry is keyed on the resolved
model endpoint, thinking level, system text and request, so a re-review re-asks
only the units whose request changed; deleting it just re-asks every unit. It
used to live at `$STATE_DIR/unit-survey-cache/`; the first boot on the local
store renames that directory into place (`src/storage/legacy-cache-migration.ts`),
and on any other store leaves it unused.

## Invariants

- **PEM never reaches a sandbox by default.** Only the `repo-write`
  profile gets it, and only via the shared secrets volume — never via
  env, args, or stdin.
- **Shared secrets have no shipped default.** A configured GitHub App with an
  empty or placeholder `WEBHOOK_SECRET` refuses to boot. `ADMIN_SECRET` is
  generated per deployment when unset, and a short or placeholder value
  refuses to boot. Both exit `78`.
- **No login method means no access.** With neither `ADMIN_PASSWORD` nor an
  OAuth provider configured, the admin API and `/api/*` refuse every request
  unless the operator explicitly sets `LASTLIGHT_AUTH_DISABLED=true`.
- **JSON config never fails-closed.** Both `LASTLIGHT_MODELS` and
  `LASTLIGHT_THINKINGS` log on parse error and use `{}`. The cost is a
  silent fall-back to the default model — acceptable because the
  alternative would refuse to boot a working harness over a typo.
- **`APPROVAL_GATES` is positive enable, never negative disable.** There
  is no `APPROVAL_GATES=*` shortcut. A re-implementation that wants
  one-line "enable everything" should add an explicit token like `all`,
  not silently treat missing as enabled.
- **`OPENCODE_*` aliases stay.** They are the legacy names from when the
  runtime was OpenCode; they will keep working. New env should use
  `LASTLIGHT_*` for clarity.
- **The repo layer is read from the default branch, never a PR head.** This is
  the whole security model of `.lastlight/`. A re-implementation that resolves it
  from the checkout under review has handed every contributor the agent's
  configuration.
- **A repo's config file can never fail a run.** Every rejection is a warning +
  a drop. The single exception is `disabled.workflows`, where the repo is
  deliberately refusing the run — reported the same way the unmanaged-repo guard
  refuses one.
- **The repo layer is bounded by the operator, and can't widen itself.**
  `repoConfig` is operator-only; an allow-listed key with no validator is still
  dropped, so widening requires a code change that has been reviewed, not a
  config edit.
- **Repo `agent-context` is additive only.** A repo file whose basename an
  operator-owned layer already provides is dropped, so committing `security.md`
  or `rules.md` can't neuter the operator's rules. Enforced once, at composition
  time (`agentContextAdditiveOnly`); every downstream consumer uses the composed
  value verbatim.
- **Repo approval gates go both ways.** A repo's `approval:` (every run) and
  `autonomy.gates` (its autonomous runs) may raise or clear a gate. Safe because
  of the trust rule: only the repo's merged default-branch config can change
  them, never the PR under review. An operator who wants a gate pinned narrows
  `allowKeys` (e.g. drops `approval` / `autonomy.gates`, or lists only the
  `approval.<gate>` leaves a repo may set).
- **A repo may only ever be more conservative than the operator.** The same rule
  generalised to the `fix` / `dependencies` / `review` policy blocks: a leaf that
  would loosen a budget, widen a retry set or raise an auto-merge ceiling is
  dropped (`policy-downgrade`) and resolves back to the operator's value. Where
  even a one-way clamp would be wrong — spend, a shared resource, or an escape
  hatch a `max()` would weld shut — the leaf is operator-only instead. A
  re-implementation that admits these blocks symmetrically has let every managed
  repo set its own budget.
- **Per-run config is per-run state, never a global.** The repo layer is carried
  on the run (and on a per-run `AssetResolver`), because concurrent runs and cron
  fan-outs share the process — a module-level install would hand one repo's
  overrides to another repo's run.

## Current implementation

Boot config is `src/config/config.ts` — `loadConfig()` (dotenv → default YAML →
overlay YAML → the materialized env layer → `normalizeFileConfig`), plus
`buildEnvConfigLayer` (the single home for env-var→config-path knowledge,
legacy `OPENCODE_*` aliases included), `parseApprovalGates`, `resolvePublicUrl`,
`sandboxBackend`, `resolveKubernetesConfig`, `resolveGithubAuth`, and the
redaction pair `SENSITIVE_KEY_RE` / `redactPublic`. Layer merging is
`src/config/config-resolve.ts`, which re-exports `mergeLayer` from
`lastlight-shared/repo-config-schema` rather than carrying its own copy.

Per-task resolvers — `resolveModel(models, taskType)`, `resolveVariant()` — sit
alongside the schema and are called from the runner and dispatch closure, not
from the config loader itself.

The per-repository layer is split across three files, by purity:

| File | Owns |
|---|---|
| `packages/shared/src/repo-config-schema.ts` | The **pure** half — bounds (`RepoConfigPolicy`, `DEFAULT_REPO_CONFIG_ALLOW_KEYS`, the size/file caps), path classification (`repoLayerPathKind`, `isRepoWorkflowPath`), the file-level guard (`sanitizeRepoFiles`), the config-level guard (`parseRepoConfigYaml`, `sanitizeRepoConfigLayer`), the merge (`mergeLayer`, `resolveRepoConfig`), and the warning vocabulary. In the leaf package because the CLI validates `.lastlight/` offline and may never gain an edge to core. |
| `apps/server/src/config/repo-config.ts` | The **impure** half — `fetchRepoLayer` / `refreshRepoLayer` / `invalidateRepoLayer` / `getCachedRepoLayer`, the TTL + sidecar cache, the atomic unpack, `repoConfigPolicy()`, `repoConfigBaseFromRuntime()`. Re-exports the pure half wholesale, so it is the single import surface for core. |
| `apps/server/src/workflows/repo-run-config.ts` | The **per-run** projection — `resolveRepoRunConfig` (called from the dispatch choke point), `RunRepoConfig`, `repoConfigRunRecord` (persist) / `restoreRepoRunConfig` (resume), `soleRepoInContext`. |

Cron participation lives beside the scheduler instead
(`apps/server/src/cron/repo-crons.ts`: `resolveCronRepos`, `repoCronPrefs`,
`cronVote`, `repoLayerMayVote`, `operatorCrons`) because it decides *which repos*
a cron fans out over — a decision made before any run, and therefore before any
merged per-run config, exists.

The cheap one-shot helpers (`classifier`, `screener` in `src/engine/llm.ts`)
also honour the `models:` map: `defaultFastModel(taskType)` reads
`config.models[taskType]` first (so `models.classifier` / `models.screener` in
`config.yaml` work like any per-task model), then the env `OPENCODE_MODELS`
map, then the first provider's fast model. Unlike `resolveModel`, it never
falls back to `models.default` — an unset helper stays on the cheap provider
default rather than inheriting the (expensive) workflow default.

## Rebuild notes

- **Layered config, not flattened.** Keep base + per-task-override
  separate. Flattening them at load time means future per-task knobs
  require a config schema change instead of a JSON-blob update.
- **Validate at boundary, not at use.** The harness's pre-flight check
  is the right place for fatal validation. Once `LastLightConfig` is
  built, downstream code should not have to re-check field shapes.
- **Type the variant level.** Even if you load it from a string env var,
  parse to a typed enum at the boundary so `thinking: "wat"` fails fast
  instead of silently degrading to a provider default.
- **Pick semantic exit codes.** A re-implementation in Go / Rust / etc.
  should still distinguish "this won't work no matter how many times
  you restart" (use 78 `EX_CONFIG`) from "I crashed" (any other code).
- **Secrets layout is enforceable.** A re-implementation can go further
  and refuse to read the PEM unless it's mode-600 and owned by the
  process user. Last Light's current check is structural (the file
  exists and parses); a hardened version should check the FS metadata
  too.
- **Forward per-provider keys conservatively.** A turn gets only its own
  model's API key; web-search keys reach the sandbox only when the phase opts in.
  A new key category should default to *not* forwarded — opt-in is the
  safe default.
