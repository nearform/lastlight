/**
 * Shared vocabulary for the workflow engine — the concrete data types that flow
 * through phase execution: the agent config/result, the git-sandbox access
 * descriptor, and the deterministic command spec.
 *
 * These moved here (from `src/engine/github/profiles.ts`,
 * `src/config/config.ts`, and `src/engine/executors/orchestrator.ts`) so the
 * engine owns its own vocabulary and no longer type-depends on the app layer.
 * The app-side modules re-export them from here for import-path stability.
 *
 * Engine-internal: this module imports nothing from `../engine`, `../state`,
 * `../config`, etc. — the dependency-cruiser boundary gate enforces that.
 */

import type { CommandPolicy } from "./command-policy.js";

// ── OpenInference span vocabulary ────────────────────────────────────────────
//
// The engine tags its workflow/phase spans as OpenInference `CHAIN` spans so an
// OpenInference-aware backend (e.g. Arize Phoenix) renders a run as a proper
// tree (workflow → phase → agent). The engine depends only on zod, so it can't
// import the app's `telemetry/openinference.ts`; it passes these string literals
// through the injected `ObservabilityPort.withSpan` attrs instead. Keep the
// key/value in sync with `apps/server/src/telemetry/openinference.ts`.

/** OpenInference span-kind attribute key. */
export const OPENINFERENCE_SPAN_KIND = "openinference.span.kind";
/** OpenInference span kind for a deterministic step that orchestrates children. */
export const OPENINFERENCE_CHAIN = "CHAIN";

// ── Config sub-types (were in config/config.ts) ──────────────────────────────

/** Workflow sandbox backend. */
export type SandboxBackend = "gondolin" | "docker" | "smol" | "none" | "kubernetes";

/** Where build handoff docs live for a run. */
export type BuildAssetsLocation = "repo" | "server";

/** OTEL forwarding + redaction config threaded into a phase run. */
export interface OtelConfig {
  enabled: boolean;
  serviceName: string;
  includeContent: boolean;
  forwardToSandbox: boolean;
  strict: boolean;
  collectorHosts: string[];
  /**
   * Export OTLP metrics. Default true. Set false for a traces-only backend that
   * rejects the metrics signal (e.g. Arize Phoenix ingests traces but not OTLP
   * metrics) — the metric reader is then never started, so nothing is exported
   * to a metrics endpoint that would 404/415.
   */
  metrics: boolean;
}

// ── ExecutorConfig (was in engine/github/profiles.ts) ────────────────────────

/**
 * Configuration for an agent execution.
 */
export interface ExecutorConfig {
  /** Working directory for the agent (used by the no-sandbox path). */
  cwd?: string;
  /** Maximum conversation turns. Unused by agentic-pi; kept for API stability. */
  maxTurns?: number;
  /** Model id (e.g. "anthropic/claude-sonnet-5-5"). */
  model?: string;
  /**
   * Pi thinking level: `off | minimal | low | medium | high | xhigh`.
   * Forwarded to agentic-pi as the `thinking` option. When omitted,
   * agentic-pi uses the model's default.
   */
  variant?: string;
  /** Path to agent context directory. */
  agentContextDir?: string;
  /**
   * The run's already-composed agent context — the body of the `AGENTS.md` the
   * sandbox hands the agent as system context (persona + hard rules).
   *
   * The seam exists because agent-context is resolved LAYER-WISE and a run may
   * carry an extra, per-run layer the module-level loader knows nothing about:
   * the target repo's own `.lastlight/agent-context/*.md` (issue #180). The
   * runner composes the text ONCE off that run's asset resolver and threads it
   * here, so both delivery paths — the host-shared backends' workspace write and
   * the kubernetes per-run init-fetch channel — serve the same bytes.
   *
   * **Security-critical.** The value MUST come from a resolver built with
   * `agentContextAdditiveOnly: true` for the repo layer, which is what stops a
   * managed repo neutering the operator's `security.md` / `rules.md` by
   * committing a file of the same name. Consumers use this value as-is and never
   * re-compose it.
   *
   * Absent (every run without a repo layer) ⇒ consumers fall back to the
   * module-level loader exactly as they always did.
   */
  agentContext?: string;
  /** Directory for persistent state. */
  stateDir?: string;
  /** Directory for agent sandboxes (cloned repos). */
  sandboxDir?: string;
  /**
   * Run the agent in a `<workspace>/<repoSubdir>/` SUBDIRECTORY instead of the
   * workspace root, WITHOUT going through the token-gated `prePopulate`/clone
   * path. For callers that pre-seed the repo themselves (e.g. the evals harness
   * in static-token mode): it reproduces production's nested layout — the repo
   * checkout is a child dir, while `AGENTS.md`/`.lastlight-skills/` stay at the
   * workspace root, siblings outside the repo's git tree. Ignored when a real
   * `prePopulate` clone runs (that already nests into `<repo>/`). Use backend
   * `none` so skills stage at the root rather than under the repo.
   */
  repoSubdir?: string;
  /** Where the shim writes dashboard envelope jsonl. */
  sessionsDir?: string;
  /** Workflow sandbox backend (overrides config-level default). */
  sandbox?: SandboxBackend;
  /**
   * Which docker sandbox image this phase runs in: `"qa"` selects the
   * browser-QA image (Playwright + Chromium), anything else the lean default.
   * Overlaid per-phase from `sandbox_image:` by `phaseConfigFor`; only acted on
   * by the docker path.
   */
  sandboxImage?: "default" | "qa";
  /**
   * The run's sandbox PROFILE (issue #179): the image every phase that isn't
   * `sandboxImage: "qa"` runs in, in place of the stock one. Resolved and frozen
   * at dispatch. Acted on by the docker and kubernetes backends only.
   */
  sandboxProfile?: { name: string; image: string };
  /**
   * The workflow's pi configuration (codemode, tool search, pi settings, MCP
   * servers, extension names), resolved from the operator's `pi:` block and
   * frozen at dispatch as the harness-owned var `piConfig`. Opaque to the
   * engine: core's `ResolvedPiConfig` (`lastlight-shared/pi-config`), read and
   * delivered per turn by core's sandbox orchestrator. Holds no secret — only
   * `${VAR}` references. Absent = the turn gets no pi configuration.
   */
  piConfig?: unknown;
  /**
   * Where build handoff docs live for this run:
   *   - "repo" (default): the agent writes/commits `.lastlight/<issueKey>/`
   *     into the target repo branch; the stage-in/harvest seam is skipped.
   *   - "server": docs are staged in from / harvested back to the server store
   *     under `buildAssetsDir`, never committed. Set from the runtime config.
   */
  buildAssets?: BuildAssetsLocation;
  /** Filesystem root for the server-mode build-assets store (when buildAssets === "server"). */
  buildAssetsDir?: string;
  /**
   * Server-mode artifact identity for this run. Used by the stage-in/harvest
   * seam to locate the run's docs in the store at
   * `<buildAssetsDir>/<owner>/<repo>/<issueKey>/`. Set per run by core's
   * durable services (`runAssetsConfig` in `workflows/durable/services.ts`).
   */
  buildAssetsKey?: { owner: string; repo: string; issueKey: string };
  /**
   * True when this run's server-mode artifacts live at the sandbox **workspace
   * root** (a sibling of the checked-out repo) rather than inside the repo tree.
   * Set per run by core's `runAssetsConfig` (`workflows/durable/services.ts`)
   * when the run is server-mode, pre-cloned, and on a
   * backend that mounts the whole workspace (docker/none/smol) — so the agent's
   * `git add -A` can never see the docs and no `.git/info/exclude` backstop is
   * needed. gondolin mounts only cwd, so it keeps the in-repo path (false) and
   * relies on the prompt-level commit gate instead. Drives `hostRepoDirFor` in
   * the orchestrator; the agent-facing `{{issueDir}}` becomes `../.lastlight/…`.
   */
  buildAssetsRelocated?: boolean;
  /**
   * Repo mode: this run's own notes dir (its `{{issueDir}}`, e.g.
   * `.lastlight/issue-7`). A `claude-code` phase's notes are published from
   * the host, and only from here. Unset: the whole `.lastlight/` tree.
   */
  notesDir?: string;
  /**
   * Bypass the HTTP egress allowlist for this phase. When true:
   *   - gondolin: `allowedHttpHosts: ["*"]` is passed to agentic-pi.
   *   - docker:   the sandbox container uses the open CoreDNS/nginx
   *               egress-firewall pair instead of the strict one.
   *
   * Default false. Set via the `unrestricted_egress` field on a workflow
   * phase — used for phases that need broad web access (e.g. an explore
   * phase that searches third-party documentation).
   */
  unrestrictedEgress?: boolean;
  /**
   * The phase's RESOLVED `command_policy` (templated modes already read from
   * the run context) — which bash command classes agentic-pi allows, logs or
   * blocks. Overlaid per phase by `phaseConfigFor`; absent = everything runs.
   */
  commandPolicy?: CommandPolicy;
  /**
   * Dependency services this phase runs against — the RAW declarations from the target
   * repo's `.lastlight/lastlight.yml`, keyed by service name
   * (`docs/plans/sandbox-services`).
   *
   * Deliberately opaque `unknown` rather than a parsed `ServiceSpec[]`: the parsed type
   * lives in `lastlight-shared`, and this package is a LEAF that shared depends on —
   * importing it here would invert the dependency graph the dep-cruiser gate enforces.
   * Core parses these through `parseServiceSpec` at the orchestrator boundary. The
   * values are plain data for the same reason the merged repo config stores them that
   * way: this config is persisted as JSON and rehydrated on resume.
   */
  services?: Record<string, unknown>;
  /** Operator bounds the run resolved for {@link services}. Plain data, same reasoning. */
  serviceBounds?: { allowedImages: string[] | null; maxServices: number };
  /**
   * Enable agentic-pi's web-search extension (`web_search` / `web_fetch`
   * tools). Default false. agentic-pi auto-enables web search whenever a
   * provider env var (`TAVILY_API_KEY`, `BRAVE_SEARCH_API_KEY`,
   * `EXA_API_KEY`) is present, so we pass an explicit `false` downstream
   * to suppress auto-enable for non-explore workflows.
   */
  webSearch?: boolean;
  /** Tools whose last call in the turn must not have errored (`AgentStepOptions.mustSucceed`). */
  mustSucceed?: string[];
  /**
   * Force a specific web-search provider. When unset, agentic-pi picks
   * one based on which API key env var is present (Tavily > Exa > Brave).
   */
  webSearchProvider?: "tavily" | "brave" | "exa";
  /**
   * Override the GitHub REST API base URL for agentic-pi's built-in
   * `github_*` tools (Octokit `baseUrl`). Test/eval escape hatch only:
   * the eval harness (`evals/`) points this at a local fake GitHub server so
   * a real workflow runs unchanged with its GitHub calls mocked. Production
   * leaves it unset → `https://api.github.com`. Only honoured by the
   * in-process (`none`/`gondolin`) path.
   */
  githubApiBaseUrl?: string;
  /** Controls OTEL env forwarding and PI event redaction for workflow phase runs. */
  otel?: OtelConfig;
  telemetry?: {
    workflowName?: string;
    phaseName?: string;
    triggerId?: string;
    workflowRunId?: string;
    /**
     * A durable step that records its phase-history entry itself
     * (`AgentStepOptions.deferPhaseRecord`): the executions projection writes
     * the row but not the phase.
     */
    deferPhaseRecord?: boolean;
    /**
     * A durable loop's exit check (`BashStepOptions.condition`, the YAML
     * `generic_loop.until_bash`): the executions projection records whether
     * the check RAN (`success`) and its verdict as `stop_reason`
     * (`condition_met` / `condition_not_met`), the command and its output as
     * `output_text`, and no phase-history entry, as the YAML `_check` row.
     */
    conditionCheck?: boolean;
  };
  /**
   * Absolute host paths to skill directories (each containing SKILL.md
   * plus optional scripts/, references/, assets/). Staged into a per-phase
   * bundle at `.lastlight-skills/<phaseName>/<basename>/` before the agent
   * runs — gondolin/none via symlink, docker via copy — and passed to pi
   * explicitly (`--skill` in docker, `skillPaths` in-process). cwd stays the
   * repo; the bundle is a workspace-root sibling of the repo (never committed)
   * on docker/none, and under the repo + local `.git/info/exclude` on gondolin
   * (which mounts only cwd). Keyed per phase so parallel phases stay isolated.
   * Resolved by `phaseConfigFor` in the workflow runner from the phase's
   * `skill:`/`skills:` field.
   */
  skillPaths?: string[];
}

// ── Agent execution result (was in engine/github/profiles.ts) ────────────────

/**
 * Normalized status of one agentic-pi extension for a single run.
 */
export interface ExtensionStatus {
  /** "configured" when the extension loaded, "skipped" otherwise. */
  status: string;
  /** file-search only: "override" | "tools-only" | "tools-and-ui". */
  mode?: string;
  /** web-search only: the resolved search provider. */
  provider?: string;
  /** Number of tools the extension registered. */
  toolCount?: number;
  /** Why it was skipped (e.g. "no-credentials", "resolve-failed"). */
  reason?: string;
  /**
   * mcp only: each MCP server the turn was given and how it ended up — as
   * agentic-pi reported it, plus any the harness left out (an OAuth server
   * with no token: `state: "skipped"`). Bounded (names, counts, a short error).
   */
  servers?: { name: string; state: string; tools?: number; error?: string }[];
}

export type ExtensionStatusMap = Record<string, ExtensionStatus>;

/**
 * One skill agentic-pi discovered for a run, flattened from the
 * `skills_status` event's `skills[]`. Mirrors agentic-pi's `SkillSummary`.
 */
export interface SkillSummary {
  /** Skill name (from SKILL.md frontmatter). */
  name: string;
  /** Absolute path to the skill's SKILL.md. */
  source: string;
  /**
   * Whether the model can auto-invoke it. False when the skill set
   * `disable-model-invocation: true`.
   */
  modelInvocable: boolean;
}

/**
 * Normalized status of agentic-pi's skill discovery for a single run.
 */
export interface SkillsStatus {
  status: string;
  discovered: number;
  skills: SkillSummary[];
  mappedPaths: string[];
  noSkills: boolean;
}

/**
 * Result from an agent execution.
 */
export interface ExecutionResult {
  success: boolean;
  output: string;
  turns: number;
  error?: string;
  durationMs: number;
  /**
   * The run's handoff notes (`{{issueDir}}`) this turn wrote, by path inside
   * that dir: each a file whose change time moved during the turn, so one
   * rewritten with identical text counts and one left by an earlier turn
   * doesn't. Absent when the executor couldn't tell (no notes dir). How the
   * reviewer's `reviewer-verdict.md` fallback knows the file is this turn's
   * (#655).
   */
  notesWritten?: string[];
  /** Session id captured from the runtime's stream. */
  sessionId?: string;
  /** Total USD cost reported by the runtime. Zero under OAuth/subscription auth. */
  costUsd?: number;
  /** Tokens billed as fresh input (no cache hit). */
  inputTokens?: number;
  /** Tokens that triggered a cache write. */
  cacheCreationInputTokens?: number;
  /** Tokens served from prompt cache (heavily discounted). */
  cacheReadInputTokens?: number;
  /** Output tokens generated by the model. */
  outputTokens?: number;
  /** API-side duration (excludes orchestrator overhead). */
  apiDurationMs?: number;
  /** Mapped stop reason ("success" / "error_*" / etc.). */
  stopReason?: string;
  /**
   * When `stopReason` is `"usage_limit"` (a model provider's usage limit, from
   * a runtime that reports one): the ISO time the limit resets, if known. The
   * durable `ctx.agent` parks the run until then (#435, decision 22).
   */
  usageLimitResetAt?: string;
  /**
   * CPU time the sandbox consumed (cgroup `cpu.stat` usage_usec), in seconds.
   * Absent for in-process backends and for a fan-out branch, whose shared
   * container is recorded once on the fan-out's `_sandbox` row instead.
   */
  cpuSeconds?: number;
  /** The sandbox's memory high-water mark (cgroup `memory.peak`), in bytes. */
  peakMemoryBytes?: number;
  /** The sandbox's memory limit (cgroup `memory.max`); absent when unlimited. */
  memoryLimitBytes?: number;
  /** Which agentic-pi extensions were active for this run, keyed by name. */
  extensions?: ExtensionStatusMap;
  /** Skill-loading status captured from agentic-pi's `skills_status` event. */
  skills?: SkillsStatus;
  /**
   * When `stopReason` is `usage_limit`: the ISO time the provider's usage
   * window resets, i.e. the earliest a retry can succeed.
   */
  retryAfter?: string;
}

// ── Git sandbox access (was in engine/github/profiles.ts) ────────────────────

export type GitAccessProfile = "read" | "issues-write" | "review-write" | "repo-write";

export interface GitSandboxAccess {
  owner: string;
  repo: string;
  profile: GitAccessProfile;
  /**
   * When set, the harness pre-clones the repo at this branch into the
   * task's workspace before the sandbox container starts.
   */
  prePopulateBranch?: string;
  /**
   * The PR's base branch. When set (and different from the head branch), the
   * pre-clone additionally fetches this branch and deepens both refs until they
   * share a merge-base, so `git diff origin/<base>...HEAD` — the three-dot PR
   * diff the review agent AND post-review anchor against — works in the
   * workspace. A shallow `--depth 1 --single-branch` head clone otherwise omits
   * the base entirely.
   */
  baseBranch?: string;
  /**
   * The ref to fetch the head from when `prePopulateBranch` is not on origin —
   * `refs/pull/<N>/head` for a fork PR, whose head branch lives on the fork.
   * `prePopulateBranch` stays the local branch name.
   */
  headFetchRef?: string;
  /**
   * The owning workflow run id. Stamped into a `<workDir>/.lastlight-run`
   * marker by the pre-clone so a reused per-PR workspace can tell "next phase
   * of the same run" from "a fresh run reusing an old PR dir".
   */
  runId?: string;
  /**
   * The branch this run owns: the `branch` stored on its row at creation. The
   * only branch the host may publish a `claude-code` phase's notes to.
   */
  runBranch?: string;
  /**
   * Clone shallowly (`--depth 1 --single-branch`). Set for read-only
   * workflows that never need history.
   */
  shallow?: boolean;
  /**
   * Recreate the workspace from the **default branch** on a fresh run instead
   * of reusing/refreshing an existing feature-branch checkout (issue #153).
   */
  recreateFromBase?: boolean;
  /**
   * The pull request the run is bound to (its `prNumber`), if any. A
   * `repo-write` agent's merge tools may act on it and on a PR the turn opens
   * itself, and on no other.
   */
  boundPullNumber?: number;
}

// ── Deterministic command spec (was in engine/executors/orchestrator.ts) ─────

/**
 * The spec for a deterministic `type: bash` / `type: script` phase — a shell
 * command or an inline script with a runtime.
 */
export type CommandSpec =
  | { kind: "bash"; command: string }
  | { kind: "script"; script: string; runtime: "js" | "ts" | "python"; name: string }
  | ShellFileSpec;

/**
 * A durable step's shell script FILE (`ctx.bash(name, { script })`, #435): an
 * asset resolved by logical name (`workflows/scripts/<path>`), never rendered.
 * The executor stages `source` under `.lastlight-scripts/<name>/` (a
 * workspace-root sibling of the checkout, never in its git tree), writes each
 * input file beside it, and runs it with `sh` from the step's usual cwd, with
 * `env` set on that one command.
 */
export interface ShellFileSpec {
  kind: "file";
  /** Staging key (the step name, sanitised): `.lastlight-scripts/<name>/`. */
  name: string;
  /** The logical script name, e.g. `build/guardrails-gate.sh`. */
  path: string;
  /** The script's bytes (the run's snapshot of it). */
  source: string;
  /** Parameters, set on this one command. Small values only: they travel as `docker exec -e`. */
  env?: Record<string, string>;
  /**
   * Input files: env var name → content. Each is written beside the script as
   * `inputs/<NAME>` and the env var is set to its path. An absent entry is no
   * file and no env var.
   */
  inputs?: Record<string, string>;
}
